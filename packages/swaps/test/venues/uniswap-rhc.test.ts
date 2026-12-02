import type { Address, Hex } from 'viem'

import { decodeAbiParameters, getAddress, slice, toFunctionSelector } from 'viem'
import { describe, expect, it } from 'vitest'

import { encodeRhcSwap, RHC_UNISWAP, rhcRoutes } from '../../src/venues/uniswap-rhc'

const SPY = getAddress('0x117cc2133c37B721F49dE2A7a74833232B3B4C0C')
const USDG = getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168')
const EXECUTOR = getAddress('0x08E82578380112422528C7432B289C4E3D25B990')

const word = (data: Hex, index: number): bigint =>
  BigInt(slice(data, 32 * index, 32 * (index + 1)))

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

describe('encodeRhcSwap', () => {
  const base = { tokenIn: SPY, tokenOut: USDG, amountIn: 10n ** 18n, amountOutMinimum: 650_000_000n, recipient: EXECUTOR }

  it('sells v3 through SwapRouter02 exactInput with the floor and the Executor as recipient', () => {
    const route = rhcRoutes(SPY, USDG)[2]!
    const swap = encodeRhcSwap({ ...base, route })
    expect(swap.target).toBe(RHC_UNISWAP.swapRouter02)
    expect(swap.spender).toBe(RHC_UNISWAP.swapRouter02)
    expect(swap.preSteps).toBeUndefined()
    expect(slice(swap.callData, 0, 4)).toBe(toFunctionSelector('exactInput((bytes,address,uint256,uint256))'))
    const [params] = decodeAbiParameters(
      [{ type: 'tuple', components: [{ type: 'bytes' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }] }],
      slice(swap.callData, 4)
    ) as unknown as [[Hex, Address, bigint, bigint]]
    expect(params[1]).toBe(EXECUTOR)
    expect(params[2]).toBe(base.amountIn)
    expect(params[3]).toBe(base.amountOutMinimum)
  })

  it('sells v4 through the UniversalRouter with the RHC struct and a Permit2 pre-step', () => {
    const route = rhcRoutes(SPY, USDG).find(r => r.label === 'v4:3000/60')!
    const swap = encodeRhcSwap({ ...base, route })
    expect(swap.target).toBe(RHC_UNISWAP.universalRouter)
    expect(swap.spender).toBe(RHC_UNISWAP.permit2)
    expect(slice(swap.callData, 0, 4)).toBe(toFunctionSelector('execute(bytes,bytes[],uint256)'))

    const pre = swap.preSteps?.[0]
    expect(pre?.target).toBe(RHC_UNISWAP.permit2)
    expect(pre?.approvalSpender).toBeUndefined()
    expect(slice(pre!.callData, 0, 4)).toBe(toFunctionSelector('approve(address,address,uint160,uint48)'))
    const [token, spender, amount] = decodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint160' }, { type: 'uint48' }],
      slice(pre!.callData, 4)
    )
    expect([token, spender, amount]).toEqual([SPY, RHC_UNISWAP.universalRouter, base.amountIn])

    const [commands, inputs] = decodeAbiParameters(
      [{ type: 'bytes' }, { type: 'bytes[]' }, { type: 'uint256' }],
      slice(swap.callData, 4)
    )
    expect(commands).toBe('0x10')
    const [actions, params] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], inputs[0]!)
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
})
