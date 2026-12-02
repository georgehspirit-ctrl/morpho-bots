import type { SwapPlan, Venue } from '@repo/swaps'
import type { Address, Hex } from 'viem'

import {
  assertContractDeployed,
  withLogging,
  createBalanceMonitor,
  createBackoff,
  createCooldownStore,
  createDeploylessClient,
  createHeartbeatMonitor,
  createLogger,
  createPendingQueue,
  createRunner,
  createSigner,
  DEFAULT_MAX_DATA_BYTES,
  initialFees,
  railwayContext,
  simulateLiquidationExec
} from '@repo/bot-kit'
import {
  createErc4626Unwrapper,
  createPendlePtUnwrapper,
  createRateLimitedClient,
  createRhcUniswapVenue,
  RHC_UNISWAP,
  createVenueSelector,
  PENDLE_CHAIN_IDS,
  priceByVenue
} from '@repo/swaps'
import { delay, ensureError, tryCatch } from '@repo/utils'
import { createPublicClient, erc20Abi, http } from 'viem'
import { getBlockNumber, readContract } from 'viem/actions'

import type { BorrowerCandidate } from './discovery/borrowers'
import type { Market } from './execution/encode-call'
import type { LiquidationPlan } from './sizing/plan'

import { BLOCK_POLL_MS, loadConfig } from './config'
import {
  LIQUIDATION_GAS_HEADROOM_BPS,
  LISTED_MARKETS_MAX_AGE_MS,
  TOKEN_PRICES_REFRESH_MS
} from './constants'
import {
  createApiCandidateSource,
  discoverBorrowers,
  parseStaticCandidates,
  MAX_DISCOVERY_PAGES
} from './discovery/borrowers'
import { createOnchainCandidateSource } from './discovery/onchain-borrowers'
import {
  createListedMarketFilter,
  createStaticListedMarketFilter,
  createUnionListedMarketFilter
} from './discovery/markets'
import { createTokenPriceSource } from './discovery/token-prices'
import { encodeLiquidationExec } from './execution/encode-call'
import { composeQuoting } from './quotes'
import { revertReason } from './revert.utils'
import { createExactReader } from './runner/exact-reads'
import { createRevertStreakStore } from './runner/revert-streak'
import { createRcfStrikes, isRcfRevert, runTick } from './runner/tick'
import { readMidnightLiquidationLens } from './state/lens.sol'

