import type { Backoff, CooldownStore, Logger, SimulateResult, SubmitOutcome } from '@repo/bot-kit'
import type { QuoteOutcome, SwapPlan, Venue, VenueCostEstimate, VenuePair } from '@repo/swaps'
import type { Address } from 'viem'

import { canSellBalance, curveIsTrusted, isOnChainVenue, venuePairKey } from '@repo/swaps'
import { assertNever, lensKey, tryCatch } from '@repo/utils'
import { formatUnits, toFunctionSelector } from 'viem'

import type { BorrowerCandidate } from '../discovery/borrowers'
import type { Market } from '../execution/encode-call'
import type { LiquidationPlan, PlanSkipReason } from '../sizing/plan'
import type { LensInput, LensOut } from '../state/lens.sol'
import type { TickExactReads } from './exact-reads'
import type { RevertStreakStore } from './revert-streak'

import { MAX_PRESELECTED_CANDIDATES_PER_POSITION } from '../constants'
import { USD_PRICE_SCALE_DECIMALS } from '../discovery/token-prices'
import { expectedLoanOut } from '../execution/swap-step'
import {
  capCandidates,
  isBadDebtRealization,
  planCandidateCap,
  planCandidates,
  planSurplus,
  resizePlan
} from '../sizing/plan'
import { isLiquidatable, planInputFromLens } from './eligibility'
import { assessProfitability } from './profitability'
import { rankByNetUsdSurplus, scoreNetOfRouteCost } from './ranking'

/**
 * Per-tick outcome tally, emitted as `tick.end`, ordered as the pipeline runs. On a tick that ran to
 * completion (`complete: true`) these identities hold, so a stage added without a counter breaks a
 * sum instead of silently dropping a position:
 *
 * ```text
 * pairs        >= liquidatable
 * liquidatable === inflightSkipped + planSkipped + planned          (per POSITION)
 * candidates   === cooledDown + backoffSkipped + siblingSkipped + preselectSkipped
 *                  + deferred + noSwapPath + quoteFailed + quoteUnprofitable + ok + reverted
 * ok           === submitted + notSent
 * notSent      === sendRefused + sendReverted + sendRejected
 * ```
 *
 * **The two middle identities count different things**, because one position can yield several
 * candidates — one per activated collateral slot and mode. Everything up to sizing is per position;
 * everything phase B works is per candidate, since that is what a quote and a simulation are spent on.
 * `candidates >= planned`, with equality only when every position had exactly one activated slot in
 * exactly one open mode (a matured-and-unhealthy slot is sized in both).
 *
 * A new loop **exit** must join one of these sums; a new **attribute** of a position that is still
 * worked must not (it would double-count). Any future pre-quote skip therefore belongs in the
 * `candidates` sum, and any future plan-stage skip rides `planSkipped`. `unpriced` is an attribute: an
 * unpriced candidate is still worked, just ordered last, so it deliberately joins no sum.
 *
 * On `complete: false` the `ok` identity is short by one: an aborting `submit` throws after `ok` was
 * counted. The `notSent` decomposition still holds, since that throw increments none of its four terms.
 */
type TickCounters = {
  /** Lens inputs read this tick — the post-whitelist discovery universe. */
  pairs: number
  /** Positions the chain says are liquidatable at this block. A market gauge, not a bot decision. */
  liquidatable: number
  /**
   * Skipped because a tx for this label is in flight. The queue's backpressure set also holds labels
   * that SETTLED within `settledCooldownBlocks`, so this can be non-zero while the queue is empty.
   */
  inflightSkipped: number
  /**
   * Skipped because sizing produced no plan for ANY `(slot, mode)` candidate — see the `plan.skipped`
   * events, each carrying the `collateralIndex` it belongs to, for the per-candidate reasons.
   */
  planSkipped: number
  planned: number
  /**
   * `(slot, mode)` candidates phase A produced across all planned positions. Exceeds `planned` on a
   * multi-collateral position, and on a matured-and-unhealthy one (sized in both open modes). The head
   * of the per-candidate identity — phase B iterates whatever `preselectSkipped` did not drop.
   */
  candidates: number
  cooledDown: number
  backoffSkipped: number
  /**
   * Candidates dropped because an earlier, higher-ranked candidate for the SAME position already
   * broadcast this tick. One `liquidate` per position per tick — its siblings are alternatives, not
   * additional work.
   */
  siblingSkipped: number
  /**
   * Candidates dropped by preselection, before any venue call was spent on them, in three places that
   * share one counter because all are the same verdict — "this position's better alternatives already
   * had their turn" — each distinguished by the `reason` on its `preselect.skipped` line:
   *
   * - `probe_cap` — beyond twice the position's plan cap on the GROSS ordering, dropped
   *   before its route was even resolved. The one cap applied blind, because it is what bounds the
   *   indicative probe traffic that learning the cost would cost.
   * - `position_cap` — beyond `planCandidateCap(activeLegs)` on the FINAL net-of-route-cost
   *   ordering. Sizing used to truncate silently on gross surplus, before route cost could reorder;
   *   it now returns every candidate and the drop is both later and visible.
   * - `fall_through_bound` — the position had already spent
   *   `MAX_PRESELECTED_CANDIDATES_PER_POSITION` attempts this tick.
   *
   * **A `cooledDown`, `backoffSkipped` or `siblingSkipped` candidate does NOT consume the bound**, and
   * the reason is not symmetry: the bound exists to cap HTTP calls per position, and a suppressed
   * candidate spends none. Both suppression stores are keyed by POSITION and neither is written until
   * the tick's `finally`, so their verdict is constant across a position's candidates within one tick —
   * were they to consume the bound, a cooled-down position would report its first candidates as
   * `cooledDown` and the rest as `preselectSkipped`, splitting one verdict across two counters.
   *
   * The bound also never drops a position's best swap-free candidate, which is exempt however late it
   * ranks: it is the only kind guaranteed to be fundable, so its worst case is one wasted attempt while
   * dropping it can forfeit the position (see {@link capCandidates}). It is likewise never applied to a
   * position whose route costs are unknown, since the ordering it would cut is then only gross surplus.
   */
  preselectSkipped: number
  /**
   * Left to the next tick because the read budget ran out before their exact reading: never quoted
   * blind at full size, never backed off, and not counted against the position's attempts.
   */
  deferred: number
  noSwapPath: number
  quoteFailed: number
  /**
   * Quoted successfully, but the route could not cover the repay `liquidate` would pull. Two producers,
   * counted together because they are the same verdict at different strictness: the quoting layer
   * refusing every venue whose GUARANTEED output misses break-even (`floor_unmet`), and
   * {@link assessProfitability} refusing an EXPECTED output under the configured threshold.
   *
   * An economic skip, not a failure: deliberately no backoff and no cooldown, because both sides of the
   * comparison move on a ten-second scale — the LIF ramp lifts break-even while route cost is itself
   * volatile — so this outcome says almost nothing about the next attempt.
   */
  quoteUnprofitable: number
  ok: number
  reverted: number
  /** Broadcast: the queue reported a transaction actually went out. */
  submitted: number
  /** The queue returned without broadcasting (a send failure, or a queue-wide refusal). */
  notSent: number
  /**
   * A queue-wide refusal (aborted send latch, failed nonce sync, nonce hole) that would have refused
   * any position, so it is held against none — see {@link SubmitOutcome}.
   */
  sendRefused: number
  /**
   * The node declined THIS plan with an on-chain execution revert. An economic outcome post-maturity,
   * counted separately from {@link TickCounters.sendRejected} because it deliberately does not extend
   * the position's suppression window: every one observed on 2026-08-28 was a min-out shortfall against
   * whichever pool the aggregator routed through, and the LIF ramp lifts break-even on a wall-clock
   * scale, so it says nothing about the next block.
   *
   * **Not folded into `quoteUnprofitable`**, however similar the verdict reads: that counter sits in the
   * per-candidate `candidates` sum and this candidate was already counted there as `ok`, so sharing it
   * would break that identity by one for every execution-reverted send.
   */
  sendReverted: number
  /** The send machinery failed (nonce, funds, RPC) — nothing was learned about the plan, so it backs off. */
  sendRejected: number
  /**
   * Planned candidates whose loan token had no usable USD price, so they were ordered last rather than
   * ranked. An attribute of a worked position, not a loop exit — it joins no identity. A persistently
   * high value means the price snapshot is not covering the loan tokens we actually liquidate.
   */
  unpriced: number
}

/**
 * Log level per skip reason. The first three negate `isLiquidatable`, so reaching them means we
 * planned a position the chain does not consider liquidatable — the line reads as a live assertion.
 * The rest are ordinary outcomes for a genuinely liquidatable position, so they stay at `info`.
 *
 * A reason that fires identically for every candidate in a group belongs at `debug`: one line per
 * position per block is how the 31 Jul post-mortem ended up with hundreds of identical warnings to
 * wade through.
 */
const LEVEL_BY_REASON: Record<PlanSkipReason, 'debug' | 'info' | 'warn'> = {
  no_debt: 'warn',
  locked: 'warn',
  healthy_pre_maturity: 'warn',
  cap_not_positive: 'info',
  nothing_to_seize: 'info',
  seize_rounds_to_zero: 'info',
  // Unliquidatable in normal mode rather than transient: it clears only when the oracle moves or the
  // position matures into post-maturity mode, where the RCF cap does not apply.
  writeoff_below_max_debt: 'info',
  // A rate, not a per-position quantity: headroom is `(lif - 1)/lif`, so every candidate sharing a
  // (maturity, maxLif, mode) group evaluates identically. At `info` that is one line per position per
  // block — the shape that gave the 31 Jul post-mortem hundreds of identical warnings. Doubly so now
  // that a matured-and-unhealthy slot emits a post-maturity candidate that is EXPECTED to be gated
  // early in its ramp while the normal-mode one proceeds.
  insufficient_headroom: 'debug',
  // The residue a cap-bound liquidation leaves (BOTS-81). This key was missing, so the first dust
  // skip called `logger[undefined]` and threw out of the tick — on every block, for as long as the
  // residue stood, which is exactly the end state of every multi-pass basket liquidation.
  below_dust_floor: 'info'
}

