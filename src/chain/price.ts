import type { Address, PublicClient } from 'viem';
import { ADDR } from './addresses.js';
import { aaveOracleAbi, poolAddressesProviderAbi } from './abis.js';

export interface UsdPrices {
  eth: number;
  /** Price used for all stablecoins the bot holds (native USDC's oracle price). */
  stable: number;
  /** When these were read (ms). They can be old if the oracle can't be reached. */
  at?: number;
}

const CACHE_MS = 60_000;
let oracle: Address | undefined;
let cached: { at: number; prices: UsdPrices } | undefined;

/**
 * USD prices from Tydro's on-chain price oracle on Ink, cached for a minute.
 * Returns null if the oracle can't be read, so callers can show balances without USD.
 */
export async function getUsdPrices(pub: PublicClient): Promise<UsdPrices | null> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.prices;
  try {
    oracle ??= await pub.readContract({
      address: ADDR.TYDRO_POOL_ADDRESSES_PROVIDER,
      abi: poolAddressesProviderAbi,
      functionName: 'getPriceOracle',
    });
    const [unit, eth, usdc] = await Promise.all([
      pub.readContract({ address: oracle, abi: aaveOracleAbi, functionName: 'BASE_CURRENCY_UNIT' }),
      pub.readContract({ address: oracle, abi: aaveOracleAbi, functionName: 'getAssetPrice', args: [ADDR.WETH] }),
      pub.readContract({ address: oracle, abi: aaveOracleAbi, functionName: 'getAssetPrice', args: [ADDR.USDC] }),
    ]);
    const prices = { eth: Number(eth) / Number(unit), stable: Number(usdc) / Number(unit), at: Date.now() };
    if (!(prices.eth > 0) || !(prices.stable > 0)) return cached?.prices ?? null;
    cached = { at: Date.now(), prices };
    return prices;
  } catch (err) {
    console.error('[price] could not read Tydro oracle:', err);
    return cached?.prices ?? null;
  }
}

/** "$1,234.56", "$0.42", "<$0.01", "$0" */
export function formatUsd(value: number): string {
  if (value === 0) return '$0';
  if (value < 0.01) return '<$0.01';
  return '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
