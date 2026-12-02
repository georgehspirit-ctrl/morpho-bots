import type { Address, Client, Hex } from 'viem'

import { tryCatch } from '@repo/utils'
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAddress,
  keccak256
} from 'viem'
import { call, getBlock, multicall } from 'viem/actions'

import type { QuoteParameters, Swap, SwapStep } from '../types'

import { BPS } from '../constants'
import { QuoteError } from '../types'

/**
 * Uniswap on Robinhood Chain (4663), quoted and executed ON CHAIN.
 *
 * Every other venue in this package is an HTTP API. None of them can be relied on for Stock Tokens on
 * this chain: LiFi, 0x and 1inch do not route them, and Rialto is an RFQ maker whose quote is signed
 * off-chain against inventory nobody else can see. This venue reads the pools themselves, through
 * Uniswap's own quoter contracts, at the exact size being sold, so its output IS the real depth at the
 * block it was read — and the fork suite can hold it to that, because a fork has the same pools.
 *
 * Routes, all hookless (a hook can tax a swap, which silently breaks any floor):
 *  - v3 direct, every standard fee tier;
 *  - v3 two-hop through WETH, every first-hop tier into the WETH/loan fee-500 pool;
 *  - v4 direct, the standard (fee, tickSpacing) keys.
 * The best output wins. Execution: v3 through SwapRouter02 `exactInput` (one ERC-20 approval); v4
 * through the UniversalRouter, which pulls through Permit2 (ERC-20 approval to Permit2, then
 * `Permit2.approve` to the router), using this chain's NON-STANDARD `ExactInputSingleParams` that
 * carries a `uint160 sqrtPriceLimitX96` before `hookData`. A balance sell (`sellBalance`) instead
 * splices the live balance into v3's `amountIn`, or for v4 transfers it to the router and settles from
 * the router's own balance, with no approval at all.
 *
 * Addresses were measured on 4663 (factory(), poolManager() and code read back); they are pinned here
 * because nothing else on this chain names them.
 */
export const RHC_UNISWAP = {
  chainId: 4663,
  quoterV2: getAddress('0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7'),
  swapRouter02: getAddress('0x60DA87276fF04cF3B26817c885E0746eDca585d6'),
  v4Quoter: getAddress('0x51f88773169B5598a047fe514f13835E610b69D1'),
  universalRouter: getAddress('0x8876789976dEcBfCbBbe364623C63652db8C0904'),
  permit2: getAddress('0x000000000022D473030F116dDEE9F6B43aC78BA3'),
  weth: getAddress('0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'),
  multicall3: getAddress('0xcA11bde05977b3631167028862bE2a173976CA11'),
  v3Factory: getAddress('0x1f7d7550B1b028f7571E69A784071F0205FD2EfA'),
  // StateView reads a v4 pool's liquidity by id; its poolManager() is the PoolManager the router uses.
  v4StateView: getAddress('0xF3334192D15450CdD385c8B70e03f9A6bD9E673b')
} as const

const V3_FEES = [100, 500, 3000, 10_000] as const
/** The WETH -> loan hop of a two-hop route. WETH/USDG's deep pool on 4663 is the 0.05% tier. */
const V3_WETH_HOP_FEE = 500
const V4_KEYS = [
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10_000, tickSpacing: 200 }
] as const

/**
 * Gas ceiling of ONE quote's eth_call. An ordinary swap through a few initialized ticks quotes in well
 * under 300k; this leaves room for a deep, many-tick fill while bounding the swap that has run out of
 * liquidity and walks empty tick words to the end of the range (thousands of cold reads).
 */
const QUOTE_GAS = 2_000_000n
/** How long a pair's live-route set is reused, in ms. Pools are created rarely; liquidity re-read on expiry. */
const ROUTES_TTL_MS = 10 * 60_000
/**
 * How long a quote is reused, in ms. The tick costs a candidate and, moments later, firm-quotes the
 * same (pair, size); reusing the reading saves the second batch. Shorter than the bot's block poll, so
 * a reading never outlives the tick that took it — and `simulate()` re-checks the encoded floor anyway.
 */