/**
 * One `(position, collateral slot, mode)` candidate that produced a plan in phase A, carrying its
 * score so phase B can be ordered.
 *
 * A position with several activated collaterals contributes SEVERAL entries sharing one `label`, and
 * they are alternatives: phase B works down the ranking and submits at most one per position. That is
 * why `label`-keyed state (in-flight, backoff, cooldown) is applied per position rather than per
 * entry — see the phase B preamble in {@link runTick}.
 */
type SizedCandidate = {
  pair: LensInput
  /** The position's {@link lensKey} — suppression-store key AND the `id` field of every log event. */
  label: string
  out: LensOut
  plan: LiquidationPlan
  /** Oracle-only surplus in loan units — see {@link planSurplus}. Logged for forensics. */
  surplus: bigint
  /** {@link SizedCandidate.surplus} in USD at `10 ** USD_PRICE_SCALE_DECIMALS`; `null` when unpriced. */
  surplusUsd: bigint | null
}

/**
 * Phase A of a tick: turn the fresh lens batch into sized, scored candidates. Filters to positions the
 * chain says are liquidatable and not already in flight, sizes each of a position's activated
 * collateral slots, and scores every resulting plan by oracle surplus converted to USD.
 *
 * Emits one candidate PER PLAN, not per position, so a multi-collateral position enters phase B as
 * several ranked alternatives.
 *
 * **Deliberately synchronous, and the type signature is the enforcement.** `await` here would add
 * latency to exactly the maturity burst the ordering exists to win, and — less obviously — it would
 * break the ranking's internal consistency: the price snapshot is replaced wholesale by an independent
 * refresh loop, so yielding mid-phase would score some candidates against one snapshot and the rest
 * against the next. Because this function is not `async`, both hazards are compile errors rather than
 * review comments. Keep it that way; a stage that genuinely needs I/O belongs in {@link prepareRoutes}
 * (phase A.5), which runs once over the whole sized batch rather than per position.
 *
 * Side effect: increments `counters` in place (`liquidatable`, `inflightSkipped`, `planSkipped`,
 * `planned`, `unpriced`) and emits `plan.skipped` for each position sizing rejected. A sizing skip
 * records neither backoff nor cooldown — see {@link PlanOutcome}.
 */
const sizeCandidates = (deps: {
  pairs: readonly LensInput[]
  lensOut: Map<string, LensOut>
  inflight: ReadonlySet<string>
  seizeCapMarginBps: number
  /** Per-position override of the cap margin — wider after an RCF revert, see {@link RcfStrikes}. */
  marginFor?: (label: string) => number | undefined
  minSurplusUnits: bigint
  headroomFloorBps: number
  usdValueOf: (loanToken: Address, loanUnits: bigint) => bigint | null
  counters: TickCounters
  logger: Logger
}): SizedCandidate[] => {
  const {
    pairs,
    lensOut,
    inflight,
    seizeCapMarginBps,
    minSurplusUnits,
    headroomFloorBps,
    usdValueOf,
    counters,
    logger
  } = deps
  const sized: SizedCandidate[] = []
  for (const pair of pairs) {
    const label = lensKey(pair.id, pair.borrower)
    const out = lensOut.get(label)
    if (!out || !isLiquidatable(out)) continue
    counters.liquidatable += 1

    // Backpressure: a tx for this position is already pending — don't re-plan/simulate/submit it
    // every block while it confirms.
    if (inflight.has(label)) {
      counters.inflightSkipped += 1
      continue
    }

    const input = planInputFromLens(out)
    const { plans, skips } = planCandidates(input, {
      seizeCapMarginBps: deps.marginFor?.(label) ?? seizeCapMarginBps,
      headroomFloorBps,
      minSurplusUnits
    })

    // Per-CANDIDATE reasons: with several activated collaterals — or one matured-and-unhealthy slot
    // in both open modes — some candidates can skip while others size, so these are reported even when
    // the position was planned. `collateralIndex` is what makes them attributable; without it a
    // position emitting several reasons cannot be read. A threshold decision also carries the numbers
    // behind it, including the LIF and mode actually rejected: `maxLif` and chain time do NOT identify
    // them, because a matured-and-unhealthy slot is sized in BOTH modes and they are gated separately.
    for (const { reason, collateralIndex, headroom } of skips) {
      logger[LEVEL_BY_REASON[reason]]('plan.skipped', {
        id: label,
        marketId: pair.id,
        borrower: pair.borrower,
        collateralIndex,
        reason,
        ...(headroom
          ? {
              headroomBps: headroom.bps,
              headroomFloorBps,
              lif: headroom.lif,
              postMaturityMode: headroom.postMaturityMode,
              secondsSinceMaturity: out.blockTimestamp - out.market.maturity
            }
          : {})
      })
    }

    // `planSkipped` and `planned` stay PER POSITION so the `tick.end` identities still balance
    // against `liquidatable`: a position is skipped only when no slot at all could be sized.
    if (plans.length === 0) {
      counters.planSkipped += 1
      continue
    }
    counters.planned += 1
    for (const plan of plans) {
      const surplus = planSurplus(plan)
      const surplusUsd = usdValueOf(out.market.loanToken, surplus)
      if (surplusUsd === null) counters.unpriced += 1
      sized.push({ pair, label, out, plan, surplus, surplusUsd })
    }
  }
  return sized
}

/** The pair a candidate's seize is actually sold through, and the worst-case amount of it. */
type PreparedRoute = { pair: VenuePair; amountIn: bigint }

/**
 * What phase A.5 learned about one candidate's route. `unknown` is not an error state to recover from:
 * it is the fail-open signal that this candidate — and therefore its whole position — must be ordered
 * on gross surplus, exactly as before the probe curve existed. `no_route` is the opposite: a candidate
 * that provably sells nothing, and so costs zero rather than being unpriced.
 */
type RouteState =
  | { kind: 'no_route' }
  | {
      kind: 'route'
      route: PreparedRoute
      /**
       * The real output of the on-chain venue at EXACTLY this seize size, read this tick — `null` when
       * no pool fills it at all. Absent when no on-chain venue is enabled, its read failed, or the
       * tick's read budget was spent before this candidate.
       */
      exactOut?: bigint | null
      /**
       * The partial plan to run instead, when the whole seize fails a gate on real depth (more than
       * the pools absorb within `maxRouteImpactBps`, or no surplus left at that size) and a smaller
       * seize of the same slot passes every one — see {@link downsize}. `route.amountIn` and `exactOut`
       * then describe this plan, not the candidate's.
       */
      resized?: LiquidationPlan
      /** The read budget ran out before this candidate: phase B leaves it to the next tick. */
      deferred?: boolean
    }
  | { kind: 'unknown' }

/**
 * The probe-curve seam phase A.5 drives. Bundled because all three parts address ONE cache:
 * `resolveRoute` says which pair a candidate refers to, `warmRoute` fills it, `routeCost` reads it.
 */
type TickRouting = {
  /**
   * The POST-unwrap `(collateral, loan)` pair this candidate's seize will be sold through, or `null`
   * when there is no pair to probe — no collateral slot, an operator-excluded collateral, or a sell
   * path that already ends in the loan token. `null` is treated as unknown cost rather than as free:
   * only sizing's `swapFree` flag asserts that no route is needed.
   *
   * Async, which is the entire reason phase A.5 exists — see {@link sizeCandidates}. `label` is
   * correlation only: it is what the unwrap hops log their diagnostics under.
   */
  resolveRoute: (
    plan: LiquidationPlan,
    out: LensOut,
    label: string
  ) => Promise<PreparedRoute | null>
  /**
   * Fills the probe cache for one pair. A cold refresh is one indicative venue call per ladder rung per
   * venue on the isolated probe client, so it is driven only for pairs that have a sized candidate.
   * Contractually idempotent + staleness-gated, so a warm pair costs nothing.
   */
  warmRoute: (pair: VenuePair) => Promise<void>
  /** Best-first interpolated estimates from the cache; `[]` while the pair is cold. Pure/synchronous. */
  routeCost: (
    pair: VenuePair,
    amountIn: bigint,
    referenceAmountOut: bigint
  ) => readonly VenueCostEstimate[]
  /**
   * The enabled venues, so {@link curveIsTrusted} can tell a complete curve from one that ranked a
   * subset. Ordering is irrelevant here — the quoting layer owns the fall-through order.
   */
  venues: readonly Venue[]
  /**
   * Real output of an ON-CHAIN venue for exactly `amountIn` of the pair, `null` when no pool fills it.
   * Set only where such a venue is enabled (`uniswap-rhc` on 4663).
   *
   * Exists because the probe curve is the wrong tool for that venue: it is warmed asynchronously, so a
   * position's first liquidatable tick is always ranked on gross oracle surplus, and it interpolates
   * between ladder rungs a decade apart. An on-chain quote needs no rate budget, so phase A.5 can
   * simply read every candidate's real depth at its real size and rank on that in the same tick.
   */
  exactOut?: (pair: VenuePair, amountIn: bigint) => Promise<bigint | null | undefined>
  /**
   * Opens one tick's budgeted, cached view of the same readings — what production wires, so a tick
   * spends at most its read budget and a reading is reused across ticks for its TTL (see
   * {@link createExactReader}). Takes precedence over `exactOut`, which stays as the plain seam tests use.
   */
  exactTick?: () => TickExactReads
  /**
   * The quoting layer's route-quality bound (`MAX_ROUTE_IMPACT_BPS`). An exact reading further below
   * the oracle than this is a route the walk will refuse as `bad_route`, so it is costed as zero output
   * rather than ranked on a score it can never realise — otherwise a large, deep-discount seize could
   * take a position's fall-through attempts and starve the leg that would actually fill.
   */
  maxRouteImpactBps?: number
}

