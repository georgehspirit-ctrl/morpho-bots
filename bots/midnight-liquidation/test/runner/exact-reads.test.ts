import type { Address } from 'viem'

import { describe, expect, it } from 'vitest'

import { bucketUp, createExactReader } from '../../src/runner/exact-reads'

const A = '0x00000000000000000000000000000000000000a1' as Address
const B = '0x00000000000000000000000000000000000000b2' as Address
const PAIR = { collateral: A, loan: B }

// A source that pays 99% of the input and costs `routes` eth_calls a reading.
const source = (routes = 3) => {
  const reads: bigint[] = []
  return {
    reads,
    bestRoute: async (_in: Address, _out: Address, amountIn: bigint) => {
      reads.push(amountIn)
      return { amountOut: (amountIn * 99n) / 100n }
    },
    routeCount: async () => routes
  }
}

describe('bucketUp', () => {
  it('keeps small values and rounds larger ones up to their top bits', () => {
    expect(bucketUp(100n, 7)).toBe(100n)
    expect(bucketUp(1001n, 7)).toBe(1008n)
    expect(bucketUp(1008n, 7)).toBe(1008n)
    expect(bucketUp(1001n, 0)).toBe(1001n)
    for (const x of [12_345n, 10n ** 18n + 7n, 987_654_321_123n]) {
      const up = bucketUp(x, 7)
      expect(up).toBeGreaterThanOrEqual(x)
      expect((up - x) * 64n).toBeLessThanOrEqual(x)
    }
  })
})

describe('createExactReader', () => {
  it('reads a bucket once per TTL across ticks and scales it down to each size', async () => {
    let now = 0
    const src = source()
    const reader = createExactReader(src, { ttlMs: 15_000, now: () => now })
    const first = reader.beginTick()
    const out = await first.read(PAIR, 1001n)
    expect(src.reads).toEqual([1008n])
    // Conservative: scaled from the bucket top, never above the exact answer.
    expect(out).toBe((((1008n * 99n) / 100n) * 1001n) / 1008n)
    expect(out as bigint).toBeLessThanOrEqual((1001n * 99n) / 100n)
    expect(first.spent()).toBe(3)

    now = 10_000
    const second = reader.beginTick()
    await second.read(PAIR, 1002n)
    expect(src.reads).toHaveLength(1)
    expect(second.spent()).toBe(0)

    now = 15_000
    const third = reader.beginTick()
    await third.read(PAIR, 1002n)
    expect(src.reads).toHaveLength(2)
    expect(third.spent()).toBe(3)
  })

  it('stops reading once the tick budget is spent, and serves the skip to nobody later', async () => {
    const src = source(3)
    const reader = createExactReader(src, { budgetPerTick: 4 })
    const tick = reader.beginTick()
    expect(await tick.read(PAIR, 10_000n)).not.toBeUndefined()
    expect(await tick.read(PAIR, 20_000n)).toBeUndefined()
    expect(tick.spent()).toBe(3)
    const next = reader.beginTick()
    expect(await next.read(PAIR, 20_000n)).not.toBeUndefined()
  })

  it('shares one read between concurrent callers of a bucket', async () => {
    const src = source()
    const tick = createExactReader(src).beginTick()
    await Promise.all([tick.read(PAIR, 5000n), tick.read(PAIR, 5001n), tick.read(PAIR, 5002n)])
    expect(src.reads).toHaveLength(1)
    expect(tick.spent()).toBe(3)
  })
})