const QUOTE_TTL_MS = 1_500
/**
 * Quote eth_calls in flight at once, across every caller of one venue. A 4-leg basket ranks up to 16
 * candidates a tick and each reads every live route; unbounded, that is one burst of ~50 calls at the
 * paid RPC. Capped, the same reads queue instead.
 */
export const RHC_MAX_CONCURRENT_QUOTES = 6
/**
 * How far under the exact quote the encoded min-out may sit, in bps, before break-even takes over.
 * The quote is read at the size being sold moments before the send, so this only has to absorb the
 * blocks between the read and inclusion; encoding break-even itself would hand a sandwich every unit
 * of the liquidation's margin.
 */
export const RHC_SLIPPAGE_BPS = 50n
/**
 * The same allowance for a balance sell. The sold amount is whatever the liquidation actually seized,
 * which can come in ~1% under the size the quote was read at, and the output shrinks with it.
 */
export const RHC_BALANCE_SELL_SLIPPAGE_BPS = 150n
/** UniversalRouter `deadline`, in seconds after `now`: a send stuck longer than this should revert. */
export const RHC_DEADLINE_SECONDS = 60n
/**
 * Permit2 allowance lifetime, in seconds after `now`. The allowance is consumed in the same transaction,
 * so the expiry is defence in depth: no allowance this venue sets can outlive its send by more than
 * minutes, whatever the router does with it.
 */
export const RHC_PERMIT2_EXPIRY_SECONDS = 300n
/**
 * Byte offset of `amountIn` in SwapRouter02 `exactInput` calldata, counted from the selector like every
 * other balance splice: 4 (selector) + 32 (the head word pointing at the dynamic params tuple) + 64
 * (the tuple's `path` offset and `recipient` words).
 */
export const RHC_V3_AMOUNT_IN_OFFSET = 100n
// `transfer(recipient, amount)`: the amount word sits after the selector and the address word.
const ERC20_TRANSFER_AMOUNT_OFFSET = 36n
/** V4Router `ActionConstants.CONTRACT_BALANCE`: settle with the router's whole balance of the currency. */
const CONTRACT_BALANCE = 1n << 255n
/** V4Router `ActionConstants.OPEN_DELTA`: as a swap's `amountIn`, spend the full credit already settled. */
const OPEN_DELTA = 0n
const MAX_UINT128 = (1n << 128n) - 1n
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const

// Uniswap's quoters are nonpayable (they simulate a swap and revert it internally) but return normally
// to an eth_call. Declared `view` here so they can be batched through Multicall3 like any read.
const QUOTER_V2_ABI = [
  {
    type: 'function',
    name: 'quoteExactInput',
    stateMutability: 'view',
    inputs: [
      { name: 'path', type: 'bytes' },
      { name: 'amountIn', type: 'uint256' }
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'sqrtPriceX96AfterList', type: 'uint160[]' },
      { name: 'initializedTicksCrossedList', type: 'uint32[]' },
      { name: 'gasEstimate', type: 'uint256' }
    ]
  }
] as const

const POOL_KEY_COMPONENTS = [
  { name: 'currency0', type: 'address' },
  { name: 'currency1', type: 'address' },
  { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' },
  { name: 'hooks', type: 'address' }
] as const

// The standard V4Quoter shape — selector 0xaa9d21cb, the one production quoting on 4663 already uses.
const V4_QUOTER_ABI = [
  {
    type: 'function',
    name: 'quoteExactInputSingle',
    stateMutability: 'view',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'poolKey', type: 'tuple', components: POOL_KEY_COMPONENTS },
          { name: 'zeroForOne', type: 'bool' },
          { name: 'exactAmount', type: 'uint128' },
          { name: 'hookData', type: 'bytes' }
        ]
      }
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'gasEstimate', type: 'uint256' }
    ]
  }
] as const