/**
 * What a seize must clear on an exact reading of real depth before it is worth a firm quote: the
 * route-quality bound the quoting walk enforces (`bad_route`), the break-even repay plus
 * `minSurplusBps` that {@link assessProfitability} enforces, and — on the exact output, not the
 * oracle — a realised net after gas of at least `minSurplusUnits`. The same bars a whole-leg plan
 * faces in phase B, so a resized plan is never one the rest of the pipeline would refuse.
 */
type DepthGates = {
  impactBps: number | undefined
  minSurplusBps: number
  minSurplusUnits: bigint
}

/** The swap output a plan needs to pass {@link assessProfitability}: break-even plus `minSurplusBps`. */
const requiredOut = (plan: LiquidationPlan, minSurplusBps: number): bigint => {
  const repay = plan.impliedRepaidUnits
  return repay + (repay * BigInt(minSurplusBps) + 9_999n) / 10_000n
}

/** What the liquidator keeps: the swap's output, less the repay and the transaction's gas. */
const netAfterGas = (plan: LiquidationPlan, out: bigint, gas: bigint): bigint =>
  out - plan.impliedRepaidUnits - gas

const passesGates = (
  plan: LiquidationPlan,
  out: bigint | null,
  gates: DepthGates,
  gas: bigint
): out is bigint => {
  if (out === null) return false
  const reference = expectedLoanOut(plan)
  if (gates.impactBps !== undefined && out * 10_000n < reference * BigInt(10_000 - gates.impactBps)) {
    return false
  }
  return (
    out >= requiredOut(plan, gates.minSurplusBps) &&
    netAfterGas(plan, out, gas) >= gates.minSurplusUnits
  )
}

/**
 * Loss against the oracle, in bps, from which a whole seize is worth searching smaller sizes for.
 * Below it the sale is priced by the pools' fee and the oracle's offset, not by depth, so a smaller
 * seize sells at the same rate and earns less: searching it is reads per leg per TTL for nothing,
 * which on an early-ramp basket is most of what the bot reads.
 */
const PARTIAL_MIN_LOSS_BPS = 100n

/** Whether a whole seize's reading says depth, not price, is what shapes it. */
const depthBound = (plan: LiquidationPlan, out: bigint | null): boolean => {
  if (out === null) return true
  const reference = expectedLoanOut(plan)
  return reference > 0n && (reference - out) * 10_000n >= reference * PARTIAL_MIN_LOSS_BPS
}

/** The smallest size searched, as a fraction of the whole seize. */
const PARTIAL_PROBE_DIVISOR = 16n
/** Golden-section steps over [whole/16, whole]: the bracket shrinks to ~5% of its width. */
const PARTIAL_SEARCH_STEPS = 6

/**
 * Partial liquidation: the seize of the same slot, at or under the plan's, with the highest net
 * after gas that still passes every {@link DepthGates} bar on real depth — or `null` when no size
 * tried passes. Not the largest passing size: net is output less repay less gas, and past the point
 * where a pool's marginal price falls under the repay rate a bigger seize earns less, so the search
 * maximises net itself. Net over size is single-peaked (gas and the dust floor cut the small end,
 * depth and the route bound the large end), which is what a golden-section search needs. Each step is
 * one bucketed, cached reading; a reading the budget refuses ends the search with what it has.
 */
const bestPartial = async (
  plan: LiquidationPlan,
  pair: VenuePair,
  read: TickExactReads['read'],
  gates: DepthGates,
  gas: bigint
): Promise<{ plan: LiquidationPlan; out: bigint; net: bigint } | null> => {
  const low0 = plan.seizedAssets / PARTIAL_PROBE_DIVISOR
  if (low0 === 0n) return null
  let best: { plan: LiquidationPlan; out: bigint; net: bigint } | null = null
  let budgetHit = false
  // Net after gas at `size`, or null when it fails a gate (or the budget refused the reading).
  const value = async (size: bigint): Promise<bigint | null> => {
    if (budgetHit) return null
    const candidate = resizePlan(plan, size)
    const out = await read(pair, size)
    if (out === undefined) {
      budgetHit = true
      return null
    }
    if (!passesGates(candidate, out, gates, gas)) return null
    const net = netAfterGas(candidate, out, gas)
    if (best === null || net > best.net) best = { plan: candidate, out, net }
    return net
  }
  const better = (a: bigint | null, b: bigint | null) => a !== null && (b === null || a >= b)
  let low = low0
  let high = plan.seizedAssets
  const at = (fraction: bigint) => low + ((high - low) * fraction) / 1000n
  let a = at(382n)
  let b = at(618n)
  // The small end first: when even it fails, depth is not the only thing in the way.
  const small = await value(low0)
  let fa = await value(a)
  let fb = await value(b)
  if (small === null && fa === null && fb === null) return null
  for (let step = 0; step < PARTIAL_SEARCH_STEPS && !budgetHit && high - low > 2n; step++) {
    if (fa === null && fb === null) {
      // Both probes fail: past the route bound (the large end), since the small end passed or a
      // probe would not have been needed. The passing sizes are below `a`.
      high = a
      a = at(382n)
      b = at(618n)
      fa = await value(a)
      fb = await value(b)
    } else if (better(fa, fb)) {
      high = b
      b = a
      fb = fa
      a = at(382n)
      fa = await value(a)
    } else {
      low = a
      a = b
      fa = fb
      b = at(618n)
      fb = await value(b)
    }
  }
  return best
}

/**
 * Phase A.5: resolve the route every sized candidate would sell through, then start warming those
 * pairs' probe curves so the ranking can price them.
 *
 * It is its own phase for two reasons. Phase A cannot await (see {@link sizeCandidates}), and `maintain`
 * cannot host this at all: it receives only a block number, so it would have to redo discovery and the
 * lens read to learn which pairs matter, it is awaited before every tick so probing there delays exactly
 * the time-critical work, and its failures surface as `queue.maintenance_failed`. The pair is not even
 * known before sizing — the unwrap chain decides which token is finally sold.
 *
 * **The warm is started, never awaited.** A cold sweep is one indicative call per rung per venue, which
 * at the venues' ~1 rps is seconds of wall clock — spent inside the maturity burst this ordering exists
 * to win, and before any quote runs. So it warms for the NEXT tick and this tick reads whatever the
 * cache already holds: a first tick falls open to gross ordering and the curve converges within a tick
 * or two. `VenueSelector.refresh` dedupes an in-flight sweep, so neither the next tick nor the quoting
 * layer's own refresh can double-probe a pair being warmed.
 *
 * **Pairs are deduplicated before anything is warmed**, keyed exactly as the probe cache keys them, so
 * several slots on one pair — or several positions in one market — trigger one sweep; and no pair
 * without a sized candidate is ever probed. A candidate that needs no route at all (a swap-free slot, a
 * bad-debt write-off) — or one phase B will suppress anyway — resolves nothing and warms nothing.
 *
 * Failure is non-fatal in both stages: an unresolved candidate is left `unknown` and a failed warm
 * simply leaves the curve cold, which fails the affected positions open to gross-surplus ordering.
 *
 * Side effects: emits `route.unresolved` per failure, `probe.warm_failed` asynchronously per failed
 * sweep, and `probe.warmed` when there was a pair to warm.
 */
