import type { WalletRewards } from '../chain/merkl.js';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';

export interface Strategy {
  /** Keep part of the wallet's ETH supplied on Tydro (Ink's main airdrop path: supply earns Ink Points). */
  tydro: boolean;
  /** Share of the wallet's ETH (after the gas reserve) to keep supplied on Tydro, in percent. */
  tydroTargetPct: number;
  /** Supply any native USDC in the wallet on Tydro as well. */
  tydroStables: boolean;
  /** Claim Tydro's USDC rewards and Ink Points when enough is waiting. */
  claimRewards: boolean;
  /** Say GM once a day on Ink's official DailyGM contract. */
  dailyGm: boolean;
  /** Round-trip swaps ETH <-> stablecoin per week, alternating Uniswap (USDC.e) and USDT0 (Velodrome or INKCOME's hook). 0 turns swaps off. */
  swapsPerWeek: number;
  /** Share of free ETH used for each ETH -> stablecoin swap, in percent. Velodrome swaps are capped lower. */
  swapPct: number;
}

export const DEFAULT_STRATEGY: Strategy = {
  tydro: true,
  tydroTargetPct: 75,
  tydroStables: true,
  claimRewards: true,
  dailyGm: true,
  swapsPerWeek: 2,
  swapPct: 10,
};

/** One-tap strategies. Balanced is what new users start with. */
export const PRESETS = {
  conservative: { ...DEFAULT_STRATEGY, tydroTargetPct: 90, swapsPerWeek: 0 },
  balanced: DEFAULT_STRATEGY,
  active: { ...DEFAULT_STRATEGY, tydroTargetPct: 50, swapsPerWeek: 4, swapPct: 20 },
} satisfies Record<string, Strategy>;
export type PresetName = keyof typeof PRESETS;

/** The preset these settings match, or null if the user customised them. */
export function presetOf(s: Strategy): PresetName | null {
  const same = (a: Strategy) => (Object.keys(DEFAULT_STRATEGY) as (keyof Strategy)[]).every((k) => a[k] === s[k]);
  return (Object.keys(PRESETS) as PresetName[]).find((name) => same(PRESETS[name])) ?? null;
}

/** Whose turn it is: `velodrome` is the USDT0 turn, which can also go through INKCOME's hook. */
export type SwapVenue = 'uniswap' | 'velodrome';

export interface FarmState {
  lastSwapAt: number | null;
  lastTydroAt: number | null;
  /** Venue of the last ETH -> stablecoin swap, so the next one uses the other. */
  lastVenue?: SwapVenue;
  /** When the bot last said GM. The contract also enforces 24h; this covers test mode, where nothing reaches the chain. */
  lastGmAt?: number;
}

export type FarmWalletClient = WalletClient<Transport, Chain, Account>;

export interface FarmCtx {
  pub: PublicClient;
  wallet: FarmWalletClient;
  address: Address;
  dryRun: boolean;
  gasReserveWei: bigint;
  /** The part of `gasReserveWei` that is not for gas: ETH that belongs to the user's dip funds. Only for wording. */
  dipSetAsideWei?: bigint;
  slippageBps: number;
  /**
   * Lowest nonce the next transaction may use: one past the last transaction this context sent.
   * Guards against RPC servers that haven't seen our latest transaction yet. Set by sendTx.
   */
  nonceFloor?: number;
  /** Told the block of every transaction this context gets mined. */
  onMined?: (block: bigint) => void;
  /** Block of the wallet's latest transaction: an RPC server behind it gives out-of-date answers. */
  lastBlock?: () => bigint;
  /** Reference ETH price in USD, or null when there is no recent one. */
  ethUsd?: () => Promise<number | null>;
  /** This wallet's ETH/USDT0 swaps may go through INKCOME's hook, when that is at least as cheap. */
  hookRoute?: boolean;
  /** Where to look up earned Tydro rewards. Defaults to Merkl's API; tests replace it. */
  fetchRewards?: (wallet: Address) => Promise<WalletRewards>;
}

export interface TxResult {
  action: string;
  hash?: Hex;
  /** Gas paid in wei, including Ink's L1 data fee. 0 in dry-run. */
  costWei: bigint;
  dryRun: boolean;
  /** Set in dry-run when a step could not be simulated because it needs an earlier step to have happened. */
  note?: string;
  /** For swaps: the swap's size in ETH, which the platform fee is a percentage of. */
  feeBaseWei?: bigint;
  /** For reward claims: what the claim paid out. */
  claimedUsdc?: bigint;
  claimedPoints?: bigint;
}

export interface Portfolio {
  eth: bigint;
  weth: bigint;
  usdc: bigint;
  usdcE: bigint;
  usdt0: bigint;
  /** WETH supplied on Tydro (aToken balance, grows with interest). */
  tydroWeth: bigint;
  /** USDC supplied on Tydro. */
  tydroUsdc: bigint;
}