// SwapRouter02 (IV3SwapRouter) — no deadline field, unlike the original SwapRouter.
const SWAP_ROUTER_02_ABI = [
  {
    type: 'function',
    name: 'exactInput',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'path', type: 'bytes' },
          { name: 'recipient', type: 'address' },
          { name: 'amountIn', type: 'uint256' },
          { name: 'amountOutMinimum', type: 'uint256' }
        ]
      }
    ],
    outputs: [{ name: 'amountOut', type: 'uint256' }]
  }
] as const

const UNIVERSAL_ROUTER_ABI = [
  {
    type: 'function',
    name: 'execute',
    stateMutability: 'payable',
    inputs: [
      { name: 'commands', type: 'bytes' },
      { name: 'inputs', type: 'bytes[]' },
      { name: 'deadline', type: 'uint256' }
    ],
    outputs: []
  }
] as const

const ERC20_TRANSFER_ABI = [
  {
    type: 'function',
    name: 'transfer',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' }
    ],
    outputs: [{ name: '', type: 'bool' }]
  }
] as const

const PERMIT2_ABI = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address' },
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint160' },
      { name: 'expiration', type: 'uint48' }
    ],
    outputs: []
  }
] as const

const V3_FACTORY_ABI = [
  {
    type: 'function',
    name: 'getPool',
    stateMutability: 'view',
    inputs: [
      { name: 'tokenA', type: 'address' },
      { name: 'tokenB', type: 'address' },
      { name: 'fee', type: 'uint24' }
    ],
    outputs: [{ name: 'pool', type: 'address' }]
  }
] as const

const V3_POOL_ABI = [
  {
    type: 'function',
    name: 'liquidity',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint128' }]
  }
] as const

const V4_STATE_VIEW_ABI = [
  {
    type: 'function',
    name: 'getLiquidity',
    stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [{ name: 'liquidity', type: 'uint128' }]
  }
] as const

/** UniversalRouter command and V4Router actions (Commands.sol / Actions.sol). */
const V4_SWAP = '0x10' as const
const ACTION_SWAP_EXACT_IN_SINGLE = '06'
const ACTION_SETTLE = '0b'
const ACTION_SETTLE_ALL = '0c'
const ACTION_TAKE_ALL = '0f'

/**
 * RHC's `ExactInputSingleParams`: `(PoolKey, bool zeroForOne, uint128 amountIn, uint128
 * amountOutMinimum, uint160 sqrtPriceLimitX96, bytes hookData)`. The standard five-field struct
 * misaligns the router's decoder and reverts with empty data inside `unlockCallback`.
 */
const RHC_EXACT_IN_SINGLE = [
  {
    type: 'tuple',
    components: [
      { name: 'poolKey', type: 'tuple', components: POOL_KEY_COMPONENTS },
      { name: 'zeroForOne', type: 'bool' },
      { name: 'amountIn', type: 'uint128' },
      { name: 'amountOutMinimum', type: 'uint128' },
      { name: 'sqrtPriceLimitX96', type: 'uint160' },
      { name: 'hookData', type: 'bytes' }
    ]
  }
] as const

type PoolKey = {
  currency0: Address
  currency1: Address
  fee: number
  tickSpacing: number
  hooks: Address
}

type V3Pool = { a: Address; b: Address; fee: number }

/** One candidate route, as quoted. `label` is for logs: `v3:3000`, `v3:3000>weth:500`, `v4:3000/60`. */
export type RhcRoute =
  | { kind: 'v3'; label: string; path: Hex; pools: V3Pool[] }
  | { kind: 'v4'; label: string; poolKey: PoolKey; zeroForOne: boolean }

export type RhcBestRoute = { route: RhcRoute; amountOut: bigint }