const prepareRoutes = async (deps: {
  sized: readonly SizedCandidate[]
  routing: TickRouting
  /**
   * Whether phase B will skip this candidate outright, so a suppressed position costs no RPC and no
   * venue traffic.
   */
  suppressed: (candidate: SizedCandidate) => boolean
  /** This tick's exact on-chain readings, when an on-chain venue is enabled. */
  exact: TickExactReads | undefined
  /** The bars a seize must clear on real depth, whole or resized. */
  gates: DepthGates
  /** One liquidation's gas, in units of the given loan token, at this tick's gas price. */
  gasFor: (loanToken: Address) => bigint
  /** Whether the budget deferred this position last tick: its reads go first. */
  carried: (label: string) => boolean
  logger: Logger
}): Promise<Map<SizedCandidate, RouteState>> => {
  const { sized, routing, suppressed, logger } = deps
  const states = new Map<SizedCandidate, RouteState>()
  const pairs = new Map<string, VenuePair>()
  let resolvedCount = 0

  // Classify synchronously first, so the I/O below is the only thing that waits.
  const resolvable: SizedCandidate[] = []
  for (const candidate of sized) {
    // `unknown`, not `no_route`: claiming it needs none would price it at zero and let it outrank a
    // costed sibling. The fail-open ordering that triggers is moot — this position never executes.
    if (suppressed(candidate)) {
      states.set(candidate, { kind: 'unknown' })
      continue
    }
    // Two shapes need no route, and they must not be costed as `unknown`: that is a per-POSITION
    // fail-open signal (see {@link RouteState}), so reporting it here would drop a whole write-off
    // position back to gross ordering. A write-off also never reaches `quoteFor` at all — phase B
    // gates it on the same predicate — so resolving its unwraps would be an HTTP call spent on a
    // route nothing will ever sell through.
    if (candidate.plan.swapFree || isBadDebtRealization(candidate.plan)) {
      states.set(candidate, { kind: 'no_route' })
      continue
    }
    resolvable.push(candidate)
  }
  resolvedCount = resolvable.length

  // Concurrently: these are independent, and awaiting them in discovery order put every candidate
  // behind the slowest unrelated one — on the critical path of the maturity burst this phase exists
  // to speed up. Bounded by the probe cap upstream, and the underlying clients are rate-limited, so
  // the fan-out is throttled rather than unbounded. `states` is keyed by candidate identity and
  // `pairs` is a dedupe map, so neither depends on completion order.
  const resolutions = await Promise.all(
    resolvable.map(candidate =>
      tryCatch(routing.resolveRoute(candidate.plan, candidate.out, candidate.label))
    )
  )
  for (const [index, candidate] of resolvable.entries()) {
    const resolved = resolutions[index]
    if (resolved?.error) {
      logger.warn('route.unresolved', {
        id: candidate.label,
        marketId: candidate.pair.id,
        borrower: candidate.pair.borrower,
        collateralIndex: candidate.plan.collateralIndex,
        postMaturityMode: candidate.plan.postMaturityMode,
        detail: resolved.error.message
      })
    }
    const route = resolved?.data ?? null
    states.set(candidate, route ? { kind: 'route', route } : { kind: 'unknown' })
    if (route) pairs.set(venuePairKey(route.pair), route.pair)
  }

  // Real on-chain depth at each candidate's own size, awaited: it is an eth_call, not a rate-limited
  // API, and it is what lets THIS tick rank a basket's legs by what each would actually net. Read
  // concurrently (the venue caps calls in flight); a failed read leaves that candidate on the curve
  // path exactly as before, and so does one the tick's read budget no longer covers (`undefined`).
  const read = deps.exact?.read
  if (read) {
    // Positions the budget deferred last tick read first, so a budget smaller than the backlog moves
    // through it instead of re-reading the same leaders every tick (their readings may have expired).
    const withRoute = resolvable
      .filter(candidate => states.get(candidate)?.kind === 'route')
      .toSorted((a, b) => Number(deps.carried(b.label)) - Number(deps.carried(a.label)))
    const reads = await Promise.all(
      withRoute.map(candidate => {
        const state = states.get(candidate) as Extract<RouteState, { kind: 'route' }>
        return tryCatch(
          (async () => {
            const full = await read(state.route.pair, state.route.amountIn)
            const gas = deps.gasFor(candidate.out.market.loanToken)
            // Only a plain sale can be resized: a previewed (unwrapped) leg's route amount is not its
            // seize. Sizes are searched wherever depth shapes the sale, whole seize passing or not: a
            // whole seize that clears every bar can still earn less than a smaller one.
            if (
              full === undefined ||
              state.route.amountIn !== candidate.plan.seizedAssets ||
              !depthBound(candidate.plan, full)
            ) {
              return { full, partial: null }
            }
            const partial = await bestPartial(candidate.plan, state.route.pair, read, deps.gates, gas)
            const wholeNet =
              full !== null && passesGates(candidate.plan, full, deps.gates, gas)
                ? netAfterGas(candidate.plan, full, gas)
                : null
            return {
              full,
              partial: partial && (wholeNet === null || partial.net > wholeNet) ? partial : null
            }
          })()
        )
      })
    )
    for (const [index, candidate] of withRoute.entries()) {
      const state = states.get(candidate) as Extract<RouteState, { kind: 'route' }>
      const result = reads[index]
      const ids = {
        id: candidate.label,
        marketId: candidate.pair.id,
        borrower: candidate.pair.borrower,
        collateralIndex: candidate.plan.collateralIndex,
        postMaturityMode: candidate.plan.postMaturityMode
      }
      if (!result || result.error) {
        logger.warn('route.exact_failed', {
          ...ids,
          detail: result?.error?.message ?? 'no result'
        })
        continue
      }
      const { full, partial } = result.data
      if (full === undefined) {
        // The tick's read budget ran out before this candidate. Not quoted blind at full size: it
        // waits for the next tick, when the readings already taken are cached and cost nothing.
        states.set(candidate, { ...state, deferred: true })
        continue
      }
      if (partial) {
        states.set(candidate, {
          ...state,
          route: { ...state.route, amountIn: partial.plan.seizedAssets },
          exactOut: partial.out,
          resized: partial.plan
        })
        logger.info('plan.resized', {
          ...ids,
          seizedAssets: candidate.plan.seizedAssets,
          resizedAssets: partial.plan.seizedAssets,
          fullOut: full,
          resizedOut: partial.out,
          resizedRepay: partial.plan.impliedRepaidUnits
        })
        continue
      }
      states.set(candidate, { ...state, exactOut: full })
    }
  }

  for (const pair of pairs.values()) {
    // Invoked INSIDE the thunk so a synchronous throw from `warmRoute` becomes a caught rejection
    // rather than escaping this loop and aborting the tick.
    void tryCatch((async () => routing.warmRoute(pair))()).then(({ error }) => {
      if (error) {
        logger.warn('probe.warm_failed', {
          collateral: pair.collateral,
          loan: pair.loan,
          detail: error.message
        })
      }
    })
  }
  // `candidates` counts what actually reached route resolution, not `sized.length` — under a backlog
  // most of the batch is suppressed and resolves nothing, so the ratio would otherwise drift.
  if (pairs.size > 0) logger.info('probe.warmed', { pairs: pairs.size, candidates: resolvedCount })
  return states
}

/** A sized candidate priced against the probe curve — the input {@link scoreNetOfRouteCost} ranks. */
type CostedCandidate = SizedCandidate & {
  routeCostUsd: bigint | null
  /** The leading venue's cost against the oracle. Reported for forensics; the USD figure is scored. */
  routeCostBps: number | null
  /** The loan-token output the cost was taken from, `null` when uncosted. Forensics only. */
  routeOut: bigint | null
  /**
   * Whether `routeOut` rests on an exact on-chain reading of this size. Only then is it a floor on what
   * the firm quote will see, so only then may phase B skip a quote whose answer it already knows.
   */
  exactEstimate: boolean
  /** When that reading was taken (ms epoch): a skip may only rest on a fresh one. */
  exactAt: number | null
  /** Left to the next tick: the read budget ran out before its reading (see {@link RouteState}). */
  deferred: boolean
}

/**
 * Prices each candidate's route off the warm curve, in the SAME USD scale as its surplus so the two are
 * subtractable. A candidate that sells nothing costs zero by construction — a `swapFree` slot, or a
 * bad-debt write-off, which trades no assets at all.
 *
 * Everything else fails open to `null` (see {@link RouteState}) — a cold pair (`[]`), a curve
 * {@link curveIsTrusted} refuses, no oracle reference, or an unpriced loan token. Cost is floored at
 * zero: a venue quoting above the oracle is a stale oracle, never a bonus to score (see
 * {@link VenueCostEstimate.costBps}).
 *
 * That predicate is shared with the quoting layer ON PURPOSE, and it is the reason this reads an
 * absolute LEVEL at all: `estimatedOut` is the one term cache age decays, and a cutoff scored on a
 * level the quoting layer would not trust can preselect away the only executable liquidation. Reads
 * only the LEADING venue's estimate, because that is the venue quoting will try first. Pure:
 * {@link TickRouting.routeCost} is a cache lookup, cheap enough for the protocol's ceiling of 16
 * collateral slots in two modes.
 */
const costRoutes = (deps: {
  sized: readonly SizedCandidate[]
  states: Map<SizedCandidate, RouteState>
  routing: TickRouting
  usdValueOf: (loanToken: Address, loanUnits: bigint) => bigint | null
  /** When a given (pair, size) reading was taken, from the tick's exact reader. */
  readAt?: (pair: VenuePair, amountIn: bigint) => number | undefined
}): CostedCandidate[] =>
  deps.sized.map(original => {
    const uncosted = {
      ...original,
      routeCostUsd: null,
      routeCostBps: null,
      routeOut: null,
      exactEstimate: false,
      exactAt: null,
      deferred: false
    }
    const state = deps.states.get(original) ?? { kind: 'unknown' as const }
    if (state.kind === 'no_route') {
      return { ...uncosted, routeCostUsd: 0n, routeCostBps: 0 }
    }
    if (state.kind === 'unknown') return uncosted
    if (state.deferred) return { ...uncosted, deferred: true }

    // A resized leg is costed, ranked and run as its partial plan from here on.
    const resized = state.resized
    const resizedSurplus = resized ? planSurplus(resized) : 0n
    const candidate: SizedCandidate = resized
      ? {
          ...original,
          plan: resized,
          surplus: resizedSurplus,
          surplusUsd: deps.usdValueOf(original.out.market.loanToken, resizedSurplus)
        }
      : original
    const reference = expectedLoanOut(candidate.plan)
    const estimates = deps.routing.routeCost(state.route.pair, state.route.amountIn, reference)
    const trusted = curveIsTrusted(estimates, deps.routing.venues)
    const best = trusted ? estimates[0] : undefined
    const curveOut = best && best.costBps !== null ? best.estimatedOut : null

    // A real on-chain reading at this exact size is a floor on what the walk can realise: the on-chain
    // venue is always tried, and a trusted curve can only add a better venue on top. `null` from the
    // read means no pool fills ANY of it — costed as zero output, not as unknown, so a leg the chain
    // cannot sell ranks last instead of failing its whole position open to gross ordering.
    let out: bigint | null
    if (state.exactOut !== undefined) {
      let exact = state.exactOut ?? 0n
      const impact = deps.routing.maxRouteImpactBps
      if (impact !== undefined && exact * 10_000n < reference * BigInt(10_000 - impact)) exact = 0n
      out = curveOut !== null && curveOut > exact ? curveOut : exact
    } else {
      out = curveOut
    }
    if (out === null) return { ...uncosted, ...candidate }
    const shortfall = reference > out ? reference - out : 0n
    const fromCurve = best !== undefined && best.costBps !== null && out === curveOut
    return {
      ...candidate,
      routeCostUsd: deps.usdValueOf(candidate.out.market.loanToken, shortfall),
      routeCostBps: fromCurve
        ? (best.costBps as number)
        : reference > 0n
          ? Number((shortfall * 10_000n) / reference)
          : 0,
      routeOut: out,
      exactEstimate: state.exactOut !== undefined,
      exactAt:
        state.exactOut !== undefined
          ? (deps.readAt?.(state.route.pair, state.route.amountIn) ?? Date.now())
          : null,
      deferred: false
    }
  })

