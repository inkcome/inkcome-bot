import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, encodeAbiParameters, encodeFunctionData, ExecutionRevertedError, parseAbiParameters, type Address, type Hex } from 'viem';
import { ADDR } from '../chain/addresses.js';
import { permit2Abi, universalRouterAbi, v4QuoterAbi } from '../chain/abis.js';
import { deadline } from './actions.js';
import { sendTx, type TxRequest } from './tx.js';
import type { FarmCtx, TxResult } from './types.js';

// Swapping in a Uniswap v4 pool through Uniswap's Universal Router, shared by the route through INKCOME's hook and the dip tool.
// The router takes a list of commands, each with its own encoded input; a v4 swap is itself a list of actions.

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

/** How Uniswap v4 writes plain ETH. */
export const NATIVE_ETH: Address = '0x0000000000000000000000000000000000000000';
/** Stand-ins the router understands: "whoever sent this transaction" and "the router itself". */
export const SENDER: Address = '0x0000000000000000000000000000000000000001';
export const ROUTER: Address = '0x0000000000000000000000000000000000000002';
export const COMMAND = { wrapEth: '0b', unwrapWeth: '0c', v4Swap: '10' } as const;
export const ACTION = { swapExactInSingle: '06', settle: '0b', settleAll: '0c', take: '0e', takeAll: '0f' } as const;
export const hex = (...codes: string[]) => `0x${codes.join('')}` as Hex;

const swapInType = parseAbiParameters([
  'SwapIn swap',
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct SwapIn { PoolKey poolKey; bool zeroForOne; uint128 amountIn; uint128 amountOutMinimum; uint256 minHopPriceX36; bytes hookData; }',
]);
/** One swap of an exact amount in one pool. The router cancels everything if less than `minOut` would come out. */
export const encodeSwapIn = (poolKey: PoolKey, zeroForOne: boolean, amountIn: bigint, minOut: bigint) =>
  encodeAbiParameters(swapInType, [{ poolKey, zeroForOne, amountIn, amountOutMinimum: minOut, minHopPriceX36: 0n, hookData: '0x' }]);
export const currencyAndAmount = (currency: Address, amount: bigint) => encodeAbiParameters(parseAbiParameters('address, uint256'), [currency, amount]);
export const v4Swap = (actions: Hex, params: Hex[]) => encodeAbiParameters(parseAbiParameters('bytes, bytes[]'), [actions, params]);
export const execute = (commands: Hex, inputs: Hex[], until: bigint) =>
  encodeFunctionData({ abi: universalRouterAbi, functionName: 'execute', args: [commands, inputs, until] });

/** The chain itself refused the call (the pool can't do this swap), as opposed to the RPC not answering. */
const refusedByTheChain = (err: unknown) =>
  err instanceof BaseError &&
  !!err.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError || e instanceof ExecutionRevertedError || (e as { code?: number }).code === 3);

/**
 * What a pool pays for an exact amount in, or null when it can't swap this (no such pool, too big, paused, …).
 * Throws when the RPC doesn't answer: "no answer" must never be taken for "no price".
 */
export async function v4Quote(ctx: Pick<FarmCtx, 'pub'>, poolKey: PoolKey, zeroForOne: boolean, amountIn: bigint, blockNumber?: bigint): Promise<bigint | null> {
  try {
    const { result } = await ctx.pub.simulateContract({
      address: ADDR.UNI_V4_QUOTER,
      abi: v4QuoterAbi,
      functionName: 'quoteExactInputSingle',
      args: [{ poolKey, zeroForOne, exactAmount: amountIn, hookData: '0x' }],
      ...(blockNumber === undefined ? {} : { blockNumber }),
    });
    return result[0] > 0n ? result[0] : null;
  } catch (err) {
    if (refusedByTheChain(err)) return null;
    throw err;
  }
}

/**
 * A plain swap: the sender pays `amountIn` of one currency and gets the other. Plain ETH is sent along with the
 * transaction; a token is taken through Permit2 (see ensurePermit2). Less than `minOut` coming out cancels it.
 */
export function swapRequest(poolKey: PoolKey, zeroForOne: boolean, amountIn: bigint, minOut: bigint, until: bigint): TxRequest {
  const [currencyIn, currencyOut] = zeroForOne ? [poolKey.currency0, poolKey.currency1] : [poolKey.currency1, poolKey.currency0];
  const swap = v4Swap(hex(ACTION.swapExactInSingle, ACTION.settleAll, ACTION.takeAll), [
    encodeSwapIn(poolKey, zeroForOne, amountIn, minOut),
    currencyAndAmount(currencyIn, amountIn),
    currencyAndAmount(currencyOut, minOut),
  ]);
  return { to: ADDR.UNIVERSAL_ROUTER, data: execute(hex(COMMAND.v4Swap), [swap], until), ...(currencyIn === NATIVE_ETH ? { value: amountIn } : {}) };
}

/** Lets the router take exactly `amount` of a token through Permit2, for the next 10 minutes. Returns whether a tx was needed. */
export async function ensurePermit2(ctx: FarmCtx, token: Address, symbol: string, amount: bigint, out: TxResult[]): Promise<boolean> {
  const [[allowed, expires], until] = await Promise.all([
    ctx.pub.readContract({ address: ADDR.PERMIT2, abi: permit2Abi, functionName: 'allowance', args: [ctx.address, token, ADDR.UNIVERSAL_ROUTER] }),
    deadline(ctx),
  ]);
  // `until` is 10 minutes from now: an allowance that ends within 5 minutes is renewed.
  if (allowed >= amount && BigInt(expires) > until - 300n) return false;
  out.push(
    await sendTx(ctx, `Permit2: approve ${symbol} for Uniswap`, {
      to: ADDR.PERMIT2,
      data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [token, ADDR.UNIVERSAL_ROUTER, amount, Number(until)] }),
    }),
  );
  return true;
}
