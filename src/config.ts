import 'dotenv/config';
import { z } from 'zod';
import { getAddress, parseEther } from 'viem';

const bool = z
  .string()
  .optional()
  .transform((v) => (v ?? '').toLowerCase() === 'true');

/** An amount of ETH written as a plain number, like 0.02. */
const ethAmount = z.string().trim().regex(/^\d+(\.\d{1,18})?$/, 'must be an amount of ETH like 0.02');

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  /**
   * A second Telegram bot, only for dip funds, in the same program: same users, wallets and records. Off when empty.
   * Its name doesn't start with DIP_ on purpose: those are ignored while DIP_ENABLED is off, and the people who use
   * this bot must still reach their funds then.
   */
  TELEGRAM_DIP_BOT_TOKEN: z.string().optional().transform((v) => (v ?? '').trim() || undefined),
  PRIVY_APP_ID: z.string().min(1),
  PRIVY_APP_SECRET: z.string().min(1),
  PRIVY_BOT_SIGNER_PRIVATE_KEY: z.string().min(1),
  PRIVY_BOT_KEY_QUORUM_ID: z.string().min(1),
  INK_RPC_URL: z.string().url().optional().or(z.literal('').transform(() => undefined)),
  DATABASE_PATH: z.string().default('./farm-bot.db'),
  /** Your Telegram user ID: receives database backups and may use /backup and /restore. */
  ADMIN_TELEGRAM_ID: z.coerce.number().int().positive().optional().or(z.literal('').transform(() => undefined)),
  /** How often the bot sends the admin a database backup. 0 turns automatic backups off. */
  BACKUP_EVERY_HOURS: z.coerce.number().min(0).default(6),
  DRY_RUN: bool,
  GAS_RESERVE_ETH: z.string().default('0.0005'),
  SWAP_SLIPPAGE_BPS: z.coerce.number().int().min(1).max(1000).default(100),
  SCHEDULER_TICK_SECONDS: z.coerce.number().int().min(10).default(300),
  FEE_ADDRESS: z
    .string()
    .optional()
    .transform((v) => (v ?? '').trim())
    .refine((v) => v === '' || /^0x[0-9a-fA-F]{40}$/.test(v), 'must be an Ethereum address (0x + 40 hex characters) or empty'),
  SWAP_FEE_PERCENT: z.coerce.number().min(0).max(5).default(0.1),
  REFERRAL_SHARE_PERCENT: z.coerce.number().min(0).max(100).default(30),
  /** Who may start a "Yield farming" position. Existing positions are always managed and can always be closed. */
  LP_ENABLED: z.enum(['off', 'admin', 'on']).default('off'),
  /** Platform share of the trading fees a position earns. Never taken from the deposit. */
  LP_FEE_PERCENT: z.coerce.number().min(0).max(20).default(10),
  LP_MIN_USD: z.coerce.number().positive().default(50),
  LP_MAX_USD: z.coerce.number().positive().default(500),
  /** Most that all users together may have deposited: the pool is small, and results drop as it fills up. */
  LP_TOTAL_USD: z.coerce.number().positive().default(25_000),
  /** How far the price may move from the middle of the range before the position stops earning. */
  LP_RANGE_PERCENT: z.coerce.number().min(3).max(50).default(15),
  /**
   * "Price protection" for Yield farming positions: a bet on Nado that pays when ETH falls. Who may switch it on.
   * Protections that are on are always looked after and can always be switched off.
   * Without this setting it is `admin`: nothing has to be set anywhere for the owner to try it. To open it to everyone
   * without a setting, change the default here to `on`.
   */
  HEDGE_ENABLED: z.enum(['off', 'admin', 'on']).default('admin'),
  /** The cushion the bet needs on Nado: this share of the position's value, taken from the user's free ETH, in percent. */
  HEDGE_MARGIN_PERCENT: z.coerce.number().min(10).max(100).default(25),
  /** When the cushion is worth less than this share of the bet, the bet is made smaller… */
  HEDGE_LOW_MARGIN_PERCENT: z.coerce.number().min(3).max(50).default(10),
  /** …until the cushion is this share of it again. The bet is never made bigger than that either. */
  HEDGE_RESTORE_MARGIN_PERCENT: z.coerce.number().min(5).max(100).default(20),
  /** How much worse than Nado's best price an order may be filled, in hundredths of a percent. */
  HEDGE_SLIPPAGE_BPS: z.coerce.number().int().min(1).max(500).default(30),
  /** Whose swaps may go through INKCOME's hook (its fee goes to the dip fund), and who sees the 🪝 screen. */
  HOOK_ENABLED: z.enum(['off', 'admin', 'on']).default('off'),
  /**
   * The dip fund: buys $INKCOME when its price dips and sells each purchase again after a big rise.
   * off: nothing happens. admin: the fund works and only the admin sees it. on: it works and every user can see it.
   * Without this setting it is `admin`. The fund only ever uses ETH that is sent to its own wallet, so this moves no user's money.
   */
  DIP_ENABLED: z.enum(['off', 'admin', 'on']).default('admin'),
  /** A dip: the price is at least this much under its average, in percent. */
  DIP_PERCENT: z.coerce.number().min(1).max(95).default(25),
  /** The average is taken over this many days. A coin needs this much price history before the fund trades it. */
  DIP_AVERAGE_DAYS: z.coerce.number().min(0.01).max(90).default(7),
  /** In a dip, each purchase spends this share of the fund's free ETH, in percent… */
  DIP_BUY_PERCENT: z.coerce.number().min(1).max(100).default(10),
  /** …but never more than this (a bigger purchase pays more in a small pool, and is worth attacking)… */
  DIP_MAX_BUY_ETH: ethAmount.default('0.1'),
  /** …and never less than this: below it, gas and pool fees eat the purchase. */
  DIP_MIN_BUY_ETH: ethAmount.default('0.002'),
  /** A purchase is sold again when the price is this much above what it was bought at, in percent (100 = double). */
  DIP_SELL_AT_PERCENT: z.coerce.number().min(5).max(10_000).default(100),
  /** At most one purchase or sale in this many minutes. */
  DIP_TRADE_EVERY_MINUTES: z.coerce.number().min(1).max(10_080).default(60),
  /**
   * The crash stop, for INKCOME's fund and as the start value of users' funds: in one fall, until the price is back at
   * its average, purchases take at most this share of the fund's ETH, in percent. 100 switches it off.
   */
  DIP_CRASH_STOP_PERCENT: z.coerce.number().min(10).max(100).default(50),
  /**
   * Users' own dip funds (stage 2). With DIP_ENABLED=admin only the admin can open one, with `on` everyone can.
   * Our fee: this share of the ETH of each purchase and sale of a user's fund, in percent. It is paid into INKCOME's
   * own fund, and referrers get their usual share of it.
   */
  DIP_FEE_PERCENT: z.coerce.number().min(0).max(5).default(0.5),
  /** The most ETH one fund may work with (its waiting ETH plus what its unsold purchases cost)… */
  DIP_MAX_FUND_ETH: ethAmount.default('1'),
  /** …and the least a fund can be opened with. */
  DIP_MIN_FUND_ETH: ethAmount.default('0.01'),
  /** How many funds one wallet may have open at a time. */
  DIP_MAX_FUNDS: z.coerce.number().int().min(1).max(20).default(3),
  /**
   * Extra wallets in the dip bot, only for dip funds: they never farm the airdrop. `admin`: only the admin can add one,
   * `on`: everyone who may open funds. Wallets that exist can always be used, also when this is `off`.
   */
  DIP_WALLETS: z.enum(['off', 'admin', 'on']).default('admin'),
  /** How many wallets one person may have, the first one included. */
  DIP_MAX_WALLETS: z.coerce.number().int().min(1).max(10).default(3),
  /** Before a fund opens, the bot buys the coin for this much and sells it straight back, to see that it can be sold. */
  DIP_TEST_TRADE_ETH: ethAmount.default('0.0005'),
});

