import type { LogLevel } from '@repo/bot-kit'
import type { Venue } from '@repo/swaps'
import type { Address, Chain, Hex } from 'viem'

import { hasBumpHeadroom } from '@repo/bot-kit'
import { Executor } from '@repo/contracts'
import { RHC_MAX_CONCURRENT_QUOTES } from '@repo/swaps'
import { tryCatch } from '@repo/utils'
import { defineChain, getAddress, isAddress, isHex, parseEther, parseGwei } from 'viem'
import { base, mainnet } from 'viem/chains'

// Robinhood Chain is not in `viem/chains`. Mirrors the definition `bots/blue-liquidation` already
// carries — that bot has run on 4663 for a while, so the chain, its gas limits and the Orbit
// no-reorg queue handling are all proven here; only the Midnight address is new.
const robinhood = defineChain({
  id: 4663,
  name: 'Robinhood',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.mainnet.chain.robinhood.com'] } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } }
})

import { InvalidConfigError } from './invalid-config.error'
import {
  EXACT_QUOTE_BUCKET_BITS,
  EXACT_QUOTE_TTL_MS,
  EXACT_READS_PER_TICK
} from './runner/exact-reads'

// Swap venues are no longer a per-collateral config file: markets come from the Midnight markets API
// (the whitelist), and the enabled venues are inferred from which venue API keys are present in env.
// The 0x/1inch quoting adapters + the venue selector live in `@repo/swaps`.
const ZEROX_API_KEY_ENV = 'ZEROX_API_KEY'
const ONEINCH_API_KEY_ENV = 'ONEINCH_API_KEY'
const LIFI_API_KEY_ENV = 'LIFI_API_KEY'
const RIALTO_API_KEY_ENV = 'RIALTO_API_KEY'

// ---------------------------------------------------------------------------
// Per-chain Midnight deployment map
// ---------------------------------------------------------------------------

/**
 * Nominal block time per supported chain. Every block-denominated tunable is derived from a
 * wall-clock intent through {@link blocksFor}, so these are the only place the chains' differing
 * cadence is encoded — an ~6x ratio between Base and Ethereum mainnet.
 */
const BASE_BLOCK_TIME_MS = 2_000
const MAINNET_BLOCK_TIME_MS = 12_000
// Robinhood Chain (Arbitrum Orbit). Measured at 0.101 s over 1,000 blocks — roughly 20x faster than
// Base and 120x mainnet, so every blocksFor() derivation lands on a much larger block count for the
// same wall-clock intent. That is the intended behaviour and why these are durations, not literals.
const ROBINHOOD_BLOCK_TIME_MS = 101

/**
 * Converts a wall-clock intent into a block count at `blockTimeMs`, floored at one block (a target
 * shorter than one block must still wait a block, never zero).
 *
 * Block counts are expressed this way rather than as per-chain literals so the INTENT is the source
 * of truth: `blocksFor(8_000, …)` reads as "bump a stuck tx after ~8s" on every chain, whereas a bare
 * `4n` beside a `1n` is unauditable. Base's row reproduces the previous hard-coded values exactly by
 * construction, which `SHIPPED_ROWS` in `test/config.test.ts` asserts.
 */
const blocksFor = (ms: number, blockTimeMs: number) => Math.max(1, Math.round(ms / blockTimeMs))

/**
 * Wall-clock intent behind each block-denominated tunable, shared by every chain. Changing one of
 * these retimes that behaviour on all chains at once, which is the point: the value is a duration,
 * and only its expression in blocks is chain-specific.
 */
const SETTLED_COOLDOWN_MS = 40_000
const STUCK_MS = 8_000
const RECONCILE_MS = 6_000
const BALANCE_LOG_MS = 60_000
const BACKOFF_BASE_MS = 4_000
const BACKOFF_MAX_MS = 128_000

/**
 * Block-watcher poll interval, in milliseconds. Chain-INDEPENDENT, so it is not part of
 * {@link TuningConfig}: polling faster than the chain produces blocks is harmless, and the cost of an
 * extra `eth_blockNumber` is far below the cost of learning about a liquidatable position a block
 * late. Passed explicitly by `index.ts` so a change to bot-kit's own default cannot silently retime
 * this bot; `test/config.test.ts` asserts the two still agree.
 */
export const BLOCK_POLL_MS = 2_000

/**
 * Chain-specific values threaded straight into the `@repo/bot-kit` runner, queue, and balance
 * monitor (see `index.ts`). NONE of these has an env var — a deployment retunes them by editing the
 * chain's row.
 *
 * Block-denominated fields are counts of BLOCKS derived from a shared wall-clock intent via
 * {@link blocksFor}, so one behaviour keeps roughly one timing on a ~2s and a ~12s chain. Only
 * roughly: the count is rounded and floored at one block, and the queue compares it strictly
 * (`elapsed > stuckBlocks`), so mainnet's `stuckBlocks: 1n` first bumps after two blocks (~24s)
 * against an 8s intent. That is later than intended but not premature — the tx has had two blocks
 * to be included.
 */
export type TuningConfig = {
  /** Blocks a settled position stays suppressed before it may be re-attempted. */
  settledCooldownBlocks: bigint
  /** Blocks without a receipt before the queue fee-bumps a pending tx. */
  stuckBlocks: bigint
  /** Blocks between nonce reconciliations against chain state. */
  reconcileEveryBlocks: number
  /** Blocks between EOA gas-balance metric emissions. */
  balanceEveryBlocks: bigint
  /**
   * Fee-bump attempts before a stuck tx is dropped. Does not scale with block time — it is sized
   * against how fast the chain's basefee can climb (EIP-1559 allows +12.5% per block). Reachable
   * only while the bumped `maxFeePerGas` stays under `MAX_FEE_GWEI`, which is what the ladder test
   * in `test/config.test.ts` pins.
   */
  maxBumpAttempts: number
}

/**
 * This chain's DEFAULTS for the knobs an operator overrides from the environment. Resolved inside
 * `loadConfig` and deliberately NOT re-exposed on {@link Config}: a resolved value is only ever read
 * from the field that holds it (`maxGasLimit`, `priorityFeeWei`, `quoting.*`), so there is no
 * pre-override copy to read by mistake.
 */