/**
 * Truncates each POSITION's alternatives to `limit` over the ordering it is given, preserving that
 * ordering for the survivors and reporting what it dropped.
 *
 * Applied twice per tick, at two different limits, and the order of operations is the point. The final
 * plan cap ({@link planCandidateCap}) must run over the NET ordering: capping on gross surplus — as
 * sizing did — can discard the candidate that wins once route cost is charged, and nothing downstream
 * can recover it. The earlier probe cap (twice the plan cap) has to run on gross, because it is what
 * bounds learning the cost at all; it is looser precisely so the net ordering still has room to reorder
 * into the final cap. Both are PER POSITION, sized off that position's own activated legs.
 */
const capPerPosition = <T extends { label: string; plan: LiquidationPlan; out: LensOut }>(
  ranked: readonly T[],
  limitFor: (activeLegs: number) => number
): { kept: T[]; dropped: T[] } => {
  const byLabel = new Map<string, T[]>()
  for (const candidate of ranked) {
    const group = byLabel.get(candidate.label)
    if (group) group.push(candidate)
    else byLabel.set(candidate.label, [candidate])
  }
  const keep = new Set<T>()
  for (const group of byLabel.values()) {
    // Every candidate of a position carries the same lens reading, so any one of them sizes it.
    const limit = limitFor(group[0]?.out.collaterals.length ?? 0)
    for (const candidate of capCandidates(group, entry => entry.plan.swapFree, limit)) {
      keep.add(candidate)
    }
  }
  return {
    kept: ranked.filter(candidate => keep.has(candidate)),
    dropped: ranked.filter(candidate => !keep.has(candidate))
  }
}

/**
 * One tick: enumerate the over-inclusive (id, borrower) candidate universe from discovery, read the
 * liquidation lens fresh for the whole batch (one deployless `eth_call`), and for each liquidatable
 * position build a plan, resolve its swap step, simulate the real `exec_606BaXt`, and — when the
 * simulation is `ok` and the position is not already in flight — broadcast it via `submit`.
 * Pending-queue upkeep (`queue.onBlock`) is NOT driven here: the runner runs it as an independent
 * per-block maintenance phase so it survives a discovery/lens failure in this tick. Deps are injected
 * so the tick is unit-testable without a chain, a discovery endpoint, or a signer.
 *
 * Discovery failure is tolerated: a transient error is logged (`discover.error`) and the tick proceeds
 * with zero new candidates. The lens reads every candidate fresh on-chain, so discovery is a coverage
 * source, never a correctness dependency.
 *
 * Between sizing and that expensive work sits phase A.5 ({@link prepareRoutes}), which resolves the
 * pairs the sized candidates actually sell through and starts (never awaits) warming their probe
 * curves, so the ordering can charge each candidate its route cost instead of ranking on the oracle
 * alone. A tick whose curve is not yet warm falls open to gross ordering rather than waiting for it.
 *
 * `tick.end` is emitted even when a position aborts the tick — with `complete: false`, so partial
 * counters can never be mistaken for a genuinely idle tick. See {@link TickCounters} for the
 * counter identities; it also carries `firmCalls` / `firmCallsUnknown` and `durationMs`, which are the
 * two figures a maturity's retry period is actually set by.
 */
