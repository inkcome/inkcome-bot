import { z } from 'zod';
import { formatUnits, isAddressEqual, type Address, type Hex } from 'viem';
import { ADDR } from './addresses.js';

// Merkl pays Tydro's rewards on Ink: USDC, and the Tydro Ink Points that count towards the airdrop.
// This API only tells us what a wallet earned. Payouts are checked by Merkl's contract, and claims always go
// to the wallet that earned them, so a wrong answer here can make a claim fail but never misdirect funds.
const API = 'https://api.merkl.xyz/v4';
const INK = 57073;
const TIMEOUT_MS = 10_000;
const REWARDS_CACHE_MS = 5 * 60_000;
const RATES_CACHE_MS = 60 * 60_000;

export interface TokenReward {
  /** Everything ever earned and ready on-chain (cumulative, includes what was already claimed). */
  earned: bigint;
  /** Earned since the last on-chain update: claimable after the next one. */
  pending: bigint;
  proofs: Hex[];
  root: Hex;
}

export interface WalletRewards {
  usdc: TokenReward | null;
  points: TokenReward | null;
}

const uint = z.string().regex(/^\d+$/).transform(BigInt);
const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((v) => v as Hex);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => v as Address);

const rewardsSchema = z.array(
  z.object({
    chain: z.object({ id: z.number() }),
    rewards: z.array(
      z.object({ token: z.object({ address }), amount: uint, pending: uint, proofs: z.array(hex32), root: hex32 }),
    ),
  }),
);

/** Reads Merkl's answer. Tokens are matched by address: Ink has other tokens that also call themselves "USDC". */
export function parseRewards(json: unknown): WalletRewards {
  const all = rewardsSchema.parse(json).filter((c) => c.chain.id === INK).flatMap((c) => c.rewards);
  const pick = (token: Address): TokenReward | null => {
    const r = all.find((x) => isAddressEqual(x.token.address, token));
    return r ? { earned: r.amount, pending: r.pending, proofs: r.proofs, root: r.root } : null;
  };
  return { usdc: pick(ADDR.USDC), points: pick(ADDR.TYDRO_POINTS) };
}

async function getJson(path: string): Promise<unknown> {
  const res = await fetch(`${API}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Merkl answered HTTP ${res.status}`);
  return res.json();
}

const rewardsCache = new Map<Address, { at: number; rewards: WalletRewards }>();

/** What a wallet has earned on Tydro, cached for 5 minutes. Throws if Merkl can't be reached. */
export async function fetchRewards(wallet: Address): Promise<WalletRewards> {
  const hit = rewardsCache.get(wallet);
  if (hit && Date.now() - hit.at < REWARDS_CACHE_MS) return hit.rewards;
  const rewards = parseRewards(await getJson(`/users/${wallet}/rewards?chainId=${INK}`));
  if (rewardsCache.size > 5_000) rewardsCache.clear();
  rewardsCache.set(wallet, { at: Date.now(), rewards });
  return rewards;
}

export interface TydroRates {
  /** Points earned per day by $100 supplied. */
  ethPointsPer100: number;
  usdcPointsPer100: number;
  /** Yearly USDC return in percent: interest plus USDC rewards. */
  usdcApr: number;
}

const opportunitiesSchema = z.array(
  z.object({
    explorerAddress: z.string().nullish(),
    type: z.string(),
    apr: z.number(),
    tvl: z.number(),
    rewardsRecord: z.object({ breakdowns: z.array(z.object({ token: z.object({ address }), amount: uint })) }).nullish(),
  }),
);

/** Current earning rates from Merkl's list of live campaigns, or null if either pool isn't listed. */
export function parseRates(json: unknown): TydroRates | null {
  const list = opportunitiesSchema.parse(json);
  const pool = (aToken: Address) =>
    list.find((o) => o.explorerAddress?.toLowerCase() === aToken.toLowerCase() && o.type.includes('LENDING') && o.tvl > 0);
  const per100 = (o: (typeof list)[number]) => {
    const daily = (o.rewardsRecord?.breakdowns ?? [])
      .filter((b) => isAddressEqual(b.token.address, ADDR.TYDRO_POINTS))
      .reduce((sum, b) => sum + Number(formatUnits(b.amount, 18)), 0);
    return (daily / o.tvl) * 100;
  };
  const eth = pool(ADDR.TYDRO_AWETH);
  const usdc = pool(ADDR.TYDRO_AUSDC);
  return eth && usdc ? { ethPointsPer100: per100(eth), usdcPointsPer100: per100(usdc), usdcApr: usdc.apr } : null;
}

let ratesCache: { at: number; rates: TydroRates | null } | undefined;

/** Earning rates, cached for an hour. Null when unavailable: the screens then leave them out. */
export async function fetchRates(): Promise<TydroRates | null> {
  if (ratesCache && Date.now() - ratesCache.at < RATES_CACHE_MS) return ratesCache.rates;
  try {
    ratesCache = { at: Date.now(), rates: parseRates(await getJson(`/opportunities?chainId=${INK}&status=LIVE&items=100`)) };
    return ratesCache.rates;
  } catch (err) {
    console.error('[merkl] could not read earning rates:', err instanceof Error ? err.message : err);
    return ratesCache?.rates ?? null;
  }
}