type ChainDefaults = {
  /** `PRIORITY_FEE_GWEI` — first-send tip, as a decimal gwei string. */
  priorityFeeGwei: string
  /** `MAX_GAS_LIMIT` — ceiling on a signed tx's gas limit. Bounds spend only with `MAX_SPEND_ETH`. */
  maxGasLimit: bigint
  /** `SEIZE_CAP_MARGIN_BPS` — headroom shaved off the on-chain repay cap when sizing a seize. */
  seizeCapMarginBps: number
  /**
   * `MIN_SURPLUS_UNITS` — absolute floor on a plan's surplus, in LOAN-TOKEN UNITS (BOTS-81).
   *
   * Units, not bps, because the thing it bounds is gas — a fixed cost per liquidation, independent of
   * position size — and every rate-based gate is scale-invariant and therefore blind to dust. The
   * value is decimals-dependent: every loan token across these deployments is 6-decimal (USDC/USDG),
   * so 100_000 reads as $0.10. Re-derive it before pointing this bot at an 18-decimal loan token.
   */
  minSurplusUnits: bigint
  /** `MIN_SURPLUS_BPS` default: the surplus over break-even a firm quote must clear, in bps. */
  minSurplusBps: number
  /**
   * `DISCOVERY_FROM_BLOCK` — first block of the on-chain borrower scan; `null` runs API-only.
   *
   * Non-null only where Morpho does not index the chain. There the candidates endpoint returns nothing
   * and API-only discovery finds no pairs at all, while every health signal still reads green.
   */
  onchainFromBlock: bigint | null
  /** `BACKOFF_BASE_BLOCKS` — first step of the per-position failure backoff. */
  backoffBaseBlocks: bigint
  /** `BACKOFF_MAX_BLOCKS` — ceiling of the per-position failure backoff. */
  backoffMaxBlocks: bigint
}

/** Per-chain deployment address, runtime {@link TuningConfig}, and env-overridable defaults. */
export type ChainConfig = {
  chain: Chain
  midnight: Address
  tuning: TuningConfig
  defaults: ChainDefaults
}

const tuningFor = (blockTimeMs: number, maxBumpAttempts: number): TuningConfig => ({
  settledCooldownBlocks: BigInt(blocksFor(SETTLED_COOLDOWN_MS, blockTimeMs)),
  stuckBlocks: BigInt(blocksFor(STUCK_MS, blockTimeMs)),
  reconcileEveryBlocks: blocksFor(RECONCILE_MS, blockTimeMs),
  balanceEveryBlocks: BigInt(blocksFor(BALANCE_LOG_MS, blockTimeMs)),
  maxBumpAttempts
})

const defaultsFor = (
  blockTimeMs: number,
  rest: Omit<ChainDefaults, 'backoffBaseBlocks' | 'backoffMaxBlocks'>
): ChainDefaults => ({
  backoffBaseBlocks: BigInt(blocksFor(BACKOFF_BASE_MS, blockTimeMs)),
  backoffMaxBlocks: BigInt(blocksFor(BACKOFF_MAX_MS, blockTimeMs)),
  ...rest
})

// Chains this bot supports, with the Midnight deployment address and calibration per chain. The chain
// map is the one place a new chain is wired (add its `chain`, `midnight`, `tuning`, and `defaults`).
// The deployment address is genuinely per-chain — mainnet and Base are DIFFERENT addresses — though
// the deployed bytecode is byte-identical, so the ABI, lens, and sizing math are shared. The
// deployless lens needs no per-chain deployer (soltag bakes the CREATE2 factory + factoryData into
// its compiled output), but that factory must exist on-chain; the canonical 0x4e59… is present on
// both chains. On-chain validation of these addresses (getCode) runs at startup in `index.ts`.
// loadConfig fails loud for any CHAIN_ID not present here.
const CHAIN_MAP: Record<number, ChainConfig> = {
  [base.id]: {
    chain: base,
    midnight: getAddress('0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A'),
    tuning: tuningFor(BASE_BLOCK_TIME_MS, 3),
    defaults: defaultsFor(BASE_BLOCK_TIME_MS, {
      // Clears the in-block p95 tip in ~91% of Base blocks; escalation only adds 1.42x on top.
      priorityFeeGwei: '0.1',
      maxGasLimit: 15_000_000n,
      seizeCapMarginBps: 30,
      // 0 preserves upstream behaviour on Base, where this gate did not exist and gas economics were
      // never measured for it. Set it deliberately per chain rather than inheriting a guess.
      minSurplusUnits: 0n,
      minSurplusBps: 0,
      // Morpho indexes Base, so the candidates endpoint is authoritative there and a redundant log
      // scan would only add RPC load.
      onchainFromBlock: null
    })
  },
  [mainnet.id]: {
    chain: mainnet,
    midnight: getAddress('0x471686c42792F93528B000beF54bC10E3aa2045f'),
    // Mainnet basefee can rise 12.5% per block, so Base's 3-step ladder (1.42x) can fall further
    // behind the market on every bump; 6 escalates the tip ~2.03x.
    tuning: tuningFor(MAINNET_BLOCK_TIME_MS, 6),
    defaults: defaultsFor(MAINNET_BLOCK_TIME_MS, {
      // Mainnet tips are a real market, unlike Base's. A tip too low to include is not merely a
      // missed fill: it exhausts the bump ladder, drops the tx, and latches a nonce hole that stops
      // the bot sending at all. Sized against a p90 tip of ~2 gwei measured over ~1k blocks (basefee
      // ~0.2 gwei at the time); revisit against production inclusion data.
      priorityFeeGwei: '2',
      // Caps the units, not the cost — `MAX_SPEND_ETH` bounds `gas x fee`. Tightened here because
      // gas is the knowable factor: a liquidation exec sits well under this, while MAX_FEE_GWEI has
      // to stay wide enough for the bump ladder to survive a congested basefee (see
      // `maxBumpAttempts`), so it cannot be tightened to limit cost.
      maxGasLimit: 3_000_000n,
      // One-block oracle-drift headroom, and a mainnet block is ~6x the drift window of a Base one.
      seizeCapMarginBps: 60,
      // Unmeasured here too; mainnet gas would demand a far larger floor than either L2.
      minSurplusUnits: 0n,
      minSurplusBps: 0,
      onchainFromBlock: null
    })
  },
  [robinhood.id]: {
    chain: robinhood,
    midnight: getAddress('0x6120765Ba5336150BbdDdD0Cd9108B5bFD369632'),
    // Orbit chain with no reorgs and a ~0.101s block, so a stuck tx is re-tried almost immediately
    // and the ladder rarely gets past its first rung. Base's 3 is ample.
    tuning: tuningFor(ROBINHOOD_BLOCK_TIME_MS, 3),
    defaults: defaultsFor(ROBINHOOD_BLOCK_TIME_MS, {
      // Measured basefee is ~0.043 gwei and there is no real tip market on this chain — an 800k-gas
      // liquidation costs about $0.09. A tip an order of magnitude under Base's clears comfortably.
      priorityFeeGwei: '0.01',
      maxGasLimit: 15_000_000n,
      // Deliberately NOT scaled down in proportion to the block time. A 0.101s block implies a drift
      // window ~20x narrower than Base's, which would argue for ~2bps, but the margin also absorbs
      // oracle staleness and rounding, and 30bps of headroom costs nothing on a chain this cheap.
      // Over-reserving here loses a few bps of a bonus; under-reserving reverts the liquidation.
      seizeCapMarginBps: 30,
      // $0.10 against a measured cost of ~$0.04 per liquidation (200_435 gas x ~0.053 gwei at the
      // observed basefee). Sized from a real liquidation rather than a guess: the proof liquidation on
      // this chain cleared 0.147256 USDG, and the dust follow-up it triggered cleared 0.000449, so the
      // floor has to sit between them. It also must stay well under the achievable bonus — a
      // loan-as-collateral slot at 98% LLTV caps maxLif at ~1.006, so a 28-unit position can only ever
      // yield ~0.168 — which is why this is $0.10 and not a rounder, larger number.
      minSurplusUnits: 100_000n,
      // 30 bps over break-even on the exact quote, on top of the net-after-gas floor: with an LIF a few
      // bps over 1 and gas a few cents, a 0 bps bar let a sale net about nothing, every 40 s.
      minSurplusBps: 30,
      // Morpho indexes nothing on 4663, so this is the ONLY real borrower source on this chain.
      // A full scan from genesis: the whole Midnight history here is three Take events.
      onchainFromBlock: 0n
    })
  }
}