export async function runTick(deps: {
  discover: () => Promise<BorrowerCandidate[]>
  /** Chain head the runner just polled — the tick-constant height backoff windows are measured in. */
  chainHead: bigint
  /** The Executor singleton — the `liquidate` msg.sender whose gate the lens checks. */
  caller: Address
  /** Headroom (bps) shaved off a cap-binding seize for one-block oracle-drift; passed to sizing. */
  seizeCapMarginBps: number
  /** Absolute surplus floor in loan units; the only gate that can reject dust. Passed to sizing. */
  minSurplusUnits: bigint
  /**
   * Surplus over break-even a quoted route must clear to be simulated, in bps of the plan's
   * contract-derived repay. `0` is pure break-even — both sides then come from the contract's own
   * formula with no tuned value, so the gate can only reject plans that would have reverted.
   */
  minSurplusBps: number
  /** Lower bound (bps) on swap execution cost; passed to sizing. `0` disables the headroom gate. */
  headroomFloorBps: number
  readLens: (pairs: LensInput[]) => Promise<Map<string, LensOut>>
  /**
   * Fetches ONE executable swap for a liquidatable position from its configured venue (Uniswap is
   * local; aggregators make a single API call). `no_config` → skip with `config.no_swap_path` (no
   * backoff); `failed` → skip, backing the position off unless the reason is the economic
   * `floor_unmet`.
   */
  quoteFor: (plan: LiquidationPlan, out: LensOut, label: string) => Promise<QuoteOutcome>
  simulate: (args: {
    market: Market
    borrower: Address
    plan: LiquidationPlan
    swapPlan: SwapPlan | null
  }) => Promise<SimulateResult>
  /**
   * Broadcasts a plan via the pending queue (builds the exec tx, derives fees, tracks the nonce).
   * Resolves whether a transaction actually went out: ONLY `sent: true` may clear the
   * position's backoff or count as `submitted`. A `sent: false` outcome carries why, and the three
   * cases are not interchangeable — see {@link SubmitOutcome} and the submit branch below. Throws when
   * a send claimed a nonce but produced no hash — the tick aborts by design, so the signer's cursor
   * rollback is not raced.
   */
  submit: (args: {
    market: Market
    borrower: Address
    plan: LiquidationPlan
    swapPlan: SwapPlan | null
    label: string
  }) => Promise<SubmitOutcome>
  /** Per-position exponential backoff suppressing repeated quote/simulate failures (rate-limit defense). */
  backoff: Backoff
  /**
   * Opt-in per-position cooldown, complementary to `backoff`: a fixed wall-clock window suppressing
   * re-attempting a position whose last attempt produced no submittable tx (bad-debt realizations
   * included). Disabled by default (`POSITION_LIQUIDATION_COOLDOWN_MS=0`) — `shouldSkip` always false.
   */
  cooldown: CooldownStore
  /**
   * Watches consecutive execution-reverted sends per position and reports a streak that has run too
   * long. Pure telemetry — it suppresses nothing (see {@link RevertStreakStore}).
   */
  revertStreaks: RevertStreakStore
  /** Labels (`${id}:${borrower}`) already in flight — skipped to avoid re-submitting each block. */
  inflightLabels: () => ReadonlySet<string>
  /**
   * USD value of a loan-token amount at `10 ** USD_PRICE_SCALE_DECIMALS`, or `null` when unpriced.
   * Synchronous by contract: it reads an out-of-band snapshot and must never perform I/O, because
   * awaiting a price before planning would add latency to exactly the maturity burst this ordering
   * exists to win. Ranking only — never a gate on whether to attempt a liquidation.
   */
  usdValueOf: (loanToken: Address, loanUnits: bigint) => bigint | null
  /**
   * The probe-curve seam phase A.5 drives, so candidates can be ordered net of what their route costs
   * rather than on the oracle alone. Every part of it fails open — see {@link prepareRoutes}.
   */
  routing: TickRouting
  /**
   * Candidates kept per position, from its activated-leg count. Defaults to {@link planCandidateCap};
   * injectable so the truncation mechanics stay testable below the protocol's 16-leg ceiling.
   */
  planCap?: (activeLegs: number) => number
  /**
   * Positions whose last attempt hit `RecoveryCloseFactorConditionsViolated`. Such a revert is a sizing
   * verdict, not a reason to wait: the position is re-planned on the next tick, on fresh state and at
   * a wider cap margin, with no backoff. Optional so tests and other wirings can leave it out.
   */
  rcfStrikes?: RcfStrikes
  /**
   * Upper bound on a post-maturity backoff while the position's LIF is still ramping, in blocks. A sim
   * revert there says little about the next block, and an exponential window (up to two minutes on
   * 4663) would step over the moment the rising incentive makes it fundable. Defaults to no bound.
   */
  rampBackoffMaxBlocks?: bigint
  /**
   * One liquidation's gas cost in units of `loanToken` at the current gas price. Every economic gate
   * is a net after it; absent, gas is priced at zero (tests, chains without an on-chain price).
   */
  gasCost?: (loanToken: Address) => Promise<bigint>
  /**
   * Positions the read budget deferred, carried from one tick to the next (owned by the caller): their
   * readings are taken first next tick, and the set is replaced with this tick's deferrals.
   */
  deferredCarry?: Set<string>
  logger: Logger
}): Promise<TickCounters> {
  const planCap = deps.planCap ?? planCandidateCap
  const rcfStrikes = deps.rcfStrikes
  // One budgeted view of the exact readings for this tick; the plain seam when only that is wired.
  const exact: TickExactReads | undefined = deps.routing.exactTick
    ? deps.routing.exactTick()
    : deps.routing.exactOut
      ? { read: deps.routing.exactOut, spent: () => 0 }
      : undefined
  const {
    discover,
    chainHead,
    caller,
    seizeCapMarginBps,
    minSurplusUnits,
    headroomFloorBps,
    minSurplusBps,
    readLens,
    quoteFor,
    simulate,
    submit,
    backoff,
    cooldown,
    revertStreaks,
    inflightLabels,
    usdValueOf,
    routing,
    logger
  } = deps
  const startedAt = performance.now()

  // 1. Discover the over-inclusive (id, borrower) universe → lens inputs (caller = the Executor
  // singleton). A transient discovery failure is non-fatal: log it and proceed with zero candidates
  // so the pending queue (confirmations / fee bumps) below is still driven this block.
  const { data: candidates, error: discoverError } = await tryCatch(discover())
  if (discoverError) logger.warn('discover.error', { error: discoverError.message })
  const pairs: LensInput[] = (candidates ?? []).map(candidate => ({
    id: candidate.marketId,
    borrower: candidate.borrower,
    caller
  }))

  // 2. Read the lens fresh for the whole batch in one deployless eth_call.
  const lensOut = await readLens(pairs)
  logger.info('lens.read', { pairs: pairs.length, returned: lensOut.size })

  const counters: TickCounters = {
    pairs: pairs.length,
    liquidatable: 0,
    inflightSkipped: 0,
    planSkipped: 0,
    planned: 0,
    candidates: 0,
    cooledDown: 0,
    backoffSkipped: 0,
    siblingSkipped: 0,
    preselectSkipped: 0,
    deferred: 0,
    noSwapPath: 0,
    quoteFailed: 0,
    quoteUnprofitable: 0,
    ok: 0,
    reverted: 0,
    submitted: 0,
    notSent: 0,
    sendRefused: 0,
    sendReverted: 0,
    sendRejected: 0,
    unpriced: 0
  }

  // 3. Phase A — sizing only, and synchronous by construction (see `sizeCandidates`). `inflight` is
  // captured once; discovery yields distinct (id, borrower) pairs, so no label repeats in one tick.
  const sized = sizeCandidates({
    pairs,
    lensOut,
    inflight: inflightLabels(),
    seizeCapMarginBps,
    marginFor: label => rcfStrikes?.marginBps(label, seizeCapMarginBps),
    minSurplusUnits,
    headroomFloorBps,
    usdValueOf,
    counters,
    logger
  })

  counters.candidates = sized.length

  const skipPreselected = (
    dropped: readonly { pair: LensInput; label: string; plan: LiquidationPlan }[],
    reason: 'probe_cap' | 'position_cap'
  ) => {
    counters.preselectSkipped += dropped.length
    for (const candidate of dropped) {
      logger.info('preselect.skipped', {
        id: candidate.label,
        marketId: candidate.pair.id,
        borrower: candidate.pair.borrower,
        collateralIndex: candidate.plan.collateralIndex,
        postMaturityMode: candidate.plan.postMaturityMode,
        reason
      })
    }
  }

  // The two suppression gates, defined once because phase A.5 and phase B must agree: A.5 skips the
  // route RPC for whatever B will skip outright, which is what keeps backoff's promise to bound API
  // and RPC usage under a backlog. Both stores are position-keyed and unwritten until the tick's
  // `finally` — but that only makes BACKOFF's verdict constant across the tick, because it is keyed
  // on the tick-constant `chainHead`. `CooldownStore.shouldSkip` is wall-clock, so a window expiring
  // between the two phases would leave a candidate quoted with its route never warmed; since
  // `scoreNetOfRouteCost` fails open per POSITION, that one candidate drops its whole alternative set
  // back to gross ordering. Snapshot it so the two phases cannot disagree.
  const cooled = new Set(sized.filter(entry => cooldown.shouldSkip(entry.label)).map(e => e.label))
  const isCooled = (label: string) => cooled.has(label)
  // A write-off sells nothing, so backoff — which suppresses quote/simulate churn — never applies.
  const isBackedOff = (label: string, plan: LiquidationPlan) =>
    !isBadDebtRealization(plan) && backoff.shouldSkip(label, chainHead)

  // 4. Bound the probe fan-out BEFORE resolving anything, on the gross ordering — this is the one cap
  // that must be applied blind, because it is what bounds learning the cost. It is looser than the
  // final cap so the net ordering below still has a superset to reorder within.
  const { kept: probeable, dropped: overProbeBound } = capPerPosition(
    sized,
    legs => 2 * planCap(legs)
  )
  skipPreselected(overProbeBound, 'probe_cap')

  // 5. Phase A.5 — the async step between sizing and the expensive work: resolve each candidate's
  // route and start warming the (deduplicated) probe curves for those pairs only. The warm is NOT
  // awaited; this tick reads whatever the cache already holds (see {@link prepareRoutes}). An on-chain
  // venue's exact reading at each candidate's size IS awaited — it costs an eth_call, not rate budget.
  // One liquidation's gas in each loan token at this tick's gas price, read once per tick: every gate
  // below is a net after it. A failed reading prices gas at zero and says so.
  const gasByToken = new Map<string, bigint>()
  if (deps.gasCost) {
    for (const loanToken of new Set(probeable.map(candidate => candidate.out.market.loanToken))) {
      const { data, error } = await tryCatch(deps.gasCost(loanToken))
      if (error) logger.warn('gas.cost_failed', { loanToken, detail: error.message })
      gasByToken.set(loanToken.toLowerCase(), data ?? 0n)
    }
  }
  const gasFor = (loanToken: Address) => gasByToken.get(loanToken.toLowerCase()) ?? 0n

  const states = await prepareRoutes({
    sized: probeable,
    routing,
    suppressed: candidate =>
      isCooled(candidate.label) || isBackedOff(candidate.label, candidate.plan),
    exact,
    gates: { impactBps: routing.maxRouteImpactBps, minSurplusBps, minSurplusUnits },
    gasFor,
    carried: label => deps.deferredCarry?.has(label) ?? false,
    logger
  })
  if (deps.deferredCarry) {
    deps.deferredCarry.clear()
    for (const [candidate, state] of states) {
      if (state.kind === 'route' && state.deferred) deps.deferredCarry.add(candidate.label)
    }
  }

  // 6. Rank net of route cost, THEN truncate. Both halves matter: charging the route makes a swap-free
  // slot beat a nominally larger swap slot the incentive cannot fund, and capping afterwards means the
  // net winner is no longer discarded before it was ever compared.
  const scored = rankByNetUsdSurplus(
    scoreNetOfRouteCost(
      costRoutes({ sized: probeable, states, routing, usdValueOf, readAt: exact?.readAt })
    )
  )
  const { kept, dropped } = capPerPosition(scored, planCap)
  // A position with ANY candidate the budget did not read waits whole: liquidating a read sibling now
  // could sell the wrong leg (crowd, run 17: TSLA sold while the unread NVDA leg would have netted 4x).
  const deferredPositions = new Set(scored.filter(candidate => candidate.deferred).map(c => c.label))
  skipPreselected(dropped, 'position_cap')

  // A position's best swap-free candidate is exempt from the fall-through bound below, however late it
  // ranks — `kept` is in rank order, so the first one is the best. See `preselectSkipped`.
  const reserved = new Map<string, (typeof kept)[number]>()
  for (const candidate of kept) {
    if (candidate.plan.swapFree && !reserved.has(candidate.label)) {
      reserved.set(candidate.label, candidate)
    }
  }
  const attempts = new Map<string, number>()

  // 7. Phase B — the expensive serial stages (one quote and one simulation each), worked in descending
  // expected-USD-profit order so the most valuable candidate gets the contested early seconds rather
  // than whichever borrower sorts first by address.
  //
  // A position's candidates are ALTERNATIVES, so failing one falls through to the next in rank order.
  // That is why the two suppression stores are written after the loop rather than inside it:
  // `backoff.record(label, chainHead)` sets `until = chainHead + baseBlocks` while `shouldSkip(label,
  // chainHead)` tests `chainHead < until`, so recording mid-loop would suppress this position's own
  // remaining candidates in the very same tick — silently reducing fall-through to a single attempt.
  // Deferring also keeps the ranking global: candidates stay interleaved across positions rather than
  // being grouped to make the bookkeeping work.
  const submittedLabels = new Set<string>()
  const pendingBackoff = new Set<string>()
  // Positions an execution-reverted send exempts from `pendingBackoff` — see the `executionRevert`
  // arm for why the exemption has to be a latch.
  const backoffExempt = new Set<string>()
  // Positions a send REJECTION arms unconditionally, overriding that exemption. Both sets are keyed
  // by position, so without this a sibling's execution revert would cancel the backoff a broken
  // nonce/funds/RPC send earned — see the `sendRejected` arm.
  const backoffForced = new Set<string>()
  // Positions at least one candidate of which ended in an outcome the next block is expected to fix on
  // its own — a floor the ramping LIF has not reached yet. Every set here is keyed by POSITION while
  // candidates are per `(slot, mode)`, so without this a sibling's `no_route` or sim revert suppresses
  // the very position the economic arms below refuse to suppress. `backoffForced` still wins: a broken
  // send is a fact about the position, not about one candidate's economics.
  const retryWorthy = new Set<string>()
  // Positions attempted this tick in post-maturity mode below their slot's maxLif: still on the ramp.
  const ramping = new Set<string>()
  const pendingCooldown = new Set<string>()
  let complete = false
  // Firm venue calls this tick, `null` while no quote reported any: an absent `firmCalls` is unknown,
  // not zero (see {@link QuoteOutcome.firmCalls}), so `firmCallsUnknown` is what says whether the sum
  // is complete. The pair of them, with `durationMs`, is what the next maturity's retry period is set
  // against — the budget is HTTP calls per candidate, not candidates worked.
  let firmCalls: number | null = null
  let firmCallsUnknown = 0
  const countFirmCalls = (quote: QuoteOutcome) => {
    if (typeof quote.firmCalls === 'number') firmCalls = (firmCalls ?? 0) + quote.firmCalls
    else firmCallsUnknown += 1
  }
  // The exact reading is the whole answer only when the on-chain venue is the only one enabled. A
  // fallback HTTP venue can still fill what the pools cannot, so with one enabled every candidate goes
  // to the firm-quote walk (on-chain venue first), and its failure backs off exactly as it did before
  // the on-chain venue existed.
  const exactIsWhole = exact !== undefined && routing.venues.every(isOnChainVenue)
  // An enabled venue that sells fixed amounts only: a close-out it is handed goes as its seize-exact.
  const fixedAmountFallback = routing.venues.some(venue => !canSellBalance(venue))
  try {
    let rank = 0
    for (const candidate of kept) {
      const { pair, label, out, surplus, surplusUsd } = candidate
      let liquidationPlan = candidate.plan
      rank += 1
      // One liquidation per position per tick: a higher-ranked sibling already went out, and these
      // alternatives would each be a second `liquidate` against the same debt.
      if (submittedLabels.has(label)) {
        counters.siblingSkipped += 1
        continue
      }
      // The read budget ran out before one of this position's readings: it waits a tick rather than be
      // quoted blind at full size. No attempt spent, no backoff, no cooldown.
      if (deferredPositions.has(label)) {
        counters.deferred += 1
        continue
      }
      // Bounded fall-through: this position's better alternatives already spent their attempts, and
      // beyond the bound the ordering says this one loses on cost rather than merely sorting late.
      // Applied to every position, costed or not — an uncosted one would otherwise walk all of its
      // candidates through firm quotes every tick — but never to the reserved swap-free candidate.
      const spent = attempts.get(label) ?? 0
      if (spent >= MAX_PRESELECTED_CANDIDATES_PER_POSITION && reserved.get(label) !== candidate) {
        counters.preselectSkipped += 1
        logger.info('preselect.skipped', {
          id: label,
          marketId: pair.id,
          borrower: pair.borrower,
          collateralIndex: liquidationPlan.collateralIndex,
          postMaturityMode: liquidationPlan.postMaturityMode,
          rank,
          attempts: spent,
          reason: 'fall_through_bound'
        })
        continue
      }
      // Emitted here, per candidate, rather than batched in phase A: the timestamp sequence of these
      // lines IS the record of what the bot worked and in what order, which is how the 31 Jul maturity
      // was reconstructed at all.
      logger.info('plan.built', {
        id: label,
        marketId: pair.id,
        borrower: pair.borrower,
        rank,
        collateralIndex: liquidationPlan.collateralIndex,
        seizedAssets: liquidationPlan.seizedAssets,
        repaidUnits: liquidationPlan.repaidUnits,
        postMaturityMode: liquidationPlan.postMaturityMode,
        surplus,
        surplusUsd: surplusUsd === null ? null : formatUnits(surplusUsd, USD_PRICE_SCALE_DECIMALS),
        // The two terms the ordering compared, so a rank can be re-derived from the log line alone.
        routeCostBps: candidate.routeCostBps,
        routeOut: candidate.routeOut,
        netUsd:
          candidate.netUsd === null ? null : formatUnits(candidate.netUsd, USD_PRICE_SCALE_DECIMALS)
      })

      // Opt-in cooldown (complementary to backoff): a position whose last attempt produced no
      // submittable tx is skipped until its wall-clock window elapses — bad-debt realizations included,
      // so a repeatedly-reverting one also backs off. No-op when disabled
      // (POSITION_LIQUIDATION_COOLDOWN_MS=0).
      if (isCooled(label)) {
        counters.cooledDown += 1
        logger.info('cooldown.skip', {
          id: label,
          marketId: pair.id,
          borrower: pair.borrower,
          collateralIndex: liquidationPlan.collateralIndex,
          postMaturityMode: liquidationPlan.postMaturityMode
        })
        continue
      }

      // The swap funds repay/seize liquidations. Pure bad-debt realization transfers no assets, so it
      // deliberately skips quoting and executes as a no-callback `liquidate`.
      const needsSwap = !isBadDebtRealization(liquidationPlan)
      if (isBackedOff(label, liquidationPlan)) {
        counters.backoffSkipped += 1
        continue
      }
      // Past every suppression gate, so this candidate is about to spend venue and/or simulation work:
      // the one place the fall-through bound is consumed.
      // The exact reading already answered this candidate: the pools pay less than its repay needs, or
      // nothing within the route bound. A firm quote would spend the same reads again to say so, every
      // tick, for a position that may stay that way for most of the LIF ramp. An economic skip like
      // `quoteUnprofitable` below: no backoff, re-read once the cached reading expires.
      // Only on a FRESH reading (SKIP_FRESH_MS): the 15 s cache is good enough to rank on, not to
      // decline on — a stale one goes to a firm quote instead.
      const gas = gasFor(out.market.loanToken)
      if (
        needsSwap &&
        exactIsWhole &&
        candidate.exactEstimate &&
        candidate.routeOut !== null &&
        candidate.exactAt !== null &&
        Date.now() - candidate.exactAt <= SKIP_FRESH_MS &&
        (candidate.routeOut < requiredOut(liquidationPlan, minSurplusBps) ||
          netAfterGas(liquidationPlan, candidate.routeOut, gas) < minSurplusUnits)
      ) {
        counters.quoteUnprofitable += 1
        retryWorthy.add(label)
        logger.info('quote.skipped_on_depth', {
          id: label,
          marketId: pair.id,
          borrower: pair.borrower,
          collateralIndex: liquidationPlan.collateralIndex,
          postMaturityMode: liquidationPlan.postMaturityMode,
          estimatedOut: candidate.routeOut,
          requiredOut: requiredOut(liquidationPlan, minSurplusBps)
        })
        continue
      }
      if (liquidationPlan.postMaturityMode) {
        const slot = out.collaterals.find(entry => entry.index === liquidationPlan.collateralIndex)
        if (slot && liquidationPlan.lif < slot.maxLif) ramping.add(label)
      }
      attempts.set(label, spent + 1)

      let swapPlan: SwapPlan | null = null
      if (needsSwap) {
        let quote = await quoteFor(liquidationPlan, out, label)
        countFirmCalls(quote)
        // A close-out sells the Executor's live balance, which only the on-chain venue can (the walk
        // hands it to no other). When that venue could not, the same pass goes to the fixed-amount
        // fallback venues as the seize-exact plan the bot sent before close-outs existed.
        if (
          quote.kind === 'failed' &&
          liquidationPlan.closeOut === true &&
          liquidationPlan.seizeExact !== undefined &&
          fixedAmountFallback
        ) {
          logger.info('quote.closeout_fallback', {
            id: label,
            marketId: pair.id,
            borrower: pair.borrower,
            collateralIndex: liquidationPlan.collateralIndex,
            reason: quote.reason,
            seizedAssets: liquidationPlan.seizeExact.seizedAssets
          })
          liquidationPlan = liquidationPlan.seizeExact
          quote = await quoteFor(liquidationPlan, out, label)
          countFirmCalls(quote)
        }
        if (quote.kind === 'no_config') {
          counters.noSwapPath += 1
          pendingCooldown.add(label)
          logger.info('config.no_swap_path', {
            id: label,
            marketId: pair.id,
            borrower: pair.borrower,
            collateralIndex: liquidationPlan.collateralIndex,
            postMaturityMode: liquidationPlan.postMaturityMode
          })
          continue
        }
        if (quote.kind === 'failed') {
          // An economic refusal is not a failure signal: every venue's guaranteed output missed the
          // break-even repay, which is the normal state of the early LIF ramp and clears on its own as
          // the incentive grows. Backing off here would sample the ramp exponentially and skip the
          // contested block where the position first becomes fundable — see `quoteUnprofitable`. The
          // quoting layer already logged `quote.floor_unmet` per venue with the numbers.
          if (quote.reason === 'floor_unmet') {
            counters.quoteUnprofitable += 1
            retryWorthy.add(label)
            continue
          }
          counters.quoteFailed += 1
          // With the on-chain venue alone, `no_route` and `bad_route` are facts about the pools' depth
          // at this size, which moves with every trade: retried next tick like an economic refusal,
          // never a 4-128 s backoff for the whole position. With a fallback HTTP venue the reason is
          // that venue's (the walk reports the last), and it backs off as it always did.
          if (exactIsWhole && (quote.reason === 'no_route' || quote.reason === 'bad_route')) {
            retryWorthy.add(label)
            continue
          }
          pendingBackoff.add(label)
          pendingCooldown.add(label)
          continue
        }

        // Economic gate, before spending a simulation: `liquidate` ends by pulling its own re-derived
        // repay from the Executor, which approves only its live balance — so a route short of that
        // repay reverts as an allowance error instead of reporting a shortfall.
        const economics = assessProfitability({
          plan: liquidationPlan,
          swapPlan: quote.plan,
          minSurplusBps
        })
        // What the liquidator keeps, on the firm quote: output less repay less this tick's gas.
        const realisedNet = netAfterGas(liquidationPlan, quote.plan.expectedAmountOut, gas)
        if (!economics.viable || realisedNet < minSurplusUnits) {
          // No backoff, no cooldown — see `quoteUnprofitable` on TickCounters. Quote volume is bounded
          // by the pre-quote headroom gate in sizing, not by suppressing a position that may be one
          // block of LIF ramp away from being fundable.
          counters.quoteUnprofitable += 1
          retryWorthy.add(label)
          // `requiredThreshold` and `minSurplusBps` are both here on purpose: with a nonzero buffer
          // the route can clear `requiredRepay` and still be rejected, and an operator cannot tell
          // which rule fired without seeing the bar that was applied.
          logger.info('quote.unprofitable', {
            id: label,
            marketId: pair.id,
            borrower: pair.borrower,
            collateralIndex: liquidationPlan.collateralIndex,
            postMaturityMode: liquidationPlan.postMaturityMode,
            requiredRepay: economics.requiredRepay,
            requiredThreshold: economics.requiredThreshold,
            achievableOut: economics.achievableOut,
            shortfallBps: economics.shortfallBps,
            minSurplusBps,
            gasCost: gas,
            netAfterGas: realisedNet,
            minSurplusUnits
          })
          continue
        }

        swapPlan = quote.plan
      }

      const result = await simulate({
        market: out.market,
        borrower: pair.borrower,
        plan: liquidationPlan,
        swapPlan
      })
      // `id` joins the position across stages; `collateralIndex` and `postMaturityMode` identify WHICH
      // candidate this was, since several entries per position share one `id` and without them two
      // attempts on one position are indistinguishable in the log join.
      const fields = {
        id: label,
        marketId: pair.id,
        borrower: pair.borrower,
        collateralIndex: liquidationPlan.collateralIndex,
        postMaturityMode: liquidationPlan.postMaturityMode
      }
      switch (result.status) {
        case 'ok':
          counters.ok += 1
          logger.info('simulate.ok', fields)
          break
        case 'revert':
          counters.reverted += 1
          if (isRcfRevert(result.revertData)) {
            // The repay this plan derives is over the RCF cap the chain computes now: the position moved
            // between the lens read and the simulation (another liquidation, a repay), or the cap
            // rounded against us. Either way the fix is a smaller plan on fresh state, which the next
            // tick sizes, at a wider margin; waiting would only hand the position to someone else. Once
            // the margin is already at its maximum, a wider plan is not on offer, so the ordinary
            // backoff applies — the loop never re-quotes every tick forever.
            const atMax = rcfStrikes ? rcfStrikes.strike(label, seizeCapMarginBps).atMax : true
            if (atMax) {
              pendingBackoff.add(label)
              pendingCooldown.add(label)
            } else retryWorthy.add(label)
            logger.warn('simulate.rcf_replan', {
              ...fields,
              repaidUnits: liquidationPlan.impliedRepaidUnits,
              marginBps: rcfStrikes?.marginBps(label, seizeCapMarginBps) ?? seizeCapMarginBps,
              backedOff: atMax
            })
            break
          }
          // Back off: a sim revert (stale quote, transient unliquidatability) shouldn't re-quote +
          // re-simulate this position every block.
          pendingBackoff.add(label)
          pendingCooldown.add(label)
          logger.warn('simulate.revert', {
            ...fields,
            reason: result.reason,
            // Both are needed when `reason` is the masked "unknown reason" an empty inner revert
            // produces through Executor._revert: `revertData` decodes the cause when there is any,
            // and `calldata` allows replaying the exact eth_call by hand when there is not.
            revertData: result.revertData ?? null,
            calldata: result.calldata ?? null
          })
          break
        default:
          assertNever(result.status)
      }

      // ok-only gate (Amendment §10): broadcast only a fully-simulated, swap-funded liquidation. Any
      // revert — not-liquidatable, swap slippage, repay shortfall — isn't a fundable plan, so skip it.
      if (result.status === 'ok') {
        const outcome = await submit({
          market: out.market,
          borrower: pair.borrower,
          plan: liquidationPlan,
          swapPlan,
          label
        })
        if (outcome.sent) {
          submittedLabels.add(label)
          backoff.clear(label)
          revertStreaks.reset(label)
          rcfStrikes?.clear(label)
          // A broadcast settles the position for this tick, so a lower-ranked sibling's earlier
          // failure must not still suppress it: this candidate succeeded where that one didn't.
          pendingBackoff.delete(label)
          pendingCooldown.delete(label)
          counters.submitted += 1
        } else {
          // Nothing was broadcast, so the position's failure history stands: `backoff.clear` stays gated
          // on a real broadcast, because clearing it here is what let a failing position reset to attempt
          // 1 and re-quote every other block.
          counters.notSent += 1
          if (outcome.reason === 'refused') {
            // Queue-wide — it would have refused any position. So it arms nothing, and it does not break
            // the revert streak either: nothing was sent, so the chain said nothing about this plan.
            counters.sendRefused += 1
          } else if (outcome.executionRevert) {
            counters.sendReverted += 1
            // The chain declined this plan at this block. Post-maturity that is an economic verdict on a
            // ramping incentive, not a fact about the next block, so it must not extend the window.
            // A LATCH, not a delete, because `pendingBackoff` is keyed by POSITION and the exemption has
            // to hold whatever order this position's siblings ran in: unlike a broadcast, an execution
            // revert does not enter `submittedLabels`, so the next-ranked candidate still runs and can
            // arm the entry AFTER this one — a delete would only survive when the reverted send happened
            // to be the position's last event of the tick. `pendingCooldown` is deliberately left armed:
            // it is a flat, default-off window an operator opts into to throttle a position class, so
            // lifting it is an operator's call rather than an inference from one sibling's outcome.
            backoffExempt.add(label)
            // Over the RCF cap at the send's own estimate: re-plan smaller next tick, as for the sim.
            if (outcome.selector === RCF_SELECTOR && (rcfStrikes?.strike(label, seizeCapMarginBps).atMax ?? true)) {
              pendingBackoff.add(label)
              backoffForced.add(label)
            }
            // No throttle on this path, so a persistent estimator-only revert (expired route deadline,
            // malformed calldata, a gate that keeps closing) would re-quote forever without progressing.
            // Reported, never suppressed — see RevertStreakStore.
            const streak = revertStreaks.record(label, outcome.selector)
            // Only the crossing, so one stuck position is one warn per streak rather than one per tick
            // (two, when both its siblings revert) for as long as it stays stuck.
            if (streak.escalate === 'crossed') {
              // No candidate discriminator: the streak is keyed by POSITION and spans whichever
              // siblings reverted, so attributing it to one `(slot, mode)` would misreport it.
              logger.warn('send.revert_streak', {
                id: label,
                marketId: pair.id,
                borrower: pair.borrower,
                reverts: streak.count,
                durationMs: streak.durationMs,
                selector: streak.selector ?? null,
                selectorConstant: streak.selectorConstant
              })
            }
          } else {
            counters.sendRejected += 1
            // The send machinery failed (nonce, funds, RPC): a fact about this position that says nothing
            // about the chain's view of the plan, so it arms backoff and ends the streak — forced over any
            // sibling's exemption, see `backoffForced`.
            pendingBackoff.add(label)
            backoffForced.add(label)
            revertStreaks.reset(label)
          }
        }
      }
    }
    complete = true
  } finally {
    // Suppression applied once per position, after every candidate has had its turn (see the phase B
    // preamble). In the `finally` so an aborting `submit` still records what the tick learned.
    for (const label of pendingCooldown) {
      if (!retryWorthy.has(label)) cooldown.mark(label)
    }
    for (const label of pendingBackoff) {
      if (backoffForced.has(label) || (!backoffExempt.has(label) && !retryWorthy.has(label))) {
        // Still on the LIF ramp: the window is bounded so the bot cannot sleep through the block where
        // the rising incentive makes this position fundable.
        if (ramping.has(label) && deps.rampBackoffMaxBlocks !== undefined) {
          backoff.record(label, chainHead, deps.rampBackoffMaxBlocks)
        } else backoff.record(label, chainHead)
      }
    }
    logger.info('tick.end', {
      ...counters,
      firmCalls,
      firmCallsUnknown,
      // eth_calls this tick's exact depth readings spent (cache hits cost none), against its budget.
      exactReads: exact?.spent() ?? 0,
      durationMs: Math.round(performance.now() - startedAt),
      complete
    })
  }
  return counters
}

