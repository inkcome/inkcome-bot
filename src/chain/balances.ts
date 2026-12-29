import type { Address, ContractFunctionParameters, PublicClient } from 'viem';
import { ADDR } from './addresses.js';
import { erc20Abi, multicall3Abi } from './abis.js';

export interface WatchedBalances {
  eth: bigint;
  /** Native USDC in the wallet. */
  usdc: bigint;
  /** Supplied on Tydro, growing with interest. */
  aWeth: bigint;
  aUsdc: bigint;
  /** Ink block these balances were read at. */
  block: bigint;
}

export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
const WALLETS_PER_CALL = 100;

/** Balances of many wallets with one RPC request per 100 wallets, in the same order as `wallets`. */
export async function readBalances(pub: PublicClient, wallets: Address[]): Promise<WatchedBalances[]> {
  const out: WatchedBalances[] = [];
  for (let i = 0; i < wallets.length; i += WALLETS_PER_CALL) {
    const chunk = wallets.slice(i, i + WALLETS_PER_CALL);
    const erc20 = (address: Address, w: Address) => ({ address, abi: erc20Abi, functionName: 'balanceOf', args: [w] });
    const contracts: ContractFunctionParameters[] = [
      { address: MULTICALL3, abi: multicall3Abi, functionName: 'getBlockNumber' },
      ...chunk.flatMap((w) => [
        { address: MULTICALL3, abi: multicall3Abi, functionName: 'getEthBalance', args: [w] },
        erc20(ADDR.USDC, w),
        erc20(ADDR.TYDRO_AWETH, w),
        erc20(ADDR.TYDRO_AUSDC, w),
      ]),
    ];
    const res = (await pub.multicall({
      multicallAddress: MULTICALL3,
      allowFailure: false,
      batchSize: 1_000_000, // calldata bytes: keep the whole chunk in one request
      contracts,
    })) as bigint[];
    const [block, ...v] = res;
    chunk.forEach((_, n) => out.push({ eth: v[n * 4], usdc: v[n * 4 + 1], aWeth: v[n * 4 + 2], aUsdc: v[n * 4 + 3], block }));
  }
  return out;
}