// ---------------------------------------------------------------------------
// Env table
// ---------------------------------------------------------------------------
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const
// The fee ceiling is deliberately NOT per-chain. It is not a bound on spend — `MAX_SPEND_ETH` is,
// and only the product `gas * fee` ever was — but the headroom the bump ladder escalates into:
// `bumpFees` DROPS a tx once the bumped maxFeePerGas would exceed it, and a drop latches a nonce
// hole that stops the bot sending at all.
//
// It does not make the ladder unconditional, and how far the ladder reaches turns on what the basefee
// does while a tx sits: a replacement's max is `max(prev * 1.125, 2*basefee + tip)`. Held flat, 300
// gwei carries mainnet's 6 attempts to a ~72 gwei basefee and Base's 3 to ~105. Rising at the
// EIP-1559 maximum it reaches only ~36 and ~25 — and Base is the tighter row despite its shallower
// ladder, because it waits 5 blocks between bumps to mainnet's 2, so the basefee compounds further.
// Past those the ladder truncates rather than the send failing outright. `test/config.test.ts` pins
// all four bounds, so retuning a fee knob, `stuckBlocks`, or `maxBumpAttempts` has to restate them.
const DEFAULT_MAX_FEE_GWEI = '300'

// Floor for `MAX_GAS_LIMIT`. Below the intrinsic cost of the cheapest possible transaction, the
// signing policy denies every prepared tx (`policy.ts` rejects `tx.gas > maxGasLimit`) while the
// process stays up and healthy — a silent do-nothing bot. Fail at startup instead.
const MIN_GAS_LIMIT = 21_000n

// What one transaction may cost, end to end. Neither ceiling bounds spend on its own: `MAX_GAS_LIMIT`
// caps the units and `MAX_FEE_GWEI` the price, and it is their PRODUCT that leaves the wallet — 15M
// gas at 300 gwei is 4.5 ETH. That product is asserted directly, by the signing policy against the
// gas the node actually estimated, and by the pending queue when it prices each bump.
//
// Chain-independent, because it is denominated in the gas token rather than in either chain's fee
// level. Deliberately generous: it is sized to bound a runaway, not to price a liquidation, and sits
// far above any plausible exec at either chain's real basefee. Calibrate down from production
// `tx.confirmed` gas once there is a distribution to calibrate against — no measured exec-gas figure
// exists yet, which is why this is a ceiling and not a budget.
const DEFAULT_MAX_SPEND_ETH = '0.5'
const PRIVATE_KEY_HEX_LENGTH = 66 // '0x' + 32 bytes

// Borrower-candidate discovery defaults (the markets liquidation-candidates endpoint). The URL is a
// public, unauthenticated endpoint, so it is safe to default in code (override via env per-env). The
// health-factor cutoff is intentionally tight — matured positions are always included regardless.
const DEFAULT_CANDIDATES_API_URL = 'https://api.morpho.org/markets/midnight/liquidation-candidates'
const DEFAULT_HEALTH_FACTOR_LTE = 1.02

// Quoting tunables, all optional with safe defaults so existing deployments are unaffected.
const DEFAULT_QUOTE_TIMEOUT_MS = 2500
const DEFAULT_HTTP_RPS = 2 // per-venue token-bucket refill; 1inch free tier is 1 RPS — set HTTP_RPS=1
const DEFAULT_HTTP_BURST = 5
const DEFAULT_HTTP_MAX_RETRIES = 2
const DEFAULT_LIQUIDATION_GAS_ESTIMATE = 1_200_000n
const DEFAULT_MAX_ROUTE_IMPACT_BPS = 500 // reject an aggregator route >5% below the oracle reference
// Slippage for the Pendle PT → underlying unwrap hop; a property of the unwrapper, not of any venue
// entry (the underlying's entry isn't known until after resolution). Keep well under
// MAX_ROUTE_IMPACT_BPS — it also haircuts the amount the downstream venue sells.
const DEFAULT_PENDLE_SLIPPAGE_BPS = 50
// Lower bound on swap execution cost. Skips a plan whose incentive headroom `(lif - 1)/lif` cannot
// cover even the cheapest route, before it costs a quote, a simulation and a gas estimate. Kept LOW
// deliberately: the floor is a pure time gate (3 bps suppresses until ~t+25s post-maturity on a
// 438bps-maxLif tier), and blinding the earliest seconds of a maturity is far more costly than a
// wasted quote. The 31 Jul archive implies (8.52, 15.83] for that maturity's basis regime; that is one
// observation and deliberately NOT the default.
const DEFAULT_HEADROOM_FLOOR_BPS = 3
// Pure break-even on both chains: at 0 the profitability gate compares two contract-derived
// quantities and carries no tuned value, so it can only reject plans that would have reverted
// on-chain. Deliberately NOT a per-chain value — it does not encode gas.