const v3Key = (p: V3Pool) => {
  const [x, y] = p.a.toLowerCase() < p.b.toLowerCase() ? [p.a, p.b] : [p.b, p.a]
  return `${getAddress(x)}:${getAddress(y)}:${p.fee}`
}

/** PoolIdLibrary.toId: keccak256(abi.encode(PoolKey)). */
export const v4PoolId = (key: PoolKey): Hex =>
  keccak256(
    encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'address' },
        { type: 'uint24' },
        { type: 'int24' },
        { type: 'address' }
      ],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]
    )
  )

/** Every hookless route this venue considers for `tokenIn -> tokenOut`, in a fixed order. */
export function rhcRoutes(tokenIn: Address, tokenOut: Address): RhcRoute[] {
  const a = getAddress(tokenIn)
  const b = getAddress(tokenOut)
  const routes: RhcRoute[] = []
  for (const fee of V3_FEES) {
    routes.push({
      kind: 'v3',
      label: `v3:${fee}`,
      path: encodePacked(['address', 'uint24', 'address'], [a, fee, b]),
      pools: [{ a, b, fee }]
    })
  }
  const weth = RHC_UNISWAP.weth
  if (a !== weth && b !== weth) {
    for (const fee of V3_FEES) {
      routes.push({
        kind: 'v3',
        label: `v3:${fee}>weth:${V3_WETH_HOP_FEE}`,
        path: encodePacked(
          ['address', 'uint24', 'address', 'uint24', 'address'],
          [a, fee, weth, V3_WETH_HOP_FEE, b]
        ),
        pools: [
          { a, b: weth, fee },
          { a: weth, b, fee: V3_WETH_HOP_FEE }
        ]
      })
    }
  }
  const zeroForOne = a.toLowerCase() < b.toLowerCase()
  const [currency0, currency1] = zeroForOne ? [a, b] : [b, a]
  for (const { fee, tickSpacing } of V4_KEYS) {
    routes.push({
      kind: 'v4',
      label: `v4:${fee}/${tickSpacing}`,
      poolKey: { currency0, currency1, fee, tickSpacing, hooks: ZERO_ADDRESS },
      zeroForOne
    })
  }
  return routes
}

const quoteCall = (route: RhcRoute, amountIn: bigint) =>
  route.kind === 'v3'
    ? ({
        address: RHC_UNISWAP.quoterV2,
        abi: QUOTER_V2_ABI,
        functionName: 'quoteExactInput',
        args: [route.path, amountIn]
      } as const)
    : ({
        address: RHC_UNISWAP.v4Quoter,
        abi: V4_QUOTER_ABI,
        functionName: 'quoteExactInputSingle',
        args: [
          { poolKey: route.poolKey, zeroForOne: route.zeroForOne, exactAmount: amountIn, hookData: '0x' }
        ]
      } as const)

/**
 * The min-out this venue encodes for an exact quote `amountOut` against the break-even `floor`.
 *
 * When the pools clear the floor, the bound is the quote less a small slippage allowance, never below
 * break-even: encoding break-even alone lets anyone who sees the send move the pool and take the whole
 * margin. When they do not, the bound is the real output, so the quoting layer reports `floor_unmet`
 * (an economic verdict, never backed off) instead of a transport failure. Pure.
 */
export function rhcAmountOutMinimum(args: {
  amountOut: bigint
  floor: bigint
  sellBalance?: boolean
}): bigint {
  const { amountOut, floor } = args
  if (amountOut < floor) return amountOut
  const bps = args.sellBalance ? RHC_BALANCE_SELL_SLIPPAGE_BPS : RHC_SLIPPAGE_BPS
  const slipped = amountOut - (amountOut * bps) / BPS
  return slipped > floor ? slipped : floor
}

/**
 * Builds the venue's executable calldata for a chosen route. Pure: `nowSeconds` is chain time, passed
 * in, because the fork warps the chain far past the wall clock and a host-clock deadline reverts there.
 *
 * `sellBalance` sells the Executor's whole live balance of `tokenIn` at execution time instead of the
 * fixed `amountIn` (which then only sizes the quote and the floor) — for a liquidation whose on-chain
 * seize is derived by the contract and can differ from the planned one.
 */
