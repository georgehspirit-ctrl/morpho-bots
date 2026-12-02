import type { Address, Hex } from 'viem'

import { decodeAbiParameters, getAddress, slice, toFunctionSelector } from 'viem'
import { describe, expect, it } from 'vitest'

import {
  encodeRhcSwap,
  RHC_BALANCE_SELL_SLIPPAGE_BPS,
  RHC_SLIPPAGE_BPS,
  RHC_UNISWAP,
  RHC_V3_AMOUNT_IN_OFFSET,
  rhcAmountOutMinimum,
  rhcRoutes
} from '../../src/venues/uniswap-rhc'

const SPY = getAddress('0x117cc2133c37B721F49dE2A7a74833232B3B4C0C')
const USDG = getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168')
const EXECUTOR = getAddress('0x08E82578380112422528C7432B289C4E3D25B990')
// Chain time far past the host clock, as on a warped fork: every bound must come from this.
const NOW = 4_000_000_000n

const word = (data: Hex, index: number): bigint =>
  BigInt(slice(data, 32 * index, 32 * (index + 1)))

// The UniversalRouter execute args, and the V4_SWAP input's actions + per-action params.
const decodeExecute = (callData: Hex) => {
  const [commands, inputs, deadline] = decodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes[]' }, { type: 'uint256' }],
    slice(callData, 4)
  )
  const [actions, params] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], inputs[0]!)
  return { commands, inputs, deadline, actions, params }
}

describe('rhcRoutes', () => {
  it('lists v3 direct, v3 through WETH and hookless v4 for a stock token', () => {
    const routes = rhcRoutes(SPY, USDG)
    expect(routes.map(r => r.label)).toEqual([
      'v3:100',
      'v3:500',
      'v3:3000',
      'v3:10000',
      'v3:100>weth:500',
      'v3:500>weth:500',
      'v3:3000>weth:500',
      'v3:10000>weth:500',
      'v4:100/1',
      'v4:500/10',
      'v4:3000/60',
      'v4:10000/200'
    ])
    for (const route of routes) {
      if (route.kind === 'v4') expect(route.poolKey.hooks).toBe('0x0000000000000000000000000000000000000000')
    }
  })

  it('orders the v4 currencies and sets zeroForOne from the sell side', () => {
    const v4 = rhcRoutes(SPY, USDG).find(r => r.kind === 'v4')
    if (v4?.kind !== 'v4') throw new Error('no v4 route')
    // 0x117c… < 0x5fc5…, so SPY is currency0 and selling it is zeroForOne.
    expect(v4.poolKey.currency0).toBe(SPY)
    expect(v4.poolKey.currency1).toBe(USDG)
    expect(v4.zeroForOne).toBe(true)
  })

  it('skips the WETH hop when WETH is one side', () => {
    expect(rhcRoutes(RHC_UNISWAP.weth, USDG).filter(r => r.label.includes('>weth'))).toEqual([])
  })
})

describe('rhcAmountOutMinimum', () => {
  const amountOut = 1_000_000n

  it('encodes the quote less 50 bps when that still clears break-even', () => {
    expect(RHC_SLIPPAGE_BPS).toBe(50n)
    expect(rhcAmountOutMinimum({ amountOut, floor: 900_000n })).toBe(995_000n)
  })

  it('never encodes under break-even: the floor wins when the slipped quote would undercut it', () => {
    expect(rhcAmountOutMinimum({ amountOut, floor: 998_000n })).toBe(998_000n)
    expect(rhcAmountOutMinimum({ amountOut, floor: amountOut })).toBe(amountOut)
  })

  it('allows 150 bps on a balance sell, still floored at break-even', () => {
    expect(RHC_BALANCE_SELL_SLIPPAGE_BPS).toBe(150n)
    expect(rhcAmountOutMinimum({ amountOut, floor: 900_000n, sellBalance: true })).toBe(985_000n)
    expect(rhcAmountOutMinimum({ amountOut, floor: 990_000n, sellBalance: true })).toBe(990_000n)
  })

  it('returns the real output as the bound when the pools cannot pay break-even (floor_unmet)', () => {
    expect(rhcAmountOutMinimum({ amountOut, floor: amountOut + 1n })).toBe(amountOut)
    expect(rhcAmountOutMinimum({ amountOut, floor: 2n * amountOut, sellBalance: true })).toBe(amountOut)
  })
})