// Opt-in per-position cooldown (ms) after a liquidation attempt fails to produce a submittable tx
// (no route / quote failure / sim revert). 0 disables it — the default, so existing deployments
// re-attempt every tick as before.
const DEFAULT_POSITION_LIQUIDATION_COOLDOWN_MS = 0

// Market whitelist + venue-probing defaults. The markets API is Morpho's own (not a rate-limited
// venue), so it can be refreshed briskly. The probe uses an ISOLATED rps budget (see index.ts) so its
// bursts never queue ahead of a time-sensitive firm quote.
// The whitelist may read MORE THAN ONE markets endpoint (comma-separated), unioned per-source — see
// `MarketsConfig`. The default is the single public endpoint: an additional source widens what the bot
// will touch, so it must be opted into explicitly per deployment rather than shipped in the default.
const DEFAULT_MARKETS_API_URLS = ['https://api.morpho.org/v0/midnight/markets']
const DEFAULT_MARKETS_REFRESH_MS = 60_000

// The cached probe curve is a price LEVEL, so the route cost it yields decays with the pair's price.
// Post-maturity liquidation incentives are ~20bps and observed route cost is of the same order, so a
// multi-minute cache would decide candidate selection on a number that had moved further than the
// margin being decided. Venue ORDERING is drift-immune at any age (all venues share a refresh), so
// this bounds only the absolute cost term — see `createVenueSelector`.
const DEFAULT_PROBE_STALE_MS = 45_000
const DEFAULT_PROBE_HTTP_RPS = 1

// Decades of USD notional, converted per-collateral to base units against the token price (see
// `createVenueSelector`). Fixed and deliberately wide rather than fitted to observed seize sizes: a
// $0.01–$100k span brackets every real liquidation on any collateral, whereas the whole-token ladder
// it replaces put 90% of an 8-decimal, ~$80k/token collateral's seizes below its bottom rung.
const DEFAULT_PROBE_LADDER = ['0.01', '0.1', '1', '10', '100', '1000', '10000', '100000']

type Env = Record<string, string | undefined>

/**
 * Off-chain quoting + failure-backoff tunables (the multi-venue swap layer), plus the seize-sizing
 * safety margin (`seizeCapMarginBps`). The margin is a *sizing* knob, not an HTTP/route one, but it
 * lives here because the tick already threads `config.quoting.*` into both quoting and planning.
 */
export type QuotingConfig = {
  quoteTimeoutMs: number
  httpRps: number
  httpBurst: number
  httpMaxRetries: number
  maxRouteImpactBps: number
  /** Slippage (bps) for the Pendle PT → underlying unwrap hop (see the unwrapper). */
  pendleSlippageBps: number
  /** Headroom (bps) shaved off the on-chain repay cap when sizing a cap-binding seize-exact plan. */
  seizeCapMarginBps: number
  /** Surplus over the plan's contract-derived repay a quoted route must clear to be simulated. */
  minSurplusBps: number
  /** Lower bound (bps) on swap execution cost; skips plans whose incentive headroom cannot cover it. */
  headroomFloorBps: number
  /** Absolute floor on a plan's surplus in loan-token units; rejects dust no rate-based gate can. */
  minSurplusUnits: bigint
  backoffBaseBlocks: bigint
  backoffMaxBlocks: bigint
  /**
   * LIQUIDATION_GAS_ESTIMATE - gas one liquidation is priced at in every net-after-gas gate (seize,
   * swap in the callback, repay, sweeps). Priced at the tick gas price; an over-estimate only makes
   * the bot decline marginal sales.
   */
  gasEstimateUnits: bigint
  /** The on-chain venue exact depth readings (see createExactReader). */
  exactReads: {
    /** `EXACT_QUOTE_TTL_MS` — reuse of one (leg, size bucket) reading. */
    ttlMs: number
    /** `EXACT_QUOTE_BUCKET_BITS` — significant bits a size keeps in its bucket; `0` = exact sizes. */
    bucketBits: number
    /** `EXACT_READS_PER_TICK` — eth_calls one tick may spend on readings; `0` = unbounded. */
    budgetPerTick: number
    /** `EXACT_READ_CONCURRENCY` — quote eth_calls in flight at once. */
    maxConcurrent: number
  }
}

/**
 * Borrower-candidate discovery: the markets liquidation-candidates endpoint and its health-factor
 * cutoff. Discovery is over-inclusive by design — the on-chain lens is the source of truth — so these
 * only tune coverage/volume, never correctness.
 */
export type DiscoveryConfig = {
  /** Fully-qualified liquidation-candidates endpoint. Validated as a URL at load (fail-loud). */
  apiUrl: string
  /**
   * Health-factor cutoff sent as `health_factor_lte`: positions with HF at or below this — plus every
   * matured position (`include_matured`) — are returned. Floored at 1.0 so a misconfig can't drop
   * soon-to-be-liquidatable positions from the HF-triggered set.
   */
  healthFactorLte: number
  /**
   * First block of the on-chain borrower scan, or `null` to run API-only discovery.
   *
   * Set wherever Morpho does not index the chain: there the candidates endpoint returns nothing, and
   * API-only discovery yields no pairs at all while every health signal still reads green. `0n` is a
   * complete scan and is what Robinhood Chain uses — its entire Midnight history is a handful of
   * events, so there is nothing to gain by starting later and a later start can only lose borrowers.
   */
  onchainFromBlock: bigint | null
}

/**
 * Enabled swap venues + their optional host overrides. Venues are enabled by the PRESENCE of their API
 * key in env (secrets themselves are read at the point of use in index.ts, never stored here). There is
 * no slippage knob: the quoting layer derives each venue's allowance from the liquidation's break-even
 * output, so the min-out floor is economic rather than operator-chosen.
 */
export type VenueConfig = {
  enabled: Venue[]
  zeroxBaseUrl: string | undefined
  oneinchBaseUrl: string | undefined
  lifiBaseUrl: string | undefined
  rialtoBaseUrl: string | undefined
  /** Collaterals the operator refuses to seize/hold — skipped (no quote) even in a listed market. */
  excludeCollaterals: Address[]
}

/**
 * The Midnight markets API(s) used as the market WHITELIST: only listed markets are discovered, probed,
 * and liquidated. Over-inclusion is impossible (fail-closed); the on-chain lens remains the
 * correctness boundary. `refreshMs` caps how often the (cheap, non-rate-limited) endpoints are polled.
 */