export function encodeRhcSwap(args: {
  route: RhcRoute
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  amountOutMinimum: bigint
  recipient: Address
  nowSeconds: bigint
  sellBalance?: boolean
}): Pick<Swap, 'spender' | 'target' | 'callData' | 'preSteps' | 'amountIn'> {
  const { route, tokenIn, tokenOut, amountIn, amountOutMinimum, recipient, nowSeconds } = args
  const sellBalance = args.sellBalance === true
  if (route.kind === 'v3') {
    // A balance sell splices the live balance over `amountIn`; the encoded value is then only a
    // placeholder, left at the quoted size so the calldata still decodes to something meaningful.
    return {
      spender: RHC_UNISWAP.swapRouter02,
      target: RHC_UNISWAP.swapRouter02,
      callData: encodeFunctionData({
        abi: SWAP_ROUTER_02_ABI,
        functionName: 'exactInput',
        args: [{ path: route.path, recipient, amountIn, amountOutMinimum }]
      }),
      amountIn: sellBalance
        ? { source: 'balance', offset: RHC_V3_AMOUNT_IN_OFFSET }
        : { source: 'fixed', value: amountIn }
    }
  }
  const deadline = nowSeconds + RHC_DEADLINE_SECONDS
  const swapParams = encodeAbiParameters(RHC_EXACT_IN_SINGLE, [
    {
      poolKey: route.poolKey,
      zeroForOne: route.zeroForOne,
      // OPEN_DELTA on a balance sell: the swap spends whatever credit the SETTLE before it created.
      amountIn: sellBalance ? OPEN_DELTA : amountIn,
      amountOutMinimum,
      sqrtPriceLimitX96: 0n,
      hookData: '0x'
    }
  ])
  const take = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }],
    [getAddress(tokenOut), amountOutMinimum]
  )
  const execute = (actions: Hex, params: Hex[]): Hex =>
    encodeFunctionData({
      abi: UNIVERSAL_ROUTER_ABI,
      functionName: 'execute',
      args: [
        V4_SWAP,
        [encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [actions, params])],
        deadline
      ]
    })

  if (sellBalance) {
    // The live balance is pushed to the router first, then SETTLE (payerIsUser = false) pays the pool
    // from the router's own CONTRACT_BALANCE, the swap spends the full credit, and TAKE_ALL sends the
    // output to the caller with the floor enforced a second time. No ERC-20 approval and no Permit2
    // allowance is ever set, so nothing can be left standing; the transfer and the execute are calls
    // of one Executor callback, so the router never holds the balance across transactions.
    const transferStep: SwapStep = {
      tokenIn: getAddress(tokenIn),
      tokenOut: getAddress(tokenIn),
      target: getAddress(tokenIn),
      value: 0n,
      callData: encodeFunctionData({
        abi: ERC20_TRANSFER_ABI,
        functionName: 'transfer',
        args: [RHC_UNISWAP.universalRouter, 0n] // overwritten with the live balance by the placeholder
      }),
      amountIn: { source: 'balance', offset: ERC20_TRANSFER_AMOUNT_OFFSET }
    }
    const settle = encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'bool' }],
      [getAddress(tokenIn), CONTRACT_BALANCE, false]
    )
    // No `spender`: the router is paid by the transfer, so the swap step must carry no approve pair.
    return {
      target: RHC_UNISWAP.universalRouter,
      callData: execute(`0x${ACTION_SETTLE}${ACTION_SWAP_EXACT_IN_SINGLE}${ACTION_TAKE_ALL}` as Hex, [
        settle,
        swapParams,
        take
      ]),
      // The execute calldata names no amount (CONTRACT_BALANCE, OPEN_DELTA), so there is nothing to
      // splice into it; the transfer pre-step carries the live balance.
      amountIn: { source: 'fixed', value: amountIn },
      preSteps: [transferStep]
    }
  }

  // v4: SWAP_EXACT_IN_SINGLE, then SETTLE_ALL pays the input through Permit2 from the caller (the
  // Executor), then TAKE_ALL sends the output to the caller with the floor enforced a second time.
  const settleAll = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }],
    [getAddress(tokenIn), amountIn]
  )
  // Permit2 allowance for exactly this amount: SETTLE_ALL consumes all of it, so nothing is left
  // standing once the transaction ends, and the expiry is minutes, not forever (see
  // RHC_PERMIT2_EXPIRY_SECONDS). The ERC-20 approval to Permit2 is the swap step's own approvePair
  // (spender = Permit2), which the Executor also zeroes before setting.
  const permitStep: SwapStep = {
    tokenIn: getAddress(tokenIn),
    tokenOut: getAddress(tokenIn),
    target: RHC_UNISWAP.permit2,
    value: 0n,
    callData: encodeFunctionData({
      abi: PERMIT2_ABI,
      functionName: 'approve',
      args: [
        getAddress(tokenIn),
        RHC_UNISWAP.universalRouter,
        amountIn,
        Number(nowSeconds + RHC_PERMIT2_EXPIRY_SECONDS)
      ]
    }),
    amountIn: { source: 'fixed', value: amountIn }
  }
  return {
    spender: RHC_UNISWAP.permit2,
    target: RHC_UNISWAP.universalRouter,
    callData: execute(`0x${ACTION_SWAP_EXACT_IN_SINGLE}${ACTION_SETTLE_ALL}${ACTION_TAKE_ALL}` as Hex, [
      swapParams,
      settleAll,
      take
    ]),
    amountIn: { source: 'fixed', value: amountIn },
    preSteps: [permitStep]
  }
}