/** `RecoveryCloseFactorConditionsViolated()` — Midnight's RCF cap refusing a normal-mode repay. */
export const RCF_SELECTOR = toFunctionSelector('RecoveryCloseFactorConditionsViolated()')

/** True when revert data (bubbled through the Executor) is Midnight's RCF error. */
export const isRcfRevert = (revertData: string | undefined | null): boolean =>
  typeof revertData === 'string' && revertData.slice(0, 10).toLowerCase() === RCF_SELECTOR

/**
 * RCF reverts per position, and the cap margin they earn it. A revert that re-plans on fresh state
 * at the same margin and rounds the same way would repeat, so each strike widens the margin shaved off
 * the repay cap (x4 per strike, up to {@link RCF_MAX_MARGIN_BPS}) until a broadcast clears it. Strikes
 * decay: one older than {@link RCF_STRIKE_DECAY_MS} no longer counts, so a position that was once
 * unlucky is not sized at a wide margin for the rest of the process.
 */
export type RcfStrikes = {
  /** Records a strike; atMax when the plan that reverted was already sized at the maximum margin. */
  strike: (label: string, base?: number) => { atMax: boolean }
  clear: (label: string) => void
  /** The margin to size this position at; base while it has no live strike. */
  marginBps: (label: string, base: number) => number
}