export type Config = z.infer<typeof schema> & {
  gasReserveWei: bigint;
  /** Swap fee in parts per million (0.1% = 1000). 0 when fees are off. */
  swapFeePpm: bigint;
  feeAddress: `0x${string}` | null;
  dipMaxBuyWei: bigint;
  dipMinBuyWei: bigint;
  /** Fee on each trade of a user's dip fund, in parts per million (0.5% = 5000). */
  dipFeePpm: bigint;
  dipMaxFundWei: bigint;
  dipMinFundWei: bigint;
  dipTestTradeWei: bigint;
};

let cached: Config | undefined;

export function loadConfig(): Config {
  if (cached) return cached;
  // While the dip fund is off its numbers are not used, so a typo in one of them must not stop the whole bot.
  // It stops the start when the fund is switched on, which is when someone is looking.
  const dipOff = (process.env.DIP_ENABLED ?? '').trim() === 'off';
  // A setting that is there but empty counts as not there.
  const mayBeEmpty = (key: string) => key === 'DIP_ENABLED' || key === 'DIP_WALLETS' || key.startsWith('HEDGE_');
  const set = Object.entries(process.env).filter(([key, value]) => !mayBeEmpty(key) || (value ?? '').trim() !== '');
  const env = Object.fromEntries(dipOff ? set.filter(([key]) => !key.startsWith('DIP_') || key === 'DIP_ENABLED') : set);
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const missing = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid .env configuration:\n${missing}\nSee .env.example.`);
  }
  const c = parsed.data;
  const feeAddress = c.FEE_ADDRESS ? (getAddress(c.FEE_ADDRESS) as `0x${string}`) : null;
  const swapFeePpm = feeAddress ? BigInt(Math.round(c.SWAP_FEE_PERCENT * 10_000)) : 0n;
  if (!feeAddress && c.SWAP_FEE_PERCENT > 0) {
    console.warn('[config] FEE_ADDRESS is not set, so swap fees are OFF. Set it in .env to collect fees.');
  }
  const [dipMaxBuyWei, dipMinBuyWei] = [parseEther(c.DIP_MAX_BUY_ETH), parseEther(c.DIP_MIN_BUY_ETH)];
  if (dipMinBuyWei <= 0n || dipMaxBuyWei < dipMinBuyWei) throw new Error('Invalid .env configuration:\n  DIP_MIN_BUY_ETH must be more than 0 and not more than DIP_MAX_BUY_ETH.');
  const [dipMaxFundWei, dipMinFundWei, dipTestTradeWei] = [parseEther(c.DIP_MAX_FUND_ETH), parseEther(c.DIP_MIN_FUND_ETH), parseEther(c.DIP_TEST_TRADE_ETH)];
  if (dipTestTradeWei <= 0n) throw new Error('Invalid .env configuration:\n  DIP_TEST_TRADE_ETH must be more than 0.');
  // A fund must be able to pay for its test trade and still make one purchase.
  if (dipMinFundWei < dipTestTradeWei + dipMinBuyWei || dipMaxFundWei < dipMinFundWei) {
    throw new Error('Invalid .env configuration:\n  DIP_MIN_FUND_ETH must be at least DIP_TEST_TRADE_ETH plus DIP_MIN_BUY_ETH, and not more than DIP_MAX_FUND_ETH.');
  }
  if (c.HEDGE_RESTORE_MARGIN_PERCENT <= c.HEDGE_LOW_MARGIN_PERCENT) {
    throw new Error('Invalid .env configuration:\n  HEDGE_RESTORE_MARGIN_PERCENT must be more than HEDGE_LOW_MARGIN_PERCENT.');
  }
  const dipFeePpm = BigInt(Math.round(c.DIP_FEE_PERCENT * 10_000));
  cached = { ...c, gasReserveWei: parseEther(c.GAS_RESERVE_ETH), swapFeePpm, feeAddress, dipMaxBuyWei, dipMinBuyWei, dipFeePpm, dipMaxFundWei, dipMinFundWei, dipTestTradeWei };
  return cached;
}