async function main() {
  const config = loadConfig()
  // Global wide-log context stamped onto every line (replaces the enrichment the retired Vector VRL
  // did): the bot identity + chain, plus whichever RAILWAY_* identity vars this deployment exposes.
  const logger = createLogger(config.logLevel, {
    context: { bot: 'midnight-liquidation', chainId: config.chainId, ...railwayContext() }
  })

  // Signed-send path: a plain wallet client + local nonce cursor (separate from the deployless read
  // client). The EOA is the liquidator and the recipient of both end-of-exec token sweeps.
  const signer = createSigner({
    chain: config.chain,
    rpcUrl: config.rpcUrl,
    rpcUrlFallback: config.rpcUrlFallback,
    privateKey: config.liquidatorPrivateKey,
    // Default-deny pre-broadcast guard: only value-0 exec_606BaXt calls to this bot's Executor,
    // under the fee/gas/size ceilings, are ever signed (see @repo/bot-kit `evaluatePolicy`).
    policy: {
      chainId: config.chainId,
      targets: [config.executooorAddress],
      maxFeePerGasWei: config.maxFeeWei,
      maxSpendWei: config.maxSpendWei,
      maxGasLimit: config.maxGasLimit,
      maxDataBytes: DEFAULT_MAX_DATA_BYTES
    },
    // Signed at the bare estimate, a liquidation ran out of gas at inclusion on the fork (lb-fork-liq
    // fe4057b2: the spUSDG redeem used 336,311 of 336,377, the 9th crowd sale 528,090 of 528,101,
    // where a success uses ~84-89% of its estimate), so every one is signed with headroom over it.
    gasHeadroomBps: LIQUIDATION_GAS_HEADROOM_BPS,
    logger
  })
  const eoa = signer.account.address

  logger.info('startup', {
    chainId: config.chainId,
    liquidator: eoa,
    callback: config.executooorAddress,
    midnight: config.midnight
  })

  // Read-only client shared by the lens and simulate paths. Validate both the Executor and the
  // Midnight singleton hold code before doing any work — fatal on a typo / not-yet-deployed address
  // (liveness, not identity).
  const client = createDeploylessClient(config)
  await assertContractDeployed(
    client,
    config.executooorAddress,
    'EXECUTOOOR_ADDRESS',
    'deploy it with `pnpm --filter @repo/contracts run deploy:executor`'
  )
  await assertContractDeployed(client, config.midnight, 'Midnight singleton')

  // Enabled venues are inferred from which venue API keys are present (loadConfig already enforced the
  // no-key → bad-debt-only opt-in). Keys are read HERE, at the point of use, and live only in this
  // closure — never on the (logged) Config object.
  const apiKeys: Partial<Record<Venue, string>> = {}
  if (process.env.ZEROX_API_KEY) apiKeys['0x'] = process.env.ZEROX_API_KEY
  if (process.env.ONEINCH_API_KEY) apiKeys['1inch'] = process.env.ONEINCH_API_KEY
  if (process.env.LIFI_API_KEY) apiKeys.lifi = process.env.LIFI_API_KEY
  const venues = config.venues.enabled
  // `RIALTO_API_KEY` once ENABLED the venue in config.ts but was never handed to the HTTP client, so
  // every Rialto request went out as `Authorization: Bearer ` and was refused. Handed over now, but
  // only when `ENABLE_RIALTO` put the venue on the list: an unproven venue holds no key it cannot use.
  if (venues.includes('rialto') && process.env.RIALTO_API_KEY) {
    apiKeys.rialto = process.env.RIALTO_API_KEY
  }
  if (venues.length === 0) {
    logger.warn('quoting.no_routes', {
      chainId: config.chainId,
      detail:
        'no venue API keys set — running bad-debt-only (positions discovered, bad debt realized, no swap-liquidations)'
    })
  } else {
    logger.info('quoting.startup', { chainId: config.chainId, venues })
  }
  const baseUrls: Partial<Record<Venue, string>> = {}
  if (config.venues.zeroxBaseUrl) baseUrls['0x'] = config.venues.zeroxBaseUrl
  if (config.venues.oneinchBaseUrl) baseUrls['1inch'] = config.venues.oneinchBaseUrl
  if (config.venues.lifiBaseUrl) baseUrls.lifi = config.venues.lifiBaseUrl
  if (config.venues.rialtoBaseUrl) baseUrls.rialto = config.venues.rialtoBaseUrl

  // Two rate-limited HTTP clients, each with its own per-venue token buckets: one for time-sensitive
  // FIRM quotes, and a separate, slower one for BACKGROUND probes — so a probe burst can never queue
  // ahead of a live liquidation's firm quote on the same venue's bucket.
  const httpClient = createRateLimitedClient({
    apiKeys,
    rps: config.quoting.httpRps,
    burst: config.quoting.httpBurst,
    maxRetries: config.quoting.httpMaxRetries,
    timeoutMs: config.quoting.quoteTimeoutMs
  })
  const probeClient = createRateLimitedClient({
    apiKeys,
    rps: config.probe.httpRps,
    burst: config.probe.httpRps,
    maxRetries: config.quoting.httpMaxRetries,
    timeoutMs: config.quoting.quoteTimeoutMs
  })

  // Market whitelist: only listed markets are discovered / probed / liquidated. One filter per
  // configured markets source, unioned — the union applies the max-age rule PER SOURCE, so a source
  // that goes down or goes stale drops out of the whitelist instead of emptying it. Refresh once at
  // startup (non-fatal — a failed first fetch leaves the set empty = fail-closed, and the timer below
  // retries), then poll on an interval.
  const listedMarkets = createUnionListedMarketFilter({
    filters: [
      ...config.markets.apiUrls.map(apiUrl =>
        createListedMarketFilter({ apiUrl, chainId: config.chainId, logger })
      ),
      // Markets we created and underwrite ourselves, asserted in env rather than waiting on Morpho's
      // `listed` flag. Unioned, so it widens the whitelist and never narrows what an endpoint lists.
      // Omitted entirely when unset, because the union rejects an empty filter list and a source that
      // lists nothing would otherwise look identical to one that is merely cold.
      ...(config.markets.staticMarketIds.length > 0
        ? [
            createStaticListedMarketFilter({
              marketIds: config.markets.staticMarketIds,
              chainId: config.chainId,
              logger
            })
          ]
        : [])
    ],
    chainId: config.chainId,
    maxAgeMs: LISTED_MARKETS_MAX_AGE_MS,
    logger
  })
  await tryCatch(listedMarkets.refresh())

  // Token USD prices, used to order the tick's candidates by expected profit AND to denominate the
  // probe ladder. Fails open on both counts: an unpriced token sorts last and its ladder falls back
  // to whole collateral tokens, so a fetch failure degrades ordering rather than suppressing work.
  // Shares the candidates endpoint's base URL, so pointing the bot at a staging host moves both. The
  // first fetch runs in the refresh loop below rather than being awaited here — see there for why, and
  // note the consequence: a pair probed before it lands gets one whole-token ladder for one TTL.
  const tokenPrices = createTokenPriceSource({
    apiUrl: config.discovery.apiUrl,
    chainId: config.chainId,
    logger
  })

  // Venue selector: caches each venue's rate curve per pair from log-scaled indicative probes, and
  // interpolates it per candidate. Decimals are read once per collateral (memoized in the selector);
  // the collateral set is bounded by the listed markets, so these are a handful of one-off reads over
  // the process lifetime. The ladder is USD-denominated, so a rung means the same notional on an
  // 8-decimal $80k collateral as on an 18-decimal $1 one — `usdPriceOf` comes straight off the price
  // snapshot, so denominating the ladder costs no chain read and cannot leave a pair cold on an RPC
  // blip (it degrades to the whole-token ladder).
  // The on-chain RHC venue reads real depth at the exact seize size in the tick itself (see
  // `TickRouting.exactOut`), so it never joins the probe ladder: the selector ranks HTTP venues only.
  // A plain client over the same RPC rather than the deployless lens client: the quotes are ordinary
  // eth_calls, and the deployless transport's batching should not have to adjudicate them.
  const rhcUniswap = venues.includes('uniswap-rhc')
    ? createRhcUniswapVenue({
        client: createPublicClient({ chain: config.chain, transport: http(config.rpcUrl) }),
        chainId: config.chainId,
        maxConcurrent: config.quoting.exactReads.maxConcurrent
      })
    : null
  // Ranking reads go through a cache per (leg, size bucket) and a per-tick budget, so an unhealthy
  // basket costs its live-route count once per TTL rather than on every tick.
  const exactReader = rhcUniswap
    ? createExactReader(rhcUniswap, {
        ttlMs: config.quoting.exactReads.ttlMs,
        bucketBits: config.quoting.exactReads.bucketBits,
        budgetPerTick: config.quoting.exactReads.budgetPerTick
      })
    : null
  const rcfStrikes = createRcfStrikes()
  // Positions the read budget deferred, read first on the next tick (see TickDeps.deferredCarry).
  const deferredCarry = new Set<string>()
  // One liquidation's gas in loan-token units: the estimate at this block's fee, priced through the
  // same pools (0.01 WETH -> loan token, re-read once a minute). With no on-chain venue or no WETH
  // route it prices at zero, and the gates fall back to the surplus floors alone.
  const ethPrice = new Map<string, { at: number; per: bigint | null }>()
  const ETH_PROBE = 10n ** 16n
  const gasCost = async (loanToken: Address): Promise<bigint> => {
    if (!rhcUniswap) return 0n
    const key = loanToken.toLowerCase()
    let price = ethPrice.get(key)
    if (!price || Date.now() - price.at > 60_000) {
      const best = await rhcUniswap.bestRoute(RHC_UNISWAP.weth, loanToken, ETH_PROBE)
      price = { at: Date.now(), per: best?.amountOut ?? null }
      ethPrice.set(key, price)
    }
    if (price.per === null) return 0n
    const fee = (await signer.getBaseFee()) + config.priorityFeeWei
    const gasPrice = fee > config.maxFeeWei ? config.maxFeeWei : fee
    return (config.quoting.gasEstimateUnits * gasPrice * price.per) / ETH_PROBE
  }
  const venueSelector = createVenueSelector({
    venues: venues.filter(venue => venue !== 'uniswap-rhc'),
    chainId: config.chainId,
    ladderSizes: config.probe.ladderSizes,
    getDecimals: token =>
      readContract(client, { address: token, abi: erc20Abi, functionName: 'decimals' }),
    usdPriceOf: async token => tokenPrices.usdPriceOf(token),
    // The Executor rides along for Rialto, which prices per taker; the aggregators ignore it.
    indicativeQuote: (venue, params) =>
      priceByVenue(probeClient, {
        venue,
        baseUrls,
        params: { ...params, executor: config.executooorAddress }
      }),
    staleMs: config.probe.staleMs,
    logger
  })

  // Pre-swap converters for exotic collateral (ERC4626 shares, Pendle PTs → underlying).
  // Auto-detecting with per-process memoization. erc4626 first: a memoized eth_call beats consulting
  // the markets list. Pendle is only constructed on chains it is deployed to — elsewhere a
  // cold-cache markets outage would fail plain-collateral quotes too. The Pendle markets list is
  // cached in-process for the bot's lifetime (a 6h TTL inside the unwrapper handles staleness), so
  // it is built once here.
  const pendle = PENDLE_CHAIN_IDS.has(config.chainId)
    ? createPendlePtUnwrapper({
        client: httpClient,
        chainId: config.chainId,
        slippageBps: config.quoting.pendleSlippageBps,
        logger
      })
    : null
  const unwrappers = [createErc4626Unwrapper({ client, logger }), ...(pendle ? [pendle] : [])]

  const { quoteFor, resolveRoute } = composeQuoting({
    httpClient,
    selector: venueSelector,
    chainId: config.chainId,
    executor: config.executooorAddress,
    venues,
    baseUrls,
    maxRouteImpactBps: config.quoting.maxRouteImpactBps,
    unwrappers,
    excludeCollaterals: config.venues.excludeCollaterals,
    local: rhcUniswap ? { 'uniswap-rhc': rhcUniswap } : {},
    // The venue floor is repay plus the same $0.10 the gates ask, so min-out never admits a sale
    // that nets less.
    minProfitUnits: config.quoting.minSurplusUnits,
    logger
  })
  const backoff = createBackoff({
    baseBlocks: config.quoting.backoffBaseBlocks,
    maxBlocks: config.quoting.backoffMaxBlocks
  })
  // Opt-in per-position cooldown (default disabled): one in-memory store for the process lifetime,
  // complementary to `backoff` (see POSITION_LIQUIDATION_COOLDOWN_MS).
  const cooldown = createCooldownStore({ cooldownMs: config.positionCooldownMs })
  // Telemetry only: an execution-reverted send is exempt from backoff, so this is what reports a
  // position whose sends keep being declined — see `createRevertStreakStore` for the threshold.
  const revertStreaks = createRevertStreakStore()

  // The exec calldata for one liquidation — the same bytes the simulate gate checks and the queue
  // broadcasts, so a sim-ok plan and its broadcast can't drift.
  const encodeExec = (
    market: Market,
    borrower: Address,
    plan: LiquidationPlan,
    swapPlan: SwapPlan | null
  ): Hex =>
    encodeLiquidationExec({
      executor: config.executooorAddress,
      midnight: config.midnight,
      market,
      collateralIndex: plan.collateralIndex,
      // A close-out goes repay-exact (see LiquidationPlan.closeOut); everything else seize-exact.
      seizedAssets: plan.closeOut ? 0n : plan.seizedAssets,
      repaidUnits: plan.closeOut ? plan.repaidUnits : 0n,
      borrower,
      postMaturityMode: plan.postMaturityMode,
      plan: swapPlan,
      recipient: eoa
    })

  // Borrower discovery: poll the markets liquidation-candidates endpoint (cursor-paginated,
  // over-inclusive). The lens re-reads every returned pair fresh on-chain, so this is a coverage
  // source, never the source of truth.
  const fetchPage = createApiCandidateSource({
    url: config.discovery.apiUrl,
    chainId: config.chainId,
    healthFactorLte: config.discovery.healthFactorLte
  })
  // Filter candidates to the market whitelist BEFORE the lens read — a non-listed market is never
  // touched (fail-closed), and this also shrinks the lens batch. `current()` freezes the fresh-source
  // set for the whole pass, excluding any source past the fail-closed max-age (a sustained markets-API
  // outage the refresh loop could not recover from), so a since-delisted market can never linger in
  // scope on the back of a stale set.
  //
  // The all-sources-expired case is reported HERE, every tick, rather than from the refresh loop: the
  // whitelist expires on `LISTED_MARKETS_MAX_AGE_MS` but is only re-checked on `MARKETS_REFRESH_MS`, so
  // a longer refresh interval (or a wedged refresh loop) would otherwise leave a total liquidation halt
  // unreported for most of each interval — visible only as `discover.filtered` reading `listed: 0`,
  // which is indistinguishable from "nothing to do".
  // Parsed once at startup: the value is static for the process lifetime, and a per-tick reparse
  // would re-log every rejected entry on every block.
  const staticCandidates = parseStaticCandidates(process.env.EXTRA_CANDIDATES, { logger })
  // On-chain discovery, where the indexer does not cover the chain. This is a real source, not a
  // hand-maintained list: it finds borrowers nobody wrote down.
  const onchainCandidates =
    config.discovery.onchainFromBlock === null
      ? null
      : createOnchainCandidateSource({
          client,
          midnight: config.midnight,
          fromBlock: config.discovery.onchainFromBlock,
          logger
        })
  if (onchainCandidates) {
    logger.info('discovery.onchain_enabled', {
      fromBlock: config.discovery.onchainFromBlock?.toString(),
      detail: 'scanning Midnight events for (market, borrower) pairs'
    })
  }
  if (staticCandidates.length > 0) {
    logger.info('discover.static_source', {
      pairs: staticCandidates.length,
      detail:
        'operator-supplied (market, borrower) pairs unioned into every pass — a coverage floor for markets Morpho does not index, NOT discovery of arbitrary borrowers'
    })
  }

  const discover = async () => {
    const discovered = await discoverBorrowers(fetchPage, { logger, maxPages: MAX_DISCOVERY_PAGES })
    // The on-chain scan must never take the tick down: a failed pass leaves its cursor unmoved and
    // re-covers the same blocks next tick, so degrading to the other sources for one tick is safe,
    // whereas throwing here would stop liquidating everything.
    let onchain: BorrowerCandidate[] = []
    if (onchainCandidates) {
      const scanned = await tryCatch(onchainCandidates())
      if (scanned.error) {
        logger.warn('discover.onchain_error', { error: String(scanned.error) })
      } else {
        onchain = scanned.data
      }
    }
    // Union, de-duplicated: the static pairs are additive coverage, so a pair the API also returns
    // must not be evaluated twice in one pass.
    const candidates = [...discovered]
    const seenPairs = new Set(discovered.map(c => `${c.marketId}:${c.borrower}`))
    for (const candidate of [...onchain, ...staticCandidates]) {
      const key = `${candidate.marketId}:${candidate.borrower}`
      if (seenPairs.has(key)) continue
      seenPairs.add(key)
      candidates.push(candidate)
    }
    const whitelist = listedMarkets.current()
    if (whitelist.fresh === 0) {
      logger.warn('markets.whitelist_expired', {
        maxAgeMs: LISTED_MARKETS_MAX_AGE_MS,
        sources: listedMarkets.snapshot().sources,
        detail:
          'every markets source is older than max age — whitelist is empty (fail-closed) until a refresh lands'
      })
    }
    const listed = candidates.filter(candidate => whitelist.isListed(candidate.marketId))
    if (listed.length < candidates.length) {
      // Name the filtered-out markets, not just the counts — "was market X whitelisted at tick T"
      // must be answerable from this line alone (the whitelist is small, so the id list is cheap).
      const skippedMarkets = [
        ...new Set(
          candidates
            .filter(candidate => !whitelist.isListed(candidate.marketId))
            .map(candidate => candidate.marketId)
        )
      ]
      logger.info('discover.filtered', {
        total: candidates.length,
        listed: listed.length,
        skippedMarkets
      })
    }
    return listed
  }

  // Startup discovery self-check (non-fatal): run one discovery pass at boot so a bad candidates-API
  // URL, an auth failure, or a stale/empty whitelist is diagnosable from Railway logs at boot, rather
  // than as an opaque per-tick `tick.error`. The candidates API may still be warming on first deploy,
  // so a failure here is logged and the bot proceeds — the per-block tick retries discovery.
  {
    const probe = await tryCatch(discover())
    if (probe.error) {
      logger.warn('discovery.startup_error', { detail: ensureError(probe.error).message })
    } else {
      logger.info('discovery.startup', {
        chainId: config.chainId,
        candidates: probe.data.length,
        // A sample so the parsed candidate (marketId / borrower) can be eyeballed at boot.
        sample: probe.data[0] ?? null
      })
    }
  }

  // Transaction-queue state is in-memory only — chain truth wins on restart. A redeploy re-derives
  // the nonce cursor from `getTransactionCount('pending')`, and any tx that was in flight settles
  // on-chain regardless of the bot; settlement audit ships via the structured `tx.*` log events.
  const queue = createPendingQueue({
    send: signer.send,
    getReceipt: signer.getReceipt,
    getBaseFee: signer.getBaseFee,
    syncNonce: signer.syncNonce,
    getConsumedNonce: signer.consumedNonce,
    maxFeeWei: config.maxFeeWei,
    maxSpendWei: config.maxSpendWei,
    logger,
    // From the chain's tuning row rather than bot-kit's Base-shaped defaults: the block-denominated
    // three would otherwise mean 6x their intended wall-clock on a 12s chain, and `maxBumpAttempts`
    // is sized against how fast that chain's basefee climbs.
    settledCooldownBlocks: config.tuning.settledCooldownBlocks,
    stuckBlocks: config.tuning.stuckBlocks,
    maxBumpAttempts: config.tuning.maxBumpAttempts,
    reconcileEveryBlocks: config.tuning.reconcileEveryBlocks,
    revertReason
  })

  // Periodic EOA-balance metric so operators can watch gas drain (see `signer.balance`).
  const balanceMonitor = createBalanceMonitor({
    address: eoa,
    read: signer.balance,
    everyBlocks: config.tuning.balanceEveryBlocks,
    logger
  })
  const heartbeatMonitor = createHeartbeatMonitor({
    url: process.env.BETTERSTACK_HEARTBEAT_URL,
    logger
  })
  void heartbeatMonitor.start()

  // Phase-4 runner: an HTTP block-poll watcher drives one tick per new block (coalescing backlog).
  // Each liquidatable position resolves its swap step, simulates the real `exec_606BaXt`, and — on a
  // sim-ok result — broadcasts that same exec via the Executor singleton. Pending-queue upkeep runs
  // in `maintain`.
  const tick = (chainHead: bigint) =>
    runTick({
      discover,
      chainHead,
      caller: config.executooorAddress,
      seizeCapMarginBps: config.quoting.seizeCapMarginBps,
      minSurplusUnits: config.quoting.minSurplusUnits,
      minSurplusBps: config.quoting.minSurplusBps,
      headroomFloorBps: config.quoting.headroomFloorBps,
      // Scoped to the lens read: viem-dlc emits per outermost request inside the scope, so a
      // wider scope would ship every per-block receipt and nonce read too.
      readLens: pairs =>
        withLogging(() => readMidnightLiquidationLens(client, config.midnight, pairs), {
          logger: logger.layer,
          lens: 'midnight-liquidation'
        }),
      quoteFor,
      simulate: ({ market, borrower, plan, swapPlan }) =>
        simulateLiquidationExec(client, {
          executooor: config.executooorAddress,
          eoa,
          data: encodeExec(market, borrower, plan, swapPlan)
        }),
      submit: async ({ market, borrower, plan, swapPlan, label }) => {
        const fees = initialFees(await signer.getBaseFee(), config.maxFeeWei, config.priorityFeeWei)
        const data = encodeExec(market, borrower, plan, swapPlan)
        const outcome = await queue.submitTracked({
          request: { to: config.executooorAddress, data },
          label,
          // One position submits several `(slot, mode)` alternatives under one label, so without this
          // their `tx.submit_failed` rows are indistinguishable — the same discriminator every other
          // stage already emits.
          correlation: {
            collateralIndex: plan.collateralIndex,
            postMaturityMode: plan.postMaturityMode
          },
          maxFeePerGas: fees.maxFeePerGas,
          maxPriorityFeePerGas: fees.maxPriorityFeePerGas
        })
        if (!outcome.sent) return outcome
        // A receipt says only that it reverted. Replay the same exec at the head to name the reason:
        // a transaction that landed after someone else's (a repay, another liquidation) and so went
        // over the RCF cap is a sizing verdict, and the next plan is sized at a wider margin.
        void outcome.settlement
          .then(async settlement => {
            if (settlement.kind !== 'confirmed-revert') return
            const replay = await tryCatch(
              simulateLiquidationExec(client, { executooor: config.executooorAddress, eoa, data })
            )
            const reverted = replay.data?.status === 'revert' ? replay.data : null
            const rcf = reverted !== null && isRcfRevert(reverted.revertData)
            if (rcf) rcfStrikes.strike(label)
            logger.warn('tx.revert_decoded', {
              id: label,
              txHash: settlement.txHash,
              reason: reverted
                ? (reverted.reason ?? null)
                : (replay.error?.message ?? 'passes at the head'),
              revertData: reverted?.revertData ?? null,
              rcf
            })
          })
          .catch(() => {})
        return { sent: true }
      },
      rcfStrikes,
      gasCost,
      deferredCarry,
      rampBackoffMaxBlocks: config.quoting.backoffBaseBlocks,
      backoff,
      cooldown,
      revertStreaks,
      inflightLabels: () => queue.inflightLabels(),
      usdValueOf: tokenPrices.usdValueOf,
      // Phase A.5's probe seam. `refresh` is staleness-gated and `select` is a pure cache lookup, so
      // the tick warms only the pairs its sized candidates sell through and the composer's own refresh
      // for the same pair is a no-op afterwards.
      routing: {
        resolveRoute,
        warmRoute: venueSelector.refresh,
        routeCost: venueSelector.select,
        venues,
        ...(exactReader
          ? {
              maxRouteImpactBps: config.quoting.maxRouteImpactBps,
              exactTick: () => exactReader.beginTick()
            }
          : {})
      },
      logger
    })

  // Per-block maintenance, run by the runner BEFORE the tick and independently of it: pending-queue
  // upkeep (confirmations / stuck-detection / fee-bumps / nonce reconciliation / latch clearing) plus
  // the periodic EOA-balance metric. Keeping it off the tick means a sustained discovery / lens / API
  // outage can't starve already-broadcast transactions of receipt checks and fee replacement.
  const maintain = async (blockNumber: bigint) => {
    await queue.onBlock(blockNumber)
    await balanceMonitor.maybeLog(blockNumber)
  }

  const runner = createRunner({
    getBlockNumber: () => getBlockNumber(client),
    tick,
    maintain,
    intervalMs: BLOCK_POLL_MS,
    logger,
    revertReason
  })
  runner.start()

  // Refresh the market whitelist on an interval, independent of the block loop, via a delay-spaced
  // self-reschedule (no busy loop). The union refreshes every source concurrently and reports each
  // source's failure itself (`markets.refresh_failed`), keeping that source's last-known-good rather
  // than emptying the whitelist; the tryCatch here is belt-and-braces so nothing can kill the schedule.
  // Also re-emits the bad-debt-only health signal while no venue is keyed.
  let stopped = false
  const refreshMarketsLoop = async () => {
    await delay(config.markets.refreshMs)
    if (stopped) return
    const { error } = await tryCatch(listedMarkets.refresh())
    // `refresh` is contractually non-throwing (it reports each source's failure itself), so reaching
    // this is a bug in the union, not an API blip — hence `error`, not `warn`.
    if (error) logger.error('markets.refresh_error', { detail: error.message })
    if (venues.length === 0) {
      logger.warn('quoting.no_routes', { detail: 'still no venue API keys — bad-debt-only' })
    }
    void refreshMarketsLoop()
  }
  void refreshMarketsLoop()

  // Prices refresh on their own timer rather than inside `refreshMarketsLoop`, and the FIRST fetch runs
  // here rather than at construction. `fetchWithRetry` is a 5s deadline times three retries plus
  // backoff, so a hanging tokens fetch could stall ~22s — which must delay neither the fail-closed,
  // safety-critical whitelist refresh nor, since the runner is already started, the first tick of a
  // redeploy landing mid-maturity. Until it lands every candidate is simply unpriced and worked in
  // discovery order, which is the source's own fail-open contract. `refresh` is contractually
  // non-throwing (it reports `prices.refresh_failed` itself), so the tryCatch is belt-and-braces and an
  // error here is a bug rather than an API blip.
  const refreshTokenPricesLoop = async () => {
    if (stopped) return
    const { error } = await tryCatch(tokenPrices.refresh())
    if (error) logger.error('prices.refresh_error', { detail: error.message })
    await delay(TOKEN_PRICES_REFRESH_MS)
    void refreshTokenPricesLoop()
  }
  void refreshTokenPricesLoop()

  // Graceful shutdown: stop the loops and log the pending set (hashes + nonces) plus the venue /
  // whitelist state for observability. Sends are fire-and-forget and chain truth wins on restart, so
  // there is nothing to persist or await-drain — a redeploy re-derives from chain.
  const shutdown = (signal: string) => {
    stopped = true
    heartbeatMonitor.stop()
    logger.info('shutdown', {
      signal,
      pending: queue.snapshot(),
      venues: venueSelector.snapshot(),
      listedMarkets: listedMarkets.snapshot(),
      tokenPrices: tokenPrices.snapshot()
    })
    void runner.stop().finally(() => process.exit(0))
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch(error => {
  // Config/client never came up, so we cannot honor LOG_LEVEL — emit the failure directly, exit non-zero.
  console.error(
    JSON.stringify({ level: 'error', event: 'startup.error', error: ensureError(error).message })
  )
  process.exitCode = 1
})