export type RhcUniswapVenue = {
  /**
   * The best real output for selling exactly `amountIn` of `tokenIn` into `tokenOut` across every
   * route above, read from the chain at `latest`. `null` when no route fills any of it.
   */
  bestRoute: (tokenIn: Address, tokenOut: Address, amountIn: bigint) => Promise<RhcBestRoute | null>
  /**
   * Firm quote in the shared {@link Swap} shape. The on-chain floor is {@link rhcAmountOutMinimum}:
   * the quote less slippage, never under break-even.
   */
  quote: (params: QuoteParameters) => Promise<Swap>
  /**
   * How many eth_calls one uncached {@link RhcUniswapVenue.bestRoute} read of this pair costs: its
   * live-route count. Served from the discovery cache, so a caller can budget reads before spending.
   */
  routeCount: (tokenIn: Address, tokenOut: Address) => Promise<number>
  /** Calls issued so far: `quotes` are the per-route quoter eth_calls, `discovery` the multicalls. */
  stats: () => { quotes: number; discovery: number }
}

/** A counting semaphore: at most `limit` of the wrapped calls run at once, the rest wait in order. */
const createLimiter = (limit: number) => {
  let active = 0
  const waiting: (() => void)[] = []
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>(resolve => waiting.push(resolve))
    active += 1
    try {
      return await task()
    } finally {
      active -= 1
      waiting.shift()?.()
    }
  }
}

/**
 * Builds the on-chain RHC venue over a read client. Refuses any chain but 4663: every address above is
 * this chain's alone.
 */
