import type { VenuePair } from '@repo/swaps'
import type { Address } from 'viem'

import { getAddress } from 'viem'

/**
 * The on-chain venue surface the reader needs: one uncached best-route reading, and what it costs in
 * eth_calls (its live-route count) so the reader can budget before spending.
 */
export type ExactQuoteSource = {
  bestRoute: (
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint
  ) => Promise<{ amountOut: bigint } | null>
  routeCount: (tokenIn: Address, tokenOut: Address) => Promise<number>
}

/** How long one (leg, size bucket) reading is reused, in ms. */
export const EXACT_QUOTE_TTL_MS = 15_000
/**
 * Significant bits a size keeps in its bucket: sizes within ~1/128 of each other share a reading.
 * A leg's seize drifts tick to tick (a ramping LIF re-sizes it every block), which would miss an exact-
 * size cache every time.
 */
export const EXACT_QUOTE_BUCKET_BITS = 7
/** eth_calls one tick may spend on exact readings, across every position. `0` means unbounded. */
export const EXACT_READS_PER_TICK = 48

/** One tick's view of the readings. */
export type TickExactReads = {
  /**
   * Real output for `amountIn` of the pair: `null` when no pool fills it, `undefined` when the tick's
   * budget no longer covers an uncached read (the candidate then stays on the curve path).
   */
  read: (pair: VenuePair, amountIn: bigint) => Promise<bigint | null | undefined>
  /** eth_calls spent so far this tick. */
  spent: () => number
  /** When the reading that serves (pair, amountIn) was taken (ms epoch), if one is cached. */
  readAt?: (pair: VenuePair, amountIn: bigint) => number | undefined
}

export type ExactReader = { beginTick: () => TickExactReads }

/**
 * Rounds `amount` UP to its bucket: all but its top `bits` significant bits cleared, carrying up. A
 * reading is taken at the bucket's top, so scaling it down to the actual size can only under-state
 * the output (average price falls with size) — the conservative side for ranking and for gating.
 */
export const bucketUp = (amount: bigint, bits: number): bigint => {
  if (bits <= 0 || amount <= 0n) return amount
  const length = amount.toString(2).length
  if (length <= bits) return amount
  const shift = BigInt(length - bits)
  const mask = (1n << shift) - 1n
  return ((amount + mask) >> shift) << shift
}

const SKIPPED = Symbol('skipped')

/**
 * Exact on-chain readings with the three controls the paid RPC needs: a per-(leg, size bucket) cache
 * that outlives a tick, a per-tick budget in eth_calls, and — in the venue itself — a cap on calls in
 * flight. A healthy position is never sized, so it never reaches this and costs nothing.
 */
export const createExactReader = (
  source: ExactQuoteSource,
  options: { ttlMs?: number; bucketBits?: number; budgetPerTick?: number; now?: () => number } = {}
): ExactReader => {
  const ttlMs = options.ttlMs ?? EXACT_QUOTE_TTL_MS
  const bits = options.bucketBits ?? EXACT_QUOTE_BUCKET_BITS
  const budget = options.budgetPerTick ?? EXACT_READS_PER_TICK
  const now = options.now ?? (() => Date.now())
  // An entry lives for the TTL and at least two ticks: on a slow RPC a tick can outlast the TTL, and a
  // backlog the budget spreads over several ticks must not lose what the previous tick read.
  const cache = new Map<
    string,
    { at: number; tick: number; value: Promise<bigint | null | typeof SKIPPED> }
  >()
  let tick = 0
  const alive = (entry: { at: number; tick: number }, at: number) =>
    at - entry.at < ttlMs || tick - entry.tick < 2

  return {
    beginTick: () => {
      tick += 1
      let spent = 0
      const started = now()
      for (const [key, entry] of cache) if (!alive(entry, started)) cache.delete(key)
      return {
        spent: () => spent,
        readAt: (pair, amountIn) =>
          cache.get(
            `${getAddress(pair.collateral)}:${getAddress(pair.loan)}:${bucketUp(amountIn, bits)}`
          )?.at,
        read: async (pair, amountIn) => {
          if (amountIn <= 0n) return null
          const upper = bucketUp(amountIn, bits)
          const key = `${getAddress(pair.collateral)}:${getAddress(pair.loan)}:${upper}`
          const fresh = () => {
            // Set synchronously, so concurrent reads of one bucket share a single spend.
            const value = (async () => {
              const cost = await source.routeCount(pair.collateral, pair.loan)
              if (budget > 0 && spent + cost > budget) return SKIPPED
              spent += cost
              return (await source.bestRoute(pair.collateral, pair.loan, upper))?.amountOut ?? null
            })()
            const created = { at: now(), tick, value }
            cache.set(key, created)
            // A failed or unbudgeted read is not an answer to serve the next caller.
            value.then(
              result => {
                if (result === SKIPPED && cache.get(key) === created) cache.delete(key)
              },
              () => {
                if (cache.get(key) === created) cache.delete(key)
              }
            )
            return created
          }
          const cached = cache.get(key)
          const entry = cached && alive(cached, now()) ? cached : fresh()
          const atUpper = await entry.value
          if (atUpper === SKIPPED) return undefined
          if (atUpper === null) return null
          return upper === amountIn ? atUpper : (atUpper * amountIn) / upper
        }
      }
    }
  }
}