export type MarketsConfig = {
  /**
   * One or more markets endpoints, in `MARKETS_API_URL` order and de-duplicated. The effective
   * whitelist is the union across the sources that are still fresh, so a deployment can read an
   * additional list (e.g. one carrying extra shorter-maturity markets) without either endpoint
   * becoming a single point of failure. Each is validated as a URL at load (fail-loud).
   */
  apiUrls: string[]
  refreshMs: number
  /**
   * Market ids whitelisted directly from env, unioned with whatever the endpoints list.
   *
   * Our own markets on Robinhood Chain carry Morpho's `listed` flag as false — that flag is their
   * app's trust layer and their call — so an endpoint-only whitelist lists nothing there and the bot
   * idles while looking healthy. These ids are markets we created and underwrite, so the operator
   * asserting them is the accurate source, not a remote flag we do not control.
   *
   * Empty by default, so existing deployments are unchanged and the whitelist stays fail-closed.
   */
  staticMarketIds: string[]
}

/**
 * Venue-probing knobs. The probe fetches indicative quotes across enabled venues at each log-scaled
 * `ladderSizes` rung, caches the per-venue rate curve for the pair for `staleMs`, and runs on its own
 * `httpRps` budget (isolated from firm quotes). Sizes stay as raw strings until converted
 * per-collateral; this bot wires a USD price source, so they are read as USD notional.
 */
export type ProbeConfig = {
  staleMs: number
  httpRps: number
  ladderSizes: string[]
}

export type Config = {
  chainId: number
  chain: Chain
  midnight: Address
  /** Chain-specific runtime values threaded into the bot-kit runner, queue, and balance monitor. */
  tuning: TuningConfig
  /** Ceiling on a signed tx's gas limit, enforced by the signing policy. See `maxSpendWei`. */
  maxGasLimit: bigint
  rpcUrl: string
  rpcUrlFallback: string | undefined
  liquidatorPrivateKey: Hex
  executooorAddress: Address
  /** Borrower-candidate discovery (the markets liquidation-candidates endpoint). */
  discovery: DiscoveryConfig
  /** Market whitelist (the Midnight markets API). */
  markets: MarketsConfig
  /** Enabled venues + global routing knobs. */
  venues: VenueConfig
  /** Venue-probing knobs. */
  probe: ProbeConfig
  quoting: QuotingConfig
  /**
   * Opt-in cooldown window (ms) before re-attempting a position whose last liquidation attempt failed
   * to produce a submittable tx. 0 disables it (re-attempt every tick). See
   * `POSITION_LIQUIDATION_COOLDOWN_MS`.
   */
  positionCooldownMs: number
  maxFeeWei: bigint
  /**
   * `MAX_SPEND_ETH` in wei — the ceiling on `gas * maxFeePerGas` for one transaction, and the only
   * field here that bounds spend. `maxGasLimit` and `maxFeeWei` bound its two factors.
   */
  maxSpendWei: bigint
  /** First-send `maxPriorityFeePerGas`. See `PRIORITY_FEE_GWEI`. */
  priorityFeeWei: bigint
  logLevel: LogLevel
}

function required(env: Env, name: string): string {
  const value = env[name]
  if (value === undefined || value.trim() === '') {
    throw new InvalidConfigError(`Missing required env var: ${name}`)
  }
  return value
}

// Parses an optional non-negative integer env var, with a default and optional min/max bounds.
function intEnv(
  env: Env,
  name: string,
  def: number,
  bounds: { min?: number; max?: number } = {}
): number {
  const raw = env[name]?.trim()
  if (!raw) return def
  if (!/^\d+$/.test(raw)) {
    throw new InvalidConfigError(`${name} must be a non-negative integer, got: ${env[name]}`)
  }
  const value = Number(raw)
  if (bounds.min !== undefined && value < bounds.min) {
    throw new InvalidConfigError(`${name} must be >= ${bounds.min}, got: ${env[name]}`)
  }
  if (bounds.max !== undefined && value > bounds.max) {
    throw new InvalidConfigError(`${name} must be <= ${bounds.max}, got: ${env[name]}`)
  }
  return value
}

// Parses an optional non-negative integer env var into a bigint, with a default and optional min
// bound. Zero stays legal by default — it is a meaningful value for the backoff knobs.
function bigintEnv(env: Env, name: string, def: bigint, bounds: { min?: bigint } = {}): bigint {
  const raw = env[name]?.trim()
  if (!raw) return def
  if (!/^\d+$/.test(raw)) {
    throw new InvalidConfigError(`${name} must be a non-negative integer, got: ${env[name]}`)
  }
  const value = BigInt(raw)
  if (bounds.min !== undefined && value < bounds.min) {
    throw new InvalidConfigError(`${name} must be at least ${bounds.min}, got: ${env[name]}`)
  }
  return value
}

// Parses an optional positive decimal env var, with a default and optional min bound. Decimal form
// only (same regex as MAX_FEE_GWEI) — rejects hex/exponent so it agrees with the other validators.
function numberEnv(env: Env, name: string, def: number, bounds: { min?: number } = {}): number {
  const raw = env[name]?.trim()
  if (!raw) return def
  if (!/^\d+(\.\d+)?$/.test(raw) || Number(raw) <= 0) {
    throw new InvalidConfigError(`${name} must be a positive number, got: ${env[name]}`)
  }
  const value = Number(raw)
  if (bounds.min !== undefined && value < bounds.min) {
    throw new InvalidConfigError(`${name} must be >= ${bounds.min}, got: ${env[name]}`)
  }
  return value
}

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value)
}

// Parses an optional boolean env var (`true`/`false`, case-insensitive), with a default. Any other
// non-empty value is operator error and fails loud.
function boolEnv(env: Env, name: string, def: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase()
  if (!raw) return def
  if (raw !== 'true' && raw !== 'false') {
    throw new InvalidConfigError(`${name} must be "true" or "false", got: ${env[name]}`)
  }
  return raw === 'true'
}

// Parses an optional comma-separated list of positive decimals (whole-token probe sizes) into raw
// string tokens, with a default. Fails loud on any empty/non-positive/malformed element rather than
// silently dropping it (a missing ladder point would skew the size buckets). Strings are kept raw so
// the selector converts them with `safeParseUnits` per-collateral (no lossy Number round-trip).
function ladderEnv(env: Env, name: string, def: string[]): string[] {
  const raw = env[name]?.trim()
  if (!raw) return def
  const sizes = raw.split(',').map(part => part.trim())
  for (const size of sizes) {
    if (!/^\d+(\.\d+)?$/.test(size) || Number(size) <= 0) {
      throw new InvalidConfigError(
        `${name} must be comma-separated positive numbers, got: ${env[name]}`
      )
    }
  }
  return sizes
}