export function createRhcUniswapVenue(deps: {
  client: Client
  chainId: number
  /** Quote eth_calls in flight at once; default {@link RHC_MAX_CONCURRENT_QUOTES}. */
  maxConcurrent?: number
}): RhcUniswapVenue {
  if (deps.chainId !== RHC_UNISWAP.chainId) {
    throw new Error(`uniswap-rhc is pinned to chain ${RHC_UNISWAP.chainId}, not ${deps.chainId}`)
  }
  const cache = new Map<string, { at: number; value: Promise<RhcBestRoute | null> }>()
  const live = new Map<string, { at: number; value: Promise<RhcRoute[]> }>()
  const limit = createLimiter(Math.max(1, deps.maxConcurrent ?? RHC_MAX_CONCURRENT_QUOTES))
  const counts = { quotes: 0, discovery: 0 }

  // Which routes have in-range liquidity in EVERY pool they cross. Cheap views (getPool, liquidity),
  // so they batch safely through Multicall3; cached per pair because pools appear rarely.
  const discover = async (tokenIn: Address, tokenOut: Address): Promise<RhcRoute[]> => {
    const routes = rhcRoutes(tokenIn, tokenOut)
    const v3Pools = new Map<string, V3Pool>()
    for (const route of routes) {
      if (route.kind !== 'v3') continue
      for (const pool of route.pools) v3Pools.set(v3Key(pool), pool)
    }
    const v3List = [...v3Pools.values()]
    const v4List = routes.filter((r): r is Extract<RhcRoute, { kind: 'v4' }> => r.kind === 'v4')
    counts.discovery += 1
    const views = (await multicall(deps.client, {
      allowFailure: true,
      multicallAddress: RHC_UNISWAP.multicall3,
      contracts: [
        ...v3List.map(p => ({
          address: RHC_UNISWAP.v3Factory,
          abi: V3_FACTORY_ABI,
          functionName: 'getPool',
          args: [p.a, p.b, p.fee]
        })),
        ...v4List.map(r => ({
          address: RHC_UNISWAP.v4StateView,
          abi: V4_STATE_VIEW_ABI,
          functionName: 'getLiquidity',
          args: [v4PoolId(r.poolKey)]
        }))
      ]
    } as never)) as unknown as { status: 'success' | 'failure'; result?: unknown }[]
    const poolAddress = new Map<string, Address>()
    v3List.forEach((p, i) => {
      const r = views[i]
      if (r?.status === 'success' && typeof r.result === 'string' && BigInt(r.result) !== 0n) {
        poolAddress.set(v3Key(p), getAddress(r.result))
      }
    })
    const v4Live = new Set<string>()
    v4List.forEach((r, i) => {
      const v = views[v3List.length + i]
      if (v?.status === 'success' && typeof v.result === 'bigint' && v.result > 0n) v4Live.add(r.label)
    })
    const addresses = [...poolAddress.values()]
    counts.discovery += 1
    const liquidity = (await multicall(deps.client, {
      allowFailure: true,
      multicallAddress: RHC_UNISWAP.multicall3,
      contracts: addresses.map(address => ({ address, abi: V3_POOL_ABI, functionName: 'liquidity' }))
    } as never)) as unknown as { status: 'success' | 'failure'; result?: unknown }[]
    const v3Live = new Set<string>()
    addresses.forEach((address, i) => {
      const r = liquidity[i]
      if (r?.status === 'success' && typeof r.result === 'bigint' && r.result > 0n) v3Live.add(address)
    })
    return routes.filter(route =>
      route.kind === 'v4'
        ? v4Live.has(route.label)
        : route.pools.every(p => {
            const address = poolAddress.get(v3Key(p))
            return address !== undefined && v3Live.has(address)
          })
    )
  }

  const liveRoutes = (tokenIn: Address, tokenOut: Address) => {
    const key = `${getAddress(tokenIn)}:${getAddress(tokenOut)}`
    const now = Date.now()
    const hit = live.get(key)
    if (hit && now - hit.at < ROUTES_TTL_MS) return hit.value
    const value = discover(tokenIn, tokenOut)
    value.catch(() => live.delete(key))
    live.set(key, { at: now, value })
    return value
  }

  const read = async (
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint
  ): Promise<RhcBestRoute | null> => {
    if (amountIn <= 0n || amountIn > MAX_UINT128) return null
    const routes = await liveRoutes(tokenIn, tokenOut)
    // Each quote is its own eth_call with its own gas ceiling. A swap that outruns its pool's liquidity
    // walks empty tick words to the end of the price range, which costs gas in proportion to the range,
    // not the trade; in a shared Multicall3 batch that one route took the gas every route after it
    // needed. Capped alone, it only fails itself — a route that cannot fill inside the cap is one this
    // bot would never want to sell into.
    const outs = await Promise.all(
      routes.map(async route => {
        const spec = quoteCall(route, amountIn)
        const { data, error } = await tryCatch(
          limit(() => {
            counts.quotes += 1
            return call(deps.client, {
              to: spec.address,
              gas: QUOTE_GAS,
              data: encodeFunctionData(spec as never)
            })
          })
        )
        if (error || !data?.data || data.data === '0x') return null
        const decoded = decodeFunctionResult({
          abi: spec.abi,
          functionName: spec.functionName,
          data: data.data
        } as never) as unknown as readonly unknown[]
        const amountOut = decoded[0]
        return typeof amountOut === 'bigint' && amountOut > 0n ? amountOut : null
      })
    )
    let best: RhcBestRoute | null = null
    for (const [i, amountOut] of outs.entries()) {
      const route = routes[i]
      if (!route || amountOut === null) continue
      if (best === null || amountOut > best.amountOut) best = { route, amountOut }
    }
    return best
  }

  const bestRoute = (tokenIn: Address, tokenOut: Address, amountIn: bigint) => {
    const key = `${getAddress(tokenIn)}:${getAddress(tokenOut)}:${amountIn}`
    const now = Date.now()
    const hit = cache.get(key)
    if (hit && now - hit.at < QUOTE_TTL_MS) return hit.value
    for (const [k, v] of cache) if (now - v.at >= QUOTE_TTL_MS) cache.delete(k)
    const value = read(tokenIn, tokenOut, amountIn)
    // A failed read must not be served to the next caller as if it were an answer.
    value.catch(() => cache.delete(key))
    cache.set(key, { at: now, value })
    return value
  }

  return {
    bestRoute,
    routeCount: async (tokenIn, tokenOut) => (await liveRoutes(tokenIn, tokenOut)).length,
    stats: () => ({ ...counts }),
    async quote(params) {
      const best = await bestRoute(params.tokenIn, params.tokenOut, params.amountIn)
      if (!best) throw new QuoteError('no_route', 'uniswap-rhc: no pool fills this size')
      // A balance sell is still quoted and floored at `params.amountIn`, the planned seize: that is
      // the size the repay was derived from, and the wider slippage covers a seize that lands under it.
      const amountOutMinimum = rhcAmountOutMinimum({
        amountOut: best.amountOut,
        floor: params.minAcceptableAmountOut,
        sellBalance: params.sellBalance
      })
      // The deadline counts from the head at ENCODING time, not from when the tick read the lens: the
      // reads above can take long on a cold RPC (minutes on the fork, run 16), and a deadline taken
      // before them had passed by the time the simulation ran. One block read per firm quote.
      const head = await tryCatch(getBlock(deps.client, { blockTag: 'latest' }))
      const wall = BigInt(Math.floor(Date.now() / 1000))
      const nowSeconds = [head.data?.timestamp ?? 0n, params.nowSeconds ?? 0n, wall].reduce((a, b) =>
        a > b ? a : b
      )
      const encoded = encodeRhcSwap({
        route: best.route,
        tokenIn: params.tokenIn,
        tokenOut: params.tokenOut,
        amountIn: params.amountIn,
        amountOutMinimum,
        recipient: params.executor,
        nowSeconds,
        sellBalance: params.sellBalance
      })
      return {
        ...encoded,
        value: 0n,
        expectedAmountOut: best.amountOut,
        amountOutMinimum,
        minOutSource: 'venue',
        routeLabel: best.route.label
      }
    }
  }
}