export const RCF_MAX_MARGIN_BPS = 2_000
export const RCF_STRIKE_DECAY_MS = 10 * 60_000

export const createRcfStrikes = (
  opts: { now?: () => number; decayMs?: number } = {}
): RcfStrikes => {
  const now = opts.now ?? (() => Date.now())
  const decayMs = opts.decayMs ?? RCF_STRIKE_DECAY_MS
  const strikes = new Map<string, { count: number; at: number }>()
  const live = (label: string) => {
    const entry = strikes.get(label)
    if (!entry) return 0
    if (now() - entry.at > decayMs) {
      strikes.delete(label)
      return 0
    }
    return entry.count
  }
  const margin = (count: number, base: number) =>
    count === 0 ? base : Math.min(RCF_MAX_MARGIN_BPS, Math.max(base, 1) * 4 ** count)
  return {
    strike: (label, base = 1) => {
      const before = live(label)
      strikes.set(label, { count: before + 1, at: now() })
      return { atMax: before > 0 && margin(before, base) >= RCF_MAX_MARGIN_BPS }
    },
    clear: label => {
      strikes.delete(label)
    },
    marginBps: (label, base) => margin(live(label), base)
  }
}

/** How old an exact reading may be for phase B to decline a candidate on it without a firm quote. */
export const SKIP_FRESH_MS = 2_500