// Parses an optional comma-separated list of endpoint URLs, with a default, de-duplicating while
// preserving order. Fails loud on any EMPTY entry (a leading/trailing/repeated comma is usually a
// misinterpolated env var, i.e. an intended source silently missing — a narrowed whitelist with no
// signal at all) and on any malformed element. De-duplication is on the PARSED URL with trailing path
// slashes canonicalized away, so trivially different spellings of one endpoint (a trailing slash, a
// default port) collapse instead of being polled twice and counted as two independent sources.
function urlListEnv(env: Env, name: string, def: string[]): string[] {
  const raw = env[name]?.trim()
  if (!raw) return def
  const urls = raw.split(',').map(part => part.trim())
  if (urls.some(part => part.length === 0)) {
    throw new InvalidConfigError(
      `${name} must not contain empty entries (leading, trailing, or repeated commas), got: ${env[name]}`
    )
  }
  const normalized = urls.map(url => {
    const parsed = tryCatch(() => new URL(url))
    if (parsed.error) {
      throw new InvalidConfigError(`${name} is not a valid URL: ${url}`)
    }
    parsed.data.pathname = parsed.data.pathname.replace(/\/+$/, '')
    return parsed.data.toString()
  })
  return [...new Set(normalized)]
}

// Parses an optional comma-separated list of addresses into checksummed `Address`es, with `[]` as the
// default. Fails loud on any malformed element (operator error).
/**
 * Comma-separated 32-byte hex ids. Mirrors {@link addressListEnv}: fail loud on a malformed entry
 * rather than dropping it, because a silently ignored market id is a liquidation that never happens
 * and no log line anyone reads.
 */
function hexListEnv(env: Env, name: string): Hex[] {
  const raw = env[name]?.trim()
  if (!raw) return []
  return raw
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .map(part => {
      if (!isHex(part) || part.length !== 66) {
        throw new InvalidConfigError(`${name} contains an invalid 32-byte market id: ${part}`)
      }
      return part.toLowerCase() as Hex
    })
}

function addressListEnv(env: Env, name: string): Address[] {
  const raw = env[name]?.trim()
  if (!raw) return []
  return raw
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .map(part => {
      if (!isAddress(part, { strict: false })) {
        throw new InvalidConfigError(`${name} contains an invalid address: ${part}`)
      }
      return getAddress(part)
    })
}

/**
 * Reads the full env table into a typed, validated {@link Config}. Throws on any missing
 * required var, malformed value, or unknown `CHAIN_ID` — the bot must fail loud at startup
 * rather than run half-configured. On-chain checks (e.g. that `EXECUTOOOR_ADDRESS` holds code)
 * run separately at startup in `index.ts` once a public client exists.
 */