describe('encodeRhcSwap', () => {
  const base = {
    tokenIn: SPY,
    tokenOut: USDG,
    amountIn: 10n ** 18n,
    amountOutMinimum: 650_000_000n,
    recipient: EXECUTOR,
    nowSeconds: NOW
  }
  const exactInputParams = (callData: Hex) =>
    (
      decodeAbiParameters(
        [{ type: 'tuple', components: [{ type: 'bytes' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }] }],
        slice(callData, 4)
      ) as unknown as [[Hex, Address, bigint, bigint]]
    )[0]

  it('sells v3 through SwapRouter02 exactInput with the floor and the Executor as recipient', () => {
    const route = rhcRoutes(SPY, USDG)[2]!
    const swap = encodeRhcSwap({ ...base, route })
    expect(swap.target).toBe(RHC_UNISWAP.swapRouter02)
    expect(swap.spender).toBe(RHC_UNISWAP.swapRouter02)
    expect(swap.preSteps).toBeUndefined()
    expect(swap.amountIn).toEqual({ source: 'fixed', value: base.amountIn })
    expect(slice(swap.callData, 0, 4)).toBe(toFunctionSelector('exactInput((bytes,address,uint256,uint256))'))
    const params = exactInputParams(swap.callData)
    expect(params[1]).toBe(EXECUTOR)
    expect(params[2]).toBe(base.amountIn)
    expect(params[3]).toBe(base.amountOutMinimum)
  })

  it('splices a v3 balance sell over exactInput amountIn: the offset is that word, selector included', () => {
    // A sentinel no other word of this calldata can hold, so finding it at the offset proves the
    // offset points at `amountIn` and not at a neighbour (the tuple head, recipient or min-out).
    const sentinel = 0x0123456789abcdefn
    const route = rhcRoutes(SPY, USDG)[4]! // two-hop: a longer path must not move the head word
    const swap = encodeRhcSwap({ ...base, route, amountIn: sentinel, sellBalance: true })
    expect(swap.spender).toBe(RHC_UNISWAP.swapRouter02)
    expect(swap.preSteps).toBeUndefined()
    expect(RHC_V3_AMOUNT_IN_OFFSET).toBe(100n)
    expect(swap.amountIn).toEqual({ source: 'balance', offset: RHC_V3_AMOUNT_IN_OFFSET })
    const at = Number(RHC_V3_AMOUNT_IN_OFFSET)
    expect(BigInt(slice(swap.callData, at, at + 32))).toBe(sentinel)
    expect(exactInputParams(swap.callData)[2]).toBe(sentinel)
    // The neighbours really are the recipient and the floor.
    expect(BigInt(slice(swap.callData, at - 32, at))).toBe(BigInt(EXECUTOR))
    expect(BigInt(slice(swap.callData, at + 32, at + 64))).toBe(base.amountOutMinimum)
  })

  it('sells v4 through the UniversalRouter with the RHC struct and a Permit2 pre-step', () => {
    const route = rhcRoutes(SPY, USDG).find(r => r.label === 'v4:3000/60')!
    const swap = encodeRhcSwap({ ...base, route })
    expect(swap.target).toBe(RHC_UNISWAP.universalRouter)
    expect(swap.spender).toBe(RHC_UNISWAP.permit2)
    expect(swap.amountIn).toEqual({ source: 'fixed', value: base.amountIn })
    expect(slice(swap.callData, 0, 4)).toBe(toFunctionSelector('execute(bytes,bytes[],uint256)'))

    const pre = swap.preSteps?.[0]
    expect(pre?.target).toBe(RHC_UNISWAP.permit2)
    expect(pre?.approvalSpender).toBeUndefined()
    expect(slice(pre!.callData, 0, 4)).toBe(toFunctionSelector('approve(address,address,uint160,uint48)'))
    const [token, spender, amount, expiration] = decodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint160' }, { type: 'uint48' }],
      slice(pre!.callData, 4)
    )
    expect([token, spender, amount]).toEqual([SPY, RHC_UNISWAP.universalRouter, base.amountIn])
    // Five minutes of CHAIN time, never MAX_UINT48 and never the host clock.
    expect(expiration).toBe(Number(NOW + 300n))

    const { commands, deadline, actions, params } = decodeExecute(swap.callData)
    expect(commands).toBe('0x10')
    expect(deadline).toBe(NOW + 60n)
    expect(actions).toBe('0x060c0f')
    // The swap params are one dynamic tuple: a 0x20 offset, then poolKey (5 words), zeroForOne,
    // amountIn, amountOutMinimum, sqrtPriceLimitX96 — so hookData's offset is 10 words = 0x140.
    const single = params[0]!
    expect(word(single, 0)).toBe(0x20n)
    expect(word(single, 6)).toBe(1n) // zeroForOne
    expect(word(single, 7)).toBe(base.amountIn)
    expect(word(single, 8)).toBe(base.amountOutMinimum)
    expect(word(single, 9)).toBe(0n) // sqrtPriceLimitX96
    expect(word(single, 10)).toBe(0x140n)
    const [settleToken, settleMax] = decodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], params[1]!)
    const [takeToken, takeMin] = decodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], params[2]!)
    expect([settleToken, settleMax]).toEqual([SPY, base.amountIn])
    expect([takeToken, takeMin]).toEqual([USDG, base.amountOutMinimum])
  })

  it('sells a v4 balance by transfer to the router, SETTLE from its balance, OPEN_DELTA swap, TAKE_ALL', () => {
    const route = rhcRoutes(SPY, USDG).find(r => r.label === 'v4:3000/60')!
    const swap = encodeRhcSwap({ ...base, route, sellBalance: true })
    expect(swap.target).toBe(RHC_UNISWAP.universalRouter)
    // No approval of any kind: no spender (so no approve pair) and no Permit2 step.
    expect(swap.spender).toBeUndefined()
    expect(swap.preSteps).toHaveLength(1)
    expect(swap.preSteps!.some(step => step.target === RHC_UNISWAP.permit2)).toBe(false)
    // The execute calldata names no amount, so the swap step itself is not spliced.
    expect(swap.amountIn).toEqual({ source: 'fixed', value: base.amountIn })

    // tokenIn.transfer(universalRouter, <live balance>), the balance spliced over the amount word.
    const transfer = swap.preSteps![0]!
    expect(transfer.target).toBe(SPY)
    expect(transfer.tokenIn).toBe(SPY)
    expect(transfer.approvalSpender).toBeUndefined()
    expect(transfer.value).toBe(0n)
    expect(slice(transfer.callData, 0, 4)).toBe(toFunctionSelector('transfer(address,uint256)'))
    expect(transfer.amountIn).toEqual({ source: 'balance', offset: 36n })
    expect(BigInt(slice(transfer.callData, 4, 36))).toBe(BigInt(RHC_UNISWAP.universalRouter))
    // The amount word is the last of the 68 bytes, encoded as a zero placeholder.
    expect((transfer.callData.length - 2) / 2).toBe(68)
    expect(BigInt(slice(transfer.callData, 36, 68))).toBe(0n)

    const { commands, deadline, actions, params } = decodeExecute(swap.callData)
    expect(commands).toBe('0x10')
    expect(deadline).toBe(NOW + 60n)
    // SETTLE (0x0b), SWAP_EXACT_IN_SINGLE (0x06), TAKE_ALL (0x0f).
    expect(actions).toBe('0x0b060f')
    expect(params).toHaveLength(3)

    // SETTLE(currency, CONTRACT_BALANCE = 1 << 255, payerIsUser = false): the router pays from its own
    // balance, which the transfer just filled.
    const [settleToken, settleAmount, payerIsUser] = decodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'bool' }],
      params[0]!
    )
    expect(settleToken).toBe(SPY)
    expect(settleAmount).toBe(1n << 255n)
    expect(payerIsUser).toBe(false)

    // The swap spends the full settled credit: amountIn = OPEN_DELTA (0); the floor is still encoded.
    const single = params[1]!
    expect(word(single, 6)).toBe(1n) // zeroForOne
    expect(word(single, 7)).toBe(0n)
    expect(word(single, 8)).toBe(base.amountOutMinimum)
    expect(word(single, 9)).toBe(0n) // sqrtPriceLimitX96

    const [takeToken, takeMin] = decodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], params[2]!)
    expect([takeToken, takeMin]).toEqual([USDG, base.amountOutMinimum])
  })
})