export function loadConfig(
  env: Env = process.env,
  deps: { chainMap?: Record<number, ChainConfig> } = {}
): Config {
  const chainMap = deps.chainMap ?? CHAIN_MAP

  const chainIdRaw = required(env, 'CHAIN_ID')
  if (!/^\d+$/.test(chainIdRaw)) {
    // Plain decimal only — reject hex (Number('0x1')) and exponent (Number('1e3')) forms.
    throw new InvalidConfigError(`CHAIN_ID must be a positive integer, got: ${chainIdRaw}`)
  }
  const chainId = Number(chainIdRaw)
  const chainConfig = chainMap[chainId]
  if (!chainConfig) {
    const supported = Object.keys(chainMap).join(', ') || '(none configured)'
    throw new InvalidConfigError(
      `Unsupported CHAIN_ID ${chainId}; supported chain ids: ${supported}`
    )
  }
  // `tuning` is threaded to bot-kit as-is; `defaults` only ever appears in the `def` position of the
  // env parsers below, so an explicitly-set env var always wins.
  const { tuning, defaults } = chainConfig

  const rpcUrl = required(env, 'RPC_URL')

  const liquidatorPrivateKey = required(env, 'LIQUIDATOR_PRIVATE_KEY')
  if (
    !isHex(liquidatorPrivateKey, { strict: true }) ||
    liquidatorPrivateKey.length !== PRIVATE_KEY_HEX_LENGTH
  ) {
    throw new InvalidConfigError('LIQUIDATOR_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string')
  }

  // The Executor singleton has a deterministic CREATE2 address (soltag bakes the canonical factory +
  // salt into `Executor.with()`), so EXECUTOOOR_ADDRESS is optional — we default to that derived
  // address, which the deploy script and the deployless lens also use (one source of truth). Set the
  // env only to override (e.g. a non-standard deployment).
  const executooorOverride = env.EXECUTOOOR_ADDRESS?.trim()
  if (executooorOverride && !isAddress(executooorOverride, { strict: false })) {
    throw new InvalidConfigError(`EXECUTOOOR_ADDRESS is not a valid address: ${executooorOverride}`)
  }
  const executooorAddress = executooorOverride
    ? getAddress(executooorOverride)
    : getAddress(Executor.with().address)

  const logLevel = env.LOG_LEVEL?.trim() || 'info'
  if (!isLogLevel(logLevel)) {
    throw new InvalidConfigError(
      `LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got: ${env.LOG_LEVEL}`
    )
  }

  // Decimal gwei STRINGS, substituted only in the `||` fallback position so the validation below is
  // identical whether the value came from env or from a default.
  const maxFeeGwei = env.MAX_FEE_GWEI?.trim() || DEFAULT_MAX_FEE_GWEI
  if (!/^\d+(\.\d+)?$/.test(maxFeeGwei) || Number(maxFeeGwei) <= 0) {
    throw new InvalidConfigError(`MAX_FEE_GWEI must be a positive number, got: ${env.MAX_FEE_GWEI}`)
  }

  const priorityFeeGwei = env.PRIORITY_FEE_GWEI?.trim() || defaults.priorityFeeGwei
  if (!/^\d+(\.\d+)?$/.test(priorityFeeGwei) || Number(priorityFeeGwei) <= 0) {
    throw new InvalidConfigError(
      `PRIORITY_FEE_GWEI must be a positive number, got: ${env.PRIORITY_FEE_GWEI}`
    )
  }
  const priorityFeeWei = parseGwei(priorityFeeGwei)
  if (priorityFeeWei <= 0n) {
    throw new InvalidConfigError(
      `PRIORITY_FEE_GWEI must be at least 1 wei, got: ${env.PRIORITY_FEE_GWEI}`
    )
  }
  const maxFeeWei = parseGwei(maxFeeGwei)
  if (!hasBumpHeadroom(priorityFeeWei, maxFeeWei)) {
    // Name each side's SOURCE: the pair is resolved from two independent fallbacks, so an operator who
    // set only one of them would otherwise see an error quoting a value they never configured.
    const source = (envValue: string | undefined, fallback: string) =>
      envValue?.trim() ? 'env' : fallback
    throw new InvalidConfigError(
      `PRIORITY_FEE_GWEI (${priorityFeeGwei}, from ${source(env.PRIORITY_FEE_GWEI, `chain ${chainId} default`)}) leaves no room to bump under MAX_FEE_GWEI (${maxFeeGwei}, from ${source(env.MAX_FEE_GWEI, 'built-in default')})`
    )
  }

  // A budget under one gas unit at the fee ceiling could never admit any transaction, which would be
  // the same silent do-nothing bot that MIN_GAS_LIMIT guards against from the other direction.
  const maxSpendEth = env.MAX_SPEND_ETH?.trim() || DEFAULT_MAX_SPEND_ETH
  if (!/^\d+(\.\d+)?$/.test(maxSpendEth) || Number(maxSpendEth) <= 0) {
    throw new InvalidConfigError(
      `MAX_SPEND_ETH must be a positive decimal, got: ${env.MAX_SPEND_ETH}`
    )
  }
  const maxSpendWei = parseEther(maxSpendEth)
  if (maxSpendWei < MIN_GAS_LIMIT * priorityFeeWei) {
    throw new InvalidConfigError(
      `MAX_SPEND_ETH (${maxSpendEth}) cannot pay for ${MIN_GAS_LIMIT} gas at PRIORITY_FEE_GWEI (${priorityFeeGwei})`
    )
  }

  // Enabled venues are inferred from which venue API keys are present — there is no per-collateral
  // routing file anymore. With no key present the bot can only discover positions and realize pure
  // bad debt (which needs no swap), never actually swap-liquidate — so that degraded posture must be
  // opted into explicitly (`ALLOW_BAD_DEBT_ONLY=true`); otherwise fail loud rather than silently run
  // half-armed (a rotated/forgotten key must not quietly disable liquidations).
  const allowBadDebtOnly = boolEnv(env, 'ALLOW_BAD_DEBT_ONLY', false)
  const enabledVenues: Venue[] = []
  // On-chain Uniswap v3/v4 on Robinhood Chain: quoted through the quoter contracts at the exact size,
  // so it is the one venue whose output is the pools' real depth — and it needs no key or API. Its
  // addresses exist on 4663 alone, so enabling it anywhere else is a configuration error rather than a
  // venue that silently never fills. On 4663 it is ON by default and always quoted FIRST (the quoting
  // walk pins it ahead of every HTTP venue): it is the one venue proven end to end through the
  // Executor's callback on this chain (fork suite, lb-fork-liq). LiFi, 0x and 1inch keep exactly the
  // gates they had before it existed, on every chain, so a deployment keeps every route it had; on
  // 4663 they are the fallback for a sale the pools cannot fill.
  const onRhc = chainId === 4663
  if (boolEnv(env, 'ENABLE_UNISWAP_RHC', onRhc)) {
    if (!onRhc) {
      throw new InvalidConfigError(
        `ENABLE_UNISWAP_RHC is for Robinhood Chain (4663) only; CHAIN_ID is ${chainId}`
      )
    }
    enabledVenues.push('uniswap-rhc')
  }
  // LiFi first: broadest aggregator coverage, so it is the default cold-cache order before the probe
  // selector ranks by actual output. 0x and 1inch follow. LiFi works keyless, so it is enabled by
  // either a present LIFI_API_KEY (which also raises rate limits) or an explicit ENABLE_LIFI opt-in;
  // 0x/1inch have no keyless mode and are gated purely on their key.
  const enableLifi = boolEnv(env, 'ENABLE_LIFI', false) || Boolean(env[LIFI_API_KEY_ENV]?.trim())
  if (enableLifi) enabledVenues.push('lifi')
  if (env[ZEROX_API_KEY_ENV]?.trim()) enabledVenues.push('0x')
  if (env[ONEINCH_API_KEY_ENV]?.trim()) enabledVenues.push('1inch')
  // Rialto (the propAMM only quotes Robinhood Chain) needs BOTH an explicit `ENABLE_RIALTO=true` and
  // its key: off by default everywhere, and the key is handed to the client only then (index.ts).
  // Before, the key alone listed the venue but was never passed to the client, so every Rialto quote
  // was refused (HTTP 401, lb-fork-liq venue probe): the key alone armed a venue that could not work.
  if (boolEnv(env, 'ENABLE_RIALTO', false)) {
    if (!env[RIALTO_API_KEY_ENV]?.trim()) {
      throw new InvalidConfigError(`ENABLE_RIALTO=true needs ${RIALTO_API_KEY_ENV}`)
    }
    enabledVenues.push('rialto')
  }
  if (enabledVenues.length === 0 && !allowBadDebtOnly) {
    throw new InvalidConfigError(
      `No venues enabled (on 4663 leave ENABLE_UNISWAP_RHC on; or set ENABLE_LIFI=true or ${LIFI_API_KEY_ENV} / ${ZEROX_API_KEY_ENV} / ${ONEINCH_API_KEY_ENV}; Rialto needs ENABLE_RIALTO=true and ${RIALTO_API_KEY_ENV}). Set at least one, or set ALLOW_BAD_DEBT_ONLY=true to run in bad-debt-only mode.`
    )
  }
  const zeroxBaseUrl = env.ZEROX_BASE_URL?.trim() || undefined
  if (zeroxBaseUrl && tryCatch(() => new URL(zeroxBaseUrl)).error) {
    throw new InvalidConfigError(`ZEROX_BASE_URL is not a valid URL: ${zeroxBaseUrl}`)
  }
  const oneinchBaseUrl = env.ONEINCH_BASE_URL?.trim() || undefined
  if (oneinchBaseUrl && tryCatch(() => new URL(oneinchBaseUrl)).error) {
    throw new InvalidConfigError(`ONEINCH_BASE_URL is not a valid URL: ${oneinchBaseUrl}`)
  }
  const lifiBaseUrl = env.LIFI_BASE_URL?.trim() || undefined
  if (lifiBaseUrl && tryCatch(() => new URL(lifiBaseUrl)).error) {
    throw new InvalidConfigError(`LIFI_BASE_URL is not a valid URL: ${lifiBaseUrl}`)
  }
  const rialtoBaseUrl = env.RIALTO_BASE_URL?.trim() || undefined
  if (rialtoBaseUrl && tryCatch(() => new URL(rialtoBaseUrl)).error) {
    throw new InvalidConfigError(`RIALTO_BASE_URL is not a valid URL: ${rialtoBaseUrl}`)
  }
  const venues: VenueConfig = {
    enabled: enabledVenues,
    zeroxBaseUrl,
    oneinchBaseUrl,
    lifiBaseUrl,
    rialtoBaseUrl,
    excludeCollaterals: addressListEnv(env, 'EXCLUDE_COLLATERALS')
  }

  // Market whitelist endpoint(s) — one, or a comma-separated list that is unioned per-source. Default
  // to the public markets API; fail loud on any malformed entry.
  const markets: MarketsConfig = {
    apiUrls: urlListEnv(env, 'MARKETS_API_URL', DEFAULT_MARKETS_API_URLS),
    refreshMs: intEnv(env, 'MARKETS_REFRESH_MS', DEFAULT_MARKETS_REFRESH_MS, { min: 1 }),
    staticMarketIds: hexListEnv(env, 'MARKET_IDS')
  }

  const probe: ProbeConfig = {
    staleMs: intEnv(env, 'PROBE_STALE_MS', DEFAULT_PROBE_STALE_MS, { min: 1 }),
    httpRps: intEnv(env, 'PROBE_HTTP_RPS', DEFAULT_PROBE_HTTP_RPS, { min: 1 }),
    ladderSizes: ladderEnv(env, 'PROBE_LADDER', DEFAULT_PROBE_LADDER)
  }

  const quoting: QuotingConfig = {
    quoteTimeoutMs: intEnv(env, 'QUOTE_TIMEOUT_MS', DEFAULT_QUOTE_TIMEOUT_MS, { min: 1 }),
    httpRps: intEnv(env, 'HTTP_RPS', DEFAULT_HTTP_RPS, { min: 1 }),
    httpBurst: intEnv(env, 'HTTP_BURST', DEFAULT_HTTP_BURST, { min: 1 }),
    httpMaxRetries: intEnv(env, 'HTTP_MAX_RETRIES', DEFAULT_HTTP_MAX_RETRIES, { min: 0 }),
    maxRouteImpactBps: intEnv(env, 'MAX_ROUTE_IMPACT_BPS', DEFAULT_MAX_ROUTE_IMPACT_BPS, {
      min: 0,
      max: 10_000
    }),
    pendleSlippageBps: intEnv(env, 'PENDLE_SLIPPAGE_BPS', DEFAULT_PENDLE_SLIPPAGE_BPS, {
      min: 0,
      max: 10_000
    }),
    seizeCapMarginBps: intEnv(env, 'SEIZE_CAP_MARGIN_BPS', defaults.seizeCapMarginBps, {
      min: 0,
      max: 10_000
    }),
    minSurplusBps: intEnv(env, 'MIN_SURPLUS_BPS', defaults.minSurplusBps, {
      min: 0,
      max: 10_000
    }),
    minSurplusUnits: bigintEnv(env, 'MIN_SURPLUS_UNITS', defaults.minSurplusUnits, { min: 0n }),
    headroomFloorBps: intEnv(env, 'HEADROOM_FLOOR_BPS', DEFAULT_HEADROOM_FLOOR_BPS, {
      min: 0,
      max: 10_000
    }),
    backoffBaseBlocks: bigintEnv(env, 'BACKOFF_BASE_BLOCKS', defaults.backoffBaseBlocks),
    backoffMaxBlocks: bigintEnv(env, 'BACKOFF_MAX_BLOCKS', defaults.backoffMaxBlocks),
    gasEstimateUnits: bigintEnv(env, 'LIQUIDATION_GAS_ESTIMATE', DEFAULT_LIQUIDATION_GAS_ESTIMATE, {
      min: 21_000n
    }),
    exactReads: {
      ttlMs: intEnv(env, 'EXACT_QUOTE_TTL_MS', EXACT_QUOTE_TTL_MS, { min: 0, max: 600_000 }),
      bucketBits: intEnv(env, 'EXACT_QUOTE_BUCKET_BITS', EXACT_QUOTE_BUCKET_BITS, {
        min: 0,
        max: 64
      }),
      budgetPerTick: intEnv(env, 'EXACT_READS_PER_TICK', EXACT_READS_PER_TICK, { min: 0 }),
      maxConcurrent: intEnv(env, 'EXACT_READ_CONCURRENCY', RHC_MAX_CONCURRENT_QUOTES, {
        min: 1,
        max: 64
      })
    }
  }

  // Borrower-candidate discovery endpoint. Default to the public markets API; fail loud at startup on
  // a malformed override rather than at the first tick's fetch.
  const apiUrl = env.LIQUIDATION_CANDIDATES_API_URL?.trim() || DEFAULT_CANDIDATES_API_URL
  if (tryCatch(() => new URL(apiUrl)).error) {
    throw new InvalidConfigError(`LIQUIDATION_CANDIDATES_API_URL is not a valid URL: ${apiUrl}`)
  }
  const discovery: DiscoveryConfig = {
    apiUrl,
    healthFactorLte: numberEnv(env, 'HEALTH_FACTOR_LTE', DEFAULT_HEALTH_FACTOR_LTE, { min: 1 }),
    onchainFromBlock:
      env.DISCOVERY_FROM_BLOCK?.trim() === undefined || env.DISCOVERY_FROM_BLOCK?.trim() === ''
        ? defaults.onchainFromBlock
        : bigintEnv(env, 'DISCOVERY_FROM_BLOCK', defaults.onchainFromBlock ?? 0n, { min: 0n })
  }

  return {
    chainId,
    chain: chainConfig.chain,
    midnight: chainConfig.midnight,
    tuning,
    maxGasLimit: bigintEnv(env, 'MAX_GAS_LIMIT', defaults.maxGasLimit, { min: MIN_GAS_LIMIT }),
    rpcUrl,
    rpcUrlFallback: env.RPC_URL_FALLBACK?.trim() || undefined,
    liquidatorPrivateKey,
    executooorAddress,
    discovery,
    markets,
    venues,
    probe,
    quoting,
    positionCooldownMs: intEnv(
      env,
      'POSITION_LIQUIDATION_COOLDOWN_MS',
      DEFAULT_POSITION_LIQUIDATION_COOLDOWN_MS,
      { min: 0 }
    ),
    maxFeeWei,
    maxSpendWei,
    priorityFeeWei,
    logLevel
  }
}
