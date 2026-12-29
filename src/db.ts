import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Address } from 'viem';
import type { WatchedBalances } from './chain/balances.js';
import { DEFAULT_STRATEGY, type FarmState, type Strategy, type TxResult } from './farm/types.js';
import type { FundOptions } from './farm/dip.js';
import type { PoolKey } from './farm/v4.js';

/**
 * One wallet and everything the bot keeps about it. A person's first wallet is known by their Telegram ID. The extra
 * wallets a person can add for dip funds are rows of their own, with a made-up number below zero in place of that ID.
 * So whatever keeps two users apart (the lock, the balances, the ETH set aside for funds, the fees owed) keeps two
 * wallets of one person apart in the same way. Farming never runs on an extra wallet.
 */
export interface UserRow {
  /** The number everything about this wallet is stored under. Not for sending messages: that is `personTg`. */
  tgId: number;
  /** The Telegram ID of the person this wallet belongs to. The same as `tgId` for their first wallet. */
  personTg: number;
  /** 1 for the first wallet, then 2, 3 and so on. */
  walletNo: number;
  walletId: string;
  address: Address;
  strategy: Strategy;
  state: FarmState;
  active: boolean;
  createdAt: number;
  /** This user's own referral code, used in their invite link. */
  refCode: string;
  /** Telegram ID of the user who referred them, set once at signup. */
  referredBy: number | null;
  /** Platform fees owed but not yet paid (e.g. a fee payment failed). */
  feeOwedWei: bigint;
  /** When the user was told their balance is too low to farm. Null once there is enough ETH again. */
  lowAlertedAt: number | null;
}

/** Money earned on Tydro. Interest is in the supplied asset; rewards are USDC paid through Merkl. */
export type EarningKind = 'interest_eth' | 'interest_usdc' | 'reward_usdc';
export type Earnings = Record<EarningKind, bigint>;

/** A "Yield farming" position. One per user at a time; closed ones are kept as history. */
export interface LpRow {
  id: number;
  tgId: number;
  /** `open` is the resting state. The others mean a chain of transactions still has to finish. */
  step: 'opening' | 'open' | 'moving' | 'closing';
  /** Aero's position NFT. Null while the money is in the wallet between two positions. */
  tokenId: bigint | null;
  tickLower: number | null;
  tickUpper: number | null;
  /** ETH the user put in, and the ETH price in USDT0 at that moment: for comparing with just holding. */
  depositWei: bigint;
  entryPrice: number;
  /** WETH and USDT0 the wallet held before the current step. Only what is above this belongs to the position. */
  baseWeth: bigint;
  baseUsdt0: bigint;
  /** Fees in the position when it is about to be taken out, booked once that is done. */
  exitFeesWei: bigint;
  /** Our share of booked fees, still to be kept out of the next range and turned into ETH. */
  holdbackWei: bigint;
  /** All fees earned so far, before our share. */
  feesWei: bigint;
  moves: number;
  /** Since when the price has been outside the range. */
  outSince: number | null;
  /** Since when the position can't be found on-chain. It is only given up after a second look some minutes later. */
  missingSince: number | null;
  openedAt: number;
  closedAt: number | null;
  returnedWei: bigint | null;
}

/**
 * "Price protection" for a Yield farming position: a bet on Nado that ETH falls, which pays what the position loses
 * when it does. One per user at a time; closed ones are kept as history. What the bet looks like right now is always
 * read from Nado, never from here.
 */
export interface HedgeRow {
  id: number;
  tgId: number;
  /**
   * `funding`: the cushion is on its way to Nado. `open`: the bet follows the position. `closing`: the bet is being
   * ended. `withdrawing`: Nado was asked to send the cushion back and it hasn't arrived yet.
   */
  step: 'funding' | 'open' | 'closing' | 'withdrawing';
  /** ETH the user set aside as the cushion, and the USDT0 it became and that went to Nado. */
  marginWei: bigint;
  marginUsdt0: bigint;
  /** WETH and USDT0 the wallet held before the current step. Only what is above this belongs to the protection. */
  baseWeth: bigint;
  baseUsdt0: bigint;
  /**
   * What the bot's compartment on Nado was worth (in USDT0, 6 decimals; can be below zero) when this protection
   * started: money left there from before is not this protection's.
   */
  nadoBaseUsdt0: bigint;
  /**
   * When the deposit to Nado was handed to the network (it may still have failed: the wallet's USDT0 tells), and when
   * Nado was first seen to have counted it.
   */
  depositedAt: number | null;
  creditedAt: number | null;
  /**
   * USDT0 Nado was asked to send back, when, and Nado's count of this wallet's accepted requests just before: once
   * that count has gone up, Nado has taken the request.
   */
  expectUsdt0: bigint;
  requestedAt: number | null;
  requestNonce: number | null;
  /** How often the bet was made bigger or smaller. */
  trades: number;
  /** When the bet was last cut because the cushion had become thin. */
  reducedAt: number | null;
  /**
   * While starting: since when nothing of an interrupted start can be found (only given up after a second look some
   * minutes later). While ending: since when money is on Nado that Nado doesn't let out yet.
   */
  missingSince: number | null;
  /** Nado has refused the last withdrawal request itself; `missingSince` then says since when it has been refusing. */
  lateTold: boolean;
  /** Failed tries in a row at the current step: buying the bet back, or turning the returned USDT0 into ETH. */
  sellTries: number;
  openedAt: number;
  closedAt: number | null;
  returnedUsdt0: bigint | null;
}

/** One purchase of the dip tool. It stays open until it is sold again. */
export interface DipLot {
  id: number;
  /** Whose it is: `fund` for INKCOME's own fund. */
  owner: string;
  coin: string;
  /** Coins bought, in the coin's smallest unit. */
  coins: bigint;
  /** ETH paid for them, without gas. */
  costWei: bigint;
  /** ETH per whole coin at the purchase: it is sold when the price is far enough above this. */
  buyPrice: number;
  boughtAt: number;
  /** Null for coins that were found in the wallet without a purchase by the bot. */
  buyTx: string | null;
  soldAt: number | null;
  soldWei: bigint | null;
  sellTx: string | null;
}

/**
 * A user's own dip fund (stage 2): one coin, traded in the user's own wallet. The fund's ETH is a number in these
 * records, because the wallet's ETH is shared with airdrop farming; its coins are all coins of that kind in the wallet.
 */
export interface DipFundRow {
  id: number;
  tgId: number;
  /** The coin's name in the price memory: its address and its pool (`coinKey` in farm/dip.ts), or `inkcome`. */
  coin: string;
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
  pool: PoolKey;
  /** Which of the three styles the owner picked: it decides how deep a dip must be and when a purchase is sold. */
  preset: string;
  /** What its owner changed about the style's rule (`cleanOptions` in farm/dip.ts decides what counts). */
  options: FundOptions;
  /** ETH the fund may still spend. Airdrop farming and withdrawals leave this much in the wallet. */
  cashWei: bigint;
  /** All ETH the owner gave the fund, and took out of it again. */
  putInWei: bigint;
  takenOutWei: bigint;
  /** Our fee on its trades that is not paid yet, and what was paid so far. */
  feeOwedWei: bigint;
  feesPaidWei: bigint;
  /** What the test trade at the opening cost, gas included. */
  testCostWei: bigint;
  openedAt: number;
  closedAt: number | null;
  /** How it was closed: the coins were sold, or kept in the wallet. */
  closedHow: 'sold' | 'kept' | null;
}

/** The name of a user's fund in the purchases' records (`dip_lots.owner`). INKCOME's own fund is `fund`. */
export const dipOwner = (fundId: number) => `f${fundId}`;

export interface DipState {
  /** The wallet this owner's purchases are in. If the wallet ever differs, the records are not for it. */
  wallet: string | null;
  /** When a swap was last sent. Kept apart from the purchases, because a sent swap may never be seen to go through. */
  lastAttemptAt: number;
  /** Block of the wallet's latest transaction: an RPC server behind it gives out-of-date answers. */
  lastTxBlock: bigint;
  /**
   * A user's fund only: the ETH of a purchase that was handed to the network and not yet seen to go through. If coins
   * turn up that no purchase accounts for, they are that purchase. 0 when there is none.
   */
  pendingBuyWei: bigint;
}

/** What a fund remembers about the fall it is in. A fall ends when the price is back at its average. */
export interface DipFallMarks {
  /** When the price was last seen at its average or above. Only moved on when one of the others needs it. */
  since: number;
  /** When the stop-loss last sold. */
  stoppedAt: number;
  /** When the owner was last told that the crash stop holds the fund back. */
  toldAt: number;
}

/** The Telegram bots a person can use INKCOME through. Both work on the same wallet and the same records. */
export type Face = 'main' | 'dip';

export interface DipTotals {
  buys: number;
  spentWei: bigint;
  sells: number;
  /** What the sold purchases had cost, and what they brought. */
  soldCostWei: bigint;
  receivedWei: bigint;
}

export interface ActivityStats {
  txCount: number;
  gasWei: bigint;
  activeDays: number;
  /** Distinct actions that went through, e.g. "Uniswap: swap ETH -> USDC.e". */
  actions: string[];
}

export interface StoredBalances extends WatchedBalances {
  /** When the Tydro balances were stored, for working out interest since then. */
  tydroAt: number;
}

export interface ReferralStats {
  invited: number;
  earnedWei: bigint;
}

export interface RunRow {
  id: number;
  tgId: number;
  action: string;
  txHash: string | null;
  costWei: string;
  status: 'ok' | 'dry-run' | 'error';
  error: string | null;
  createdAt: number;
}

export class Db {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    const cols = this.db.prepare("SELECT name FROM pragma_table_info('users')").all() as { name: string }[];
    if (cols.some((c) => c.name === 'withdraw_to')) {
      throw new Error(`${path} is from the older bot version. Move it aside (e.g. rename it to farm-bot.v1-backup.db) and start again.`);
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS users (
        tg_id INTEGER PRIMARY KEY,
        wallet_id TEXT NOT NULL,
        address TEXT NOT NULL,
        strategy TEXT NOT NULL,
        state TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tg_id INTEGER NOT NULL,
        action TEXT NOT NULL,
        tx_hash TEXT,
        cost_wei TEXT NOT NULL DEFAULT '0',
        status TEXT NOT NULL,
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runs_by_user ON runs (tg_id, id DESC);
      CREATE TABLE IF NOT EXISTS fees (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payer_tg INTEGER NOT NULL,
        treasury_wei TEXT NOT NULL,
        referrer_tg INTEGER,
        referrer_wei TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS fees_by_referrer ON fees (referrer_tg);
      CREATE TABLE IF NOT EXISTS balances (
        tg_id INTEGER PRIMARY KEY,
        eth TEXT NOT NULL,
        usdc TEXT NOT NULL,
        a_weth TEXT NOT NULL,
        a_usdc TEXT NOT NULL,
        block TEXT NOT NULL,
        tydro_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS earnings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tg_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        amount TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS earnings_by_user ON earnings (tg_id, created_at);
      CREATE TABLE IF NOT EXISTS points (
        tg_id INTEGER NOT NULL,
        day TEXT NOT NULL,
        points REAL NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tg_id, day)
      );
      CREATE TABLE IF NOT EXISTS announced (
        id TEXT NOT NULL,
        tg_id INTEGER NOT NULL,
        PRIMARY KEY (id, tg_id)
      );
      CREATE TABLE IF NOT EXISTS lp_positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tg_id INTEGER NOT NULL,
        step TEXT NOT NULL,
        token_id TEXT,
        tick_lower INTEGER,
        tick_upper INTEGER,
        deposit_wei TEXT NOT NULL,
        entry_price REAL NOT NULL,
        base_weth TEXT NOT NULL,
        base_usdt0 TEXT NOT NULL,
        exit_fees_wei TEXT NOT NULL DEFAULT '0',
        holdback_wei TEXT NOT NULL DEFAULT '0',
        fees_wei TEXT NOT NULL DEFAULT '0',
        moves INTEGER NOT NULL DEFAULT 0,
        out_since INTEGER,
        missing_since INTEGER,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER,
        returned_wei TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS lp_one_per_user ON lp_positions (tg_id) WHERE closed_at IS NULL;
      CREATE TABLE IF NOT EXISTS lp_hedges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tg_id INTEGER NOT NULL,
        step TEXT NOT NULL,
        margin_wei TEXT NOT NULL,
        margin_usdt0 TEXT NOT NULL DEFAULT '0',
        base_weth TEXT NOT NULL,
        base_usdt0 TEXT NOT NULL,
        nado_base_usdt0 TEXT NOT NULL DEFAULT '0',
        deposited_at INTEGER,
        credited_at INTEGER,
        expect_usdt0 TEXT NOT NULL DEFAULT '0',
        requested_at INTEGER,
        request_nonce INTEGER,
        trades INTEGER NOT NULL DEFAULT 0,
        reduced_at INTEGER,
        missing_since INTEGER,
        late_told INTEGER NOT NULL DEFAULT 0,
        sell_tries INTEGER NOT NULL DEFAULT 0,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER,
        returned_usdt0 TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS hedge_one_per_user ON lp_hedges (tg_id) WHERE closed_at IS NULL;
      CREATE TABLE IF NOT EXISTS coin_prices (
        coin TEXT NOT NULL,
        at INTEGER NOT NULL,
        price REAL NOT NULL,
        PRIMARY KEY (coin, at)
      );
      CREATE TABLE IF NOT EXISTS dip_lots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner TEXT NOT NULL,
        coin TEXT NOT NULL,
        coins TEXT NOT NULL,
        cost_wei TEXT NOT NULL,
        buy_price REAL NOT NULL,
        bought_at INTEGER NOT NULL,
        buy_tx TEXT,
        sold_at INTEGER,
        sold_wei TEXT,
        sell_tx TEXT
      );
      CREATE INDEX IF NOT EXISTS dip_lots_open ON dip_lots (owner, coin, sold_at);
      CREATE TABLE IF NOT EXISTS dip_funds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tg_id INTEGER NOT NULL,
        coin TEXT NOT NULL,
        address TEXT NOT NULL,
        symbol TEXT NOT NULL,
        name TEXT NOT NULL,
        decimals INTEGER NOT NULL,
        pool TEXT NOT NULL,
        preset TEXT NOT NULL,
        cash_wei TEXT NOT NULL,
        put_in_wei TEXT NOT NULL,
        taken_out_wei TEXT NOT NULL DEFAULT '0',
        fee_owed_wei TEXT NOT NULL DEFAULT '0',
        fees_paid_wei TEXT NOT NULL DEFAULT '0',
        test_cost_wei TEXT NOT NULL DEFAULT '0',
        opened_at INTEGER NOT NULL,
        closed_at INTEGER,
        closed_how TEXT,
        options TEXT NOT NULL DEFAULT '{}'
      );
      CREATE UNIQUE INDEX IF NOT EXISTS dip_funds_one_per_address ON dip_funds (tg_id, address) WHERE closed_at IS NULL;
      CREATE TABLE IF NOT EXISTS dip_state (
        owner TEXT NOT NULL,
        coin TEXT NOT NULL,
        wallet TEXT,
        last_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_tx_block TEXT NOT NULL DEFAULT '0',
        PRIMARY KEY (owner, coin)
      );
    `);
    this.migrate();
  }

  /** Adds columns introduced after the first release, and gives existing users a referral code. */
  private migrate(): void {
    const cols = new Set((this.db.prepare("SELECT name FROM pragma_table_info('users')").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('ref_code')) this.db.exec('ALTER TABLE users ADD COLUMN ref_code TEXT');
    if (!cols.has('referred_by')) this.db.exec('ALTER TABLE users ADD COLUMN referred_by INTEGER');
    if (!cols.has('fee_owed_wei')) this.db.exec("ALTER TABLE users ADD COLUMN fee_owed_wei TEXT NOT NULL DEFAULT '0'");
    if (!cols.has('low_alerted_at')) this.db.exec('ALTER TABLE users ADD COLUMN low_alerted_at INTEGER');
    if (!cols.has('last_report_at')) {
      this.db.exec('ALTER TABLE users ADD COLUMN last_report_at INTEGER NOT NULL DEFAULT 0');
      // Existing users get their first weekly report a week from now, once there is a week of data.
      this.db.prepare('UPDATE users SET last_report_at = ?').run(Date.now());
    }
    const dipCols = new Set((this.db.prepare("SELECT name FROM pragma_table_info('dip_state')").all() as { name: string }[]).map((c) => c.name));
    if (!dipCols.has('pending_buy_wei')) this.db.exec("ALTER TABLE dip_state ADD COLUMN pending_buy_wei TEXT NOT NULL DEFAULT '0'");
    for (const col of ['fall_since', 'stopped_at', 'stop_told_at']) if (!dipCols.has(col)) this.db.exec(`ALTER TABLE dip_state ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
    const fundCols = new Set((this.db.prepare("SELECT name FROM pragma_table_info('dip_funds')").all() as { name: string }[]).map((c) => c.name));
    if (!fundCols.has('options')) this.db.exec("ALTER TABLE dip_funds ADD COLUMN options TEXT NOT NULL DEFAULT '{}'");
    // Everyone from before the second bot came through the main one.
    if (!cols.has('on_main')) this.db.exec('ALTER TABLE users ADD COLUMN on_main INTEGER NOT NULL DEFAULT 1');
    if (!cols.has('on_dip')) this.db.exec('ALTER TABLE users ADD COLUMN on_dip INTEGER NOT NULL DEFAULT 0');
    // Extra wallets: whose they are (null for a first wallet), their number, and which one a person picked in the dip bot.
    if (!cols.has('person_tg')) this.db.exec('ALTER TABLE users ADD COLUMN person_tg INTEGER');
    if (!cols.has('wallet_no')) this.db.exec('ALTER TABLE users ADD COLUMN wallet_no INTEGER NOT NULL DEFAULT 1');
    if (!cols.has('dip_wallet_no')) this.db.exec('ALTER TABLE users ADD COLUMN dip_wallet_no INTEGER NOT NULL DEFAULT 1');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_extra_wallets ON users (person_tg, wallet_no) WHERE person_tg IS NOT NULL');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_ref_code ON users (ref_code)');
    const missing = this.db.prepare('SELECT tg_id FROM users WHERE ref_code IS NULL').all() as { tg_id: number }[];
    for (const r of missing) this.db.prepare('UPDATE users SET ref_code = ? WHERE tg_id = ?').run(this.newRefCode(), r.tg_id);
  }

  private newRefCode(): string {
    for (;;) {
      const code = randomBytes(6).toString('base64url').replace(/[-_]/g, '').toLowerCase().slice(0, 8);
      if (code.length === 8 && !this.db.prepare('SELECT 1 FROM users WHERE ref_code = ?').get(code)) return code;
    }
  }

  private toUser(r: Record<string, unknown>): UserRow {
    return {
      tgId: Number(r.tg_id),
      personTg: Number(r.person_tg ?? r.tg_id),
      walletNo: Number(r.wallet_no),
      walletId: String(r.wallet_id),
      address: r.address as Address,
      strategy: parseStrategy(String(r.strategy)),
      state: JSON.parse(String(r.state)),
      active: Number(r.active) === 1,
      createdAt: Number(r.created_at),
      refCode: String(r.ref_code),
      referredBy: r.referred_by == null ? null : Number(r.referred_by),
      feeOwedWei: BigInt(String(r.fee_owed_wei ?? '0')),
      lowAlertedAt: r.low_alerted_at == null ? null : Number(r.low_alerted_at),
    };
  }

  /** People, not wallets. */
  userCount(): number {
    return Number((this.db.prepare('SELECT count(*) AS n FROM users WHERE person_tg IS NULL').get() as { n: number }).n);
  }

  /** Writes a consistent copy of the whole database to `path` (which must not exist yet). */
  snapshotTo(path: string): void {
    this.db.prepare('VACUUM INTO ?').run(path);
  }

  close(): void {
    this.db.close();
  }

  getUser(tgId: number): UserRow | null {
    const r = this.db.prepare('SELECT * FROM users WHERE tg_id = ?').get(tgId);
    return r ? this.toUser(r as Record<string, unknown>) : null;
  }

  /** The wallets that farm. Never an extra one: farming the airdrop with several wallets per person is what Ink filters out. */
  activeUsers(): UserRow[] {
    return this.db.prepare('SELECT * FROM users WHERE active = 1 AND person_tg IS NULL').all().map((r) => this.toUser(r as Record<string, unknown>));
  }

  /** Every wallet, the extra ones too. */
  allUsers(): UserRow[] {
    return this.db.prepare('SELECT * FROM users').all().map((r) => this.toUser(r as Record<string, unknown>));
  }

  insertUser(u: Omit<UserRow, 'createdAt' | 'refCode' | 'feeOwedWei' | 'lowAlertedAt' | 'personTg' | 'walletNo'>, face: Face = 'main'): void {
    this.db
      .prepare(
        `INSERT INTO users (tg_id, wallet_id, address, strategy, state, active, created_at, ref_code, referred_by, fee_owed_wei, last_report_at, on_main, on_dip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '0', ?, ?, ?)`,
      )
      .run(u.tgId, u.walletId, u.address, JSON.stringify(u.strategy), JSON.stringify(u.state), u.active ? 1 : 0, Date.now(),
        this.newRefCode(), u.referredBy, Date.now(), face === 'main' ? 1 : 0, face === 'dip' ? 1 : 0);
  }

  // ---------- Extra wallets ----------

  /** Whose wallet this is: a Telegram ID. Someone the bot doesn't know is themselves. */
  personOf(tgId: number): number {
    const r = this.db.prepare('SELECT person_tg FROM users WHERE tg_id = ?').get(tgId) as { person_tg: number | null } | undefined;
    return r?.person_tg == null ? tgId : Number(r.person_tg);
  }

  /** All wallets of one person, the first one first. */
  walletsOf(personTg: number): UserRow[] {
    return this.db.prepare('SELECT * FROM users WHERE (tg_id = ? AND person_tg IS NULL) OR person_tg = ? ORDER BY wallet_no').all(personTg, personTg).map((r) => this.toUser(r as Record<string, unknown>));
  }

  walletOf(personTg: number, walletNo: number): UserRow | null {
    return this.walletsOf(personTg).find((w) => w.walletNo === walletNo) ?? null;
  }

  /** The wallet of this person that a fund trades in, or null when the fund is someone else's. */
  walletOfFund(personTg: number, fundId: number): UserRow | null {
    const f = this.getDipFund(fundId);
    const w = f && this.getUser(f.tgId);
    return w && w.personTg === personTg ? w : null;
  }

  /** Adds a wallet for someone who has one already. Whoever invited them is paid from this wallet's fees too. */
  addWallet(personTg: number, w: { walletNo: number; walletId: string; address: Address }): UserRow {
    const first = this.getUser(personTg);
    if (!first || first.personTg !== personTg) throw new Error('An extra wallet needs a person with a first one.');
    // Two records for one address would spend the same money twice.
    if (this.allUsers().some((u) => u.address.toLowerCase() === w.address.toLowerCase())) throw new Error('This wallet is in use already.');
    const lowest = Number((this.db.prepare('SELECT MIN(tg_id) AS n FROM users').get() as { n: number }).n);
    const id = Math.min(lowest, 0) - 1;
    this.db
      .prepare(
        `INSERT INTO users (tg_id, wallet_id, address, strategy, state, active, created_at, ref_code, referred_by, fee_owed_wei, last_report_at, on_main, on_dip, person_tg, wallet_no)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, '0', ?, 0, 0, ?, ?)`,
      )
      .run(id, w.walletId, w.address, JSON.stringify(first.strategy), JSON.stringify({ lastSwapAt: null, lastTydroAt: null }), Date.now(), this.newRefCode(), first.referredBy, Date.now(), personTg, w.walletNo);
    return this.getUser(id)!;
  }

  /** The wallet this person picked in the dip bot. */
  pickedWallet(personTg: number): UserRow | null {
    const r = this.db.prepare('SELECT dip_wallet_no FROM users WHERE tg_id = ?').get(personTg) as { dip_wallet_no: number } | undefined;
    return r ? (this.walletOf(personTg, Number(r.dip_wallet_no)) ?? this.getUser(personTg)) : null;
  }

  pickWallet(personTg: number, walletNo: number): void {
    this.db.prepare('UPDATE users SET dip_wallet_no = ? WHERE tg_id = ?').run(walletNo, personTg);
  }

  /** Whether this user has written to this bot. A bot can only send messages to people who have. */
  isOn(tgId: number, face: Face): boolean {
    const r = this.db.prepare('SELECT on_main, on_dip FROM users WHERE tg_id = ?').get(this.personOf(tgId)) as { on_main: number; on_dip: number } | undefined;
    return r !== undefined && Number(face === 'main' ? r.on_main : r.on_dip) === 1;
  }

  /** Remembers that this user has written to this bot. */
  markOn(tgId: number, face: Face): void {
    this.db.prepare(`UPDATE users SET ${face === 'main' ? 'on_main' : 'on_dip'} = 1 WHERE tg_id = ?`).run(tgId);
  }

  getUserByRefCode(code: string): UserRow | null {
    const r = this.db.prepare('SELECT * FROM users WHERE ref_code = ? AND person_tg IS NULL').get(code.toLowerCase());
    return r ? this.toUser(r as Record<string, unknown>) : null;
  }

  addFeeOwed(tgId: number, wei: bigint): void {
    const u = this.getUser(tgId);
    if (!u) return;
    this.db.prepare('UPDATE users SET fee_owed_wei = ? WHERE tg_id = ?').run((u.feeOwedWei + wei).toString(), tgId);
  }

  /** Records a fee payment and reduces what the payer owes by the amount paid. */
  recordFeePaid(payerTg: number, toTreasury: bigint, referrerTg: number | null, toReferrer: bigint): void {
    const u = this.getUser(payerTg);
    if (!u) return;
    const paid = toTreasury + toReferrer;
    const owed = u.feeOwedWei > paid ? u.feeOwedWei - paid : 0n;
    this.db.prepare('UPDATE users SET fee_owed_wei = ? WHERE tg_id = ?').run(owed.toString(), payerTg);
    this.db
      .prepare('INSERT INTO fees (payer_tg, treasury_wei, referrer_tg, referrer_wei, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(payerTg, toTreasury.toString(), referrerTg, toReferrer.toString(), Date.now());
  }

  referralStats(tgId: number): ReferralStats {
    const invited = Number((this.db.prepare('SELECT count(*) AS n FROM users WHERE referred_by = ? AND person_tg IS NULL').get(tgId) as { n: number }).n);
    const rows = this.db.prepare('SELECT referrer_wei FROM fees WHERE referrer_tg = ?').all(tgId) as { referrer_wei: string }[];
    return { invited, earnedWei: rows.reduce((a, r) => a + BigInt(r.referrer_wei), 0n) };
  }

  setStrategy(tgId: number, s: Strategy): void {
    this.db.prepare('UPDATE users SET strategy = ? WHERE tg_id = ?').run(JSON.stringify(s), tgId);
  }

  setState(tgId: number, s: FarmState): void {
    this.db.prepare('UPDATE users SET state = ? WHERE tg_id = ?').run(JSON.stringify(s), tgId);
  }

  /** Starts or stops airdrop farming. An extra wallet never farms, whoever asks. */
  setActive(tgId: number, active: boolean): void {
    this.db.prepare(`UPDATE users SET active = ? WHERE tg_id = ?${active ? ' AND person_tg IS NULL' : ''}`).run(active ? 1 : 0, tgId);
  }

  logResults(tgId: number, results: TxResult[]): void {
    const stmt = this.db.prepare('INSERT INTO runs (tg_id, action, tx_hash, cost_wei, status, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const r of results) {
      stmt.run(tgId, r.action, r.hash ?? null, r.costWei.toString(), r.dryRun ? 'dry-run' : 'ok', Date.now());
      if (r.hash && r.claimedUsdc) this.addEarning(tgId, 'reward_usdc', r.claimedUsdc);
    }
  }

  logError(tgId: number, action: string, error: string): void {
    this.db
      .prepare('INSERT INTO runs (tg_id, action, status, error, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(tgId, action, 'error', error.slice(0, 500), Date.now());
  }

  recentRuns(tgId: number, limit = 10): RunRow[] {
    return this.db
      .prepare('SELECT * FROM runs WHERE tg_id = ? ORDER BY id DESC LIMIT ?')
      .all(tgId, limit)
      .map((r) => {
        const x = r as Record<string, unknown>;
        return {
          id: Number(x.id), tgId: Number(x.tg_id), action: String(x.action), txHash: (x.tx_hash as string) ?? null,
          costWei: String(x.cost_wei), status: x.status as RunRow['status'], error: (x.error as string) ?? null,
          createdAt: Number(x.created_at),
        };
      });
  }

  // ---------- Yield farming ----------

  private toLp(r: Record<string, unknown>): LpRow {
    const big = (v: unknown) => BigInt(String(v));
    const num = (v: unknown) => (v == null ? null : Number(v));
    return {
      id: Number(r.id), tgId: Number(r.tg_id), step: r.step as LpRow['step'], tokenId: r.token_id == null ? null : big(r.token_id),
      tickLower: num(r.tick_lower), tickUpper: num(r.tick_upper), depositWei: big(r.deposit_wei), entryPrice: Number(r.entry_price),
      baseWeth: big(r.base_weth), baseUsdt0: big(r.base_usdt0), exitFeesWei: big(r.exit_fees_wei), holdbackWei: big(r.holdback_wei),
      feesWei: big(r.fees_wei), moves: Number(r.moves), outSince: num(r.out_since), missingSince: num(r.missing_since), openedAt: Number(r.opened_at), closedAt: num(r.closed_at),
      returnedWei: r.returned_wei == null ? null : big(r.returned_wei),
    };
  }

  /** Starts a position record. Throws if the user already has one that isn't closed. */
  createLp(p: Pick<LpRow, 'tgId' | 'depositWei' | 'entryPrice' | 'baseWeth' | 'baseUsdt0'>): number {
    const r = this.db
      .prepare("INSERT INTO lp_positions (tg_id, step, deposit_wei, entry_price, base_weth, base_usdt0, opened_at) VALUES (?, 'opening', ?, ?, ?, ?, ?)")
      .run(p.tgId, p.depositWei.toString(), p.entryPrice, p.baseWeth.toString(), p.baseUsdt0.toString(), Date.now());
    return Number(r.lastInsertRowid);
  }

  getLp(id: number): LpRow | null {
    const r = this.db.prepare('SELECT * FROM lp_positions WHERE id = ?').get(id);
    return r ? this.toLp(r as Record<string, unknown>) : null;
  }

  /** The user's position that isn't closed, if any. */
  currentLp(tgId: number): LpRow | null {
    const r = this.db.prepare('SELECT * FROM lp_positions WHERE tg_id = ? AND closed_at IS NULL').get(tgId);
    return r ? this.toLp(r as Record<string, unknown>) : null;
  }

  currentLps(): LpRow[] {
    return this.db.prepare('SELECT * FROM lp_positions WHERE closed_at IS NULL ORDER BY id').all().map((r) => this.toLp(r as Record<string, unknown>));
  }

  updateLp(id: number, patch: Partial<Omit<LpRow, 'id' | 'tgId' | 'openedAt'>>): void {
    const columns: Record<string, string> = {
      step: 'step', tokenId: 'token_id', tickLower: 'tick_lower', tickUpper: 'tick_upper', depositWei: 'deposit_wei', entryPrice: 'entry_price',
      baseWeth: 'base_weth', baseUsdt0: 'base_usdt0', exitFeesWei: 'exit_fees_wei', holdbackWei: 'holdback_wei', feesWei: 'fees_wei',
      moves: 'moves', outSince: 'out_since', missingSince: 'missing_since', closedAt: 'closed_at', returnedWei: 'returned_wei',
    };
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    this.db
      .prepare(`UPDATE lp_positions SET ${entries.map(([k]) => `${columns[k]} = ?`).join(', ')} WHERE id = ?`)
      .run(...entries.map(([, v]) => (typeof v === 'bigint' ? v.toString() : v)), id);
  }

  /** Writes down that a position was taken out: its fees are counted, and our share is owed. All or nothing. */
  bookLpExit(id: number, feePpm: bigint): void {
    const p = this.getLp(id);
    if (!p || p.tokenId === null) return;
    const share = (p.exitFeesWei * feePpm) / 1_000_000n;
    this.db.exec('BEGIN');
    try {
      this.updateLp(id, {
        tokenId: null, tickLower: null, tickUpper: null, exitFeesWei: 0n, feesWei: p.feesWei + p.exitFeesWei,
        holdbackWei: p.step === 'moving' ? share : 0n,
      });
      this.addFeeOwed(p.tgId, share);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------- Price protection ----------

  private toHedge(r: Record<string, unknown>): HedgeRow {
    const big = (v: unknown) => BigInt(String(v));
    const num = (v: unknown) => (v == null ? null : Number(v));
    return {
      id: Number(r.id), tgId: Number(r.tg_id), step: r.step as HedgeRow['step'], marginWei: big(r.margin_wei), marginUsdt0: big(r.margin_usdt0),
      baseWeth: big(r.base_weth), baseUsdt0: big(r.base_usdt0), nadoBaseUsdt0: big(r.nado_base_usdt0), depositedAt: num(r.deposited_at), creditedAt: num(r.credited_at), expectUsdt0: big(r.expect_usdt0),
      requestedAt: num(r.requested_at), requestNonce: num(r.request_nonce), trades: Number(r.trades), reducedAt: num(r.reduced_at), missingSince: num(r.missing_since),
      lateTold: Number(r.late_told) === 1, sellTries: Number(r.sell_tries), openedAt: Number(r.opened_at), closedAt: num(r.closed_at),
      returnedUsdt0: r.returned_usdt0 == null ? null : big(r.returned_usdt0),
    };
  }

  /** Starts a protection record. Throws if the user already has one that isn't closed. */
  createHedge(p: Pick<HedgeRow, 'tgId' | 'marginWei' | 'baseWeth' | 'baseUsdt0'> & { nadoBaseUsdt0?: bigint }): number {
    const r = this.db
      .prepare("INSERT INTO lp_hedges (tg_id, step, margin_wei, base_weth, base_usdt0, nado_base_usdt0, opened_at) VALUES (?, 'funding', ?, ?, ?, ?, ?)")
      .run(p.tgId, p.marginWei.toString(), p.baseWeth.toString(), p.baseUsdt0.toString(), (p.nadoBaseUsdt0 ?? 0n).toString(), Date.now());
    return Number(r.lastInsertRowid);
  }

  getHedge(id: number): HedgeRow | null {
    const r = this.db.prepare('SELECT * FROM lp_hedges WHERE id = ?').get(id);
    return r ? this.toHedge(r as Record<string, unknown>) : null;
  }

  /** The user's protection that isn't closed, if any. */
  currentHedge(tgId: number): HedgeRow | null {
    const r = this.db.prepare('SELECT * FROM lp_hedges WHERE tg_id = ? AND closed_at IS NULL').get(tgId);
    return r ? this.toHedge(r as Record<string, unknown>) : null;
  }

  currentHedges(): HedgeRow[] {
    return this.db.prepare('SELECT * FROM lp_hedges WHERE closed_at IS NULL ORDER BY id').all().map((r) => this.toHedge(r as Record<string, unknown>));
  }

  updateHedge(id: number, patch: Partial<Omit<HedgeRow, 'id' | 'tgId' | 'openedAt'>>): void {
    const columns: Record<string, string> = {
      step: 'step', marginWei: 'margin_wei', marginUsdt0: 'margin_usdt0', baseWeth: 'base_weth', baseUsdt0: 'base_usdt0', nadoBaseUsdt0: 'nado_base_usdt0', depositedAt: 'deposited_at', creditedAt: 'credited_at',
      expectUsdt0: 'expect_usdt0', requestedAt: 'requested_at', requestNonce: 'request_nonce', trades: 'trades', reducedAt: 'reduced_at', missingSince: 'missing_since',
      lateTold: 'late_told', sellTries: 'sell_tries', closedAt: 'closed_at', returnedUsdt0: 'returned_usdt0',
    };
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    this.db
      .prepare(`UPDATE lp_hedges SET ${entries.map(([k]) => `${columns[k]} = ?`).join(', ')} WHERE id = ?`)
      .run(...entries.map(([, v]) => (typeof v === 'bigint' ? v.toString() : typeof v === 'boolean' ? (v ? 1 : 0) : v)), id);
  }

  // ---------- Alerts, points and weekly reports ----------

  setLowAlerted(tgId: number, at: number | null): void {
    this.db.prepare('UPDATE users SET low_alerted_at = ? WHERE tg_id = ?').run(at, tgId);
  }

  getBalances(tgId: number): StoredBalances | null {
    const r = this.db.prepare('SELECT * FROM balances WHERE tg_id = ?').get(tgId) as Record<string, string | number> | undefined;
    if (!r) return null;
    return {
      eth: BigInt(r.eth), usdc: BigInt(r.usdc), aWeth: BigInt(r.a_weth), aUsdc: BigInt(r.a_usdc),
      block: BigInt(r.block), tydroAt: Number(r.tydro_at),
    };
  }

  setBalances(tgId: number, b: StoredBalances): void {
    this.db
      .prepare('INSERT OR REPLACE INTO balances (tg_id, eth, usdc, a_weth, a_usdc, block, tydro_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(tgId, b.eth.toString(), b.usdc.toString(), b.aWeth.toString(), b.aUsdc.toString(), b.block.toString(), b.tydroAt);
  }

  clearBalances(tgId: number): void {
    this.db.prepare('DELETE FROM balances WHERE tg_id = ?').run(tgId);
  }

  addEarning(tgId: number, kind: EarningKind, amount: bigint, at = Date.now()): void {
    if (amount <= 0n) return;
    this.db.prepare('INSERT INTO earnings (tg_id, kind, amount, created_at) VALUES (?, ?, ?, ?)').run(tgId, kind, amount.toString(), at);
  }

  earningsSince(tgId: number, since: number): Earnings {
    const out: Earnings = { interest_eth: 0n, interest_usdc: 0n, reward_usdc: 0n };
    const rows = this.db.prepare('SELECT kind, amount FROM earnings WHERE tg_id = ? AND created_at >= ?').all(tgId, since) as { kind: EarningKind; amount: string }[];
    for (const r of rows) out[r.kind] += BigInt(r.amount);
    return out;
  }

  /** Remembers a wallet's points, one value per day (the latest wins). */
  savePoints(tgId: number, points: number, at = Date.now()): void {
    this.db
      .prepare('INSERT OR REPLACE INTO points (tg_id, day, points, created_at) VALUES (?, ?, ?, ?)')
      .run(tgId, new Date(at).toISOString().slice(0, 10), points, at);
  }

  /** The points to compare against for "since": the last value before that time, or the oldest one we have. */
  pointsBefore(tgId: number, since: number): { points: number; at: number } | null {
    const r =
      this.db.prepare('SELECT points, created_at FROM points WHERE tg_id = ? AND created_at <= ? ORDER BY created_at DESC LIMIT 1').get(tgId, since) ??
      this.db.prepare('SELECT points, created_at FROM points WHERE tg_id = ? ORDER BY created_at LIMIT 1').get(tgId);
    return r ? { points: Number((r as { points: number }).points), at: Number((r as { created_at: number }).created_at) } : null;
  }

  activitySince(tgId: number, since: number): ActivityStats {
    const rows = this.db
      .prepare("SELECT action, cost_wei, created_at FROM runs WHERE tg_id = ? AND status = 'ok' AND created_at >= ?")
      .all(tgId, since) as { action: string; cost_wei: string; created_at: number }[];
    return {
      txCount: rows.length,
      gasWei: rows.reduce((a, r) => a + BigInt(r.cost_wei), 0n),
      activeDays: new Set(rows.map((r) => new Date(Number(r.created_at)).toISOString().slice(0, 10))).size,
      actions: [...new Set(rows.map((r) => r.action))],
    };
  }

  /** Farming users whose last weekly report (or sign-up) was at or before `cutoff`. */
  reportsDue(cutoff: number, limit: number): UserRow[] {
    return this.db
      .prepare('SELECT * FROM users WHERE active = 1 AND person_tg IS NULL AND last_report_at <= ? ORDER BY last_report_at LIMIT ?')
      .all(cutoff, limit)
      .map((r) => this.toUser(r as Record<string, unknown>));
  }

  setLastReport(tgId: number, at: number): void {
    this.db.prepare('UPDATE users SET last_report_at = ? WHERE tg_id = ?').run(at, tgId);
  }

  /** Users who haven't been sent this announcement yet. */
  notAnnounced(id: string): number[] {
    const rows = this.db.prepare('SELECT tg_id FROM users WHERE on_main = 1 AND tg_id NOT IN (SELECT tg_id FROM announced WHERE id = ?) ORDER BY created_at').all(id);
    return (rows as { tg_id: number }[]).map((r) => Number(r.tg_id));
  }

  markAnnounced(id: string, tgId: number): void {
    this.db.prepare('INSERT OR IGNORE INTO announced (id, tg_id) VALUES (?, ?)').run(id, tgId);
  }

  unmarkAnnounced(id: string, tgId: number): void {
    this.db.prepare('DELETE FROM announced WHERE id = ? AND tg_id = ?').run(id, tgId);
  }

  // ---------- Dip tool ----------

  /** Notes a coin's price (ETH per whole coin) at a time. A second note for the same moment replaces the first. */
  savePrice(coin: string, at: number, price: number): void {
    this.db.prepare('INSERT OR REPLACE INTO coin_prices (coin, at, price) VALUES (?, ?, ?)').run(coin, at, price);
  }

  /** The noted prices from `since` on, oldest first. */
  pricesSince(coin: string, since: number): { at: number; price: number }[] {
    const rows = this.db.prepare('SELECT at, price FROM coin_prices WHERE coin = ? AND at >= ? ORDER BY at').all(coin, since);
    return (rows as { at: number; price: number }[]).map((r) => ({ at: Number(r.at), price: Number(r.price) }));
  }

  /** When the oldest noted price is from, or null without any. */
  oldestPriceAt(coin: string): number | null {
    const r = this.db.prepare('SELECT MIN(at) AS at FROM coin_prices WHERE coin = ?').get(coin) as { at: number | null };
    return r.at == null ? null : Number(r.at);
  }

  prunePrices(before: number): void {
    this.db.prepare('DELETE FROM coin_prices WHERE at < ?').run(before);
  }

  private toDipLot(r: Record<string, unknown>): DipLot {
    return {
      id: Number(r.id), owner: String(r.owner), coin: String(r.coin), coins: BigInt(String(r.coins)), costWei: BigInt(String(r.cost_wei)),
      buyPrice: Number(r.buy_price), boughtAt: Number(r.bought_at), buyTx: (r.buy_tx as string) ?? null,
      soldAt: r.sold_at == null ? null : Number(r.sold_at), soldWei: r.sold_wei == null ? null : BigInt(String(r.sold_wei)), sellTx: (r.sell_tx as string) ?? null,
    };
  }

  addDipLot(l: Pick<DipLot, 'owner' | 'coin' | 'coins' | 'costWei' | 'buyPrice' | 'boughtAt' | 'buyTx'>): number {
    const r = this.db
      .prepare('INSERT INTO dip_lots (owner, coin, coins, cost_wei, buy_price, bought_at, buy_tx) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(l.owner, l.coin, l.coins.toString(), l.costWei.toString(), l.buyPrice, l.boughtAt, l.buyTx);
    return Number(r.lastInsertRowid);
  }

  /** Purchases that have not been sold yet, oldest first. */
  openDipLots(owner: string, coin: string): DipLot[] {
    return this.db.prepare('SELECT * FROM dip_lots WHERE owner = ? AND coin = ? AND sold_at IS NULL ORDER BY id').all(owner, coin).map((r) => this.toDipLot(r as Record<string, unknown>));
  }

  closeDipLot(id: number, soldWei: bigint, soldAt: number, sellTx: string | null): void {
    this.db.prepare('UPDATE dip_lots SET sold_at = ?, sold_wei = ?, sell_tx = ? WHERE id = ? AND sold_at IS NULL').run(soldAt, soldWei.toString(), sellTx, id);
  }

  /**
   * Changes an open purchase's size: smaller when part of its coins turned out to be gone from the wallet, bigger when
   * more coins were found that no purchase accounts for.
   */
  resizeDipLot(id: number, coins: bigint, costWei: bigint, buyPrice: number): void {
    this.db.prepare('UPDATE dip_lots SET coins = ?, cost_wei = ?, buy_price = ? WHERE id = ? AND sold_at IS NULL').run(coins.toString(), costWei.toString(), buyPrice, id);
  }

  /** What the dip tool has to remember about one owner's trading that is not a purchase. */
  dipState(owner: string, coin: string): DipState {
    const r = this.db.prepare('SELECT * FROM dip_state WHERE owner = ? AND coin = ?').get(owner, coin) as Record<string, unknown> | undefined;
    return {
      wallet: (r?.wallet as string) ?? null, lastAttemptAt: Number(r?.last_attempt_at ?? 0), lastTxBlock: BigInt(String(r?.last_tx_block ?? '0')),
      pendingBuyWei: BigInt(String(r?.pending_buy_wei ?? '0')),
    };
  }

  setDipState(owner: string, coin: string, patch: Partial<DipState>): void {
    const next = { ...this.dipState(owner, coin), ...patch };
    this.db
      .prepare(
        `INSERT INTO dip_state (owner, coin, wallet, last_attempt_at, last_tx_block, pending_buy_wei) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner, coin) DO UPDATE SET wallet = excluded.wallet, last_attempt_at = excluded.last_attempt_at, last_tx_block = excluded.last_tx_block, pending_buy_wei = excluded.pending_buy_wei`,
      )
      .run(owner, coin, next.wallet, next.lastAttemptAt, next.lastTxBlock.toString(), next.pendingBuyWei.toString());
  }

  dipFallMarks(owner: string, coin: string): DipFallMarks {
    const r = this.db.prepare('SELECT fall_since, stopped_at, stop_told_at FROM dip_state WHERE owner = ? AND coin = ?').get(owner, coin) as Record<string, unknown> | undefined;
    return { since: Number(r?.fall_since ?? 0), stoppedAt: Number(r?.stopped_at ?? 0), toldAt: Number(r?.stop_told_at ?? 0) };
  }

  setDipFallMarks(owner: string, coin: string, patch: Partial<DipFallMarks>): void {
    const next = { ...this.dipFallMarks(owner, coin), ...patch };
    this.db
      .prepare(
        `INSERT INTO dip_state (owner, coin, fall_since, stopped_at, stop_told_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (owner, coin) DO UPDATE SET fall_since = excluded.fall_since, stopped_at = excluded.stopped_at, stop_told_at = excluded.stop_told_at`,
      )
      .run(owner, coin, next.since, next.stoppedAt, next.toldAt);
  }

  /**
   * When the bot last bought or sold, or tried to: a swap that was sent counts from the moment it was sent, also when
   * the bot never saw it go through. Coins that were only found in the wallet, and purchases that were written off,
   * don't count.
   */
  lastDipTradeAt(owner: string, coin: string): number {
    const rows = this.db.prepare('SELECT * FROM dip_lots WHERE owner = ? AND coin = ?').all(owner, coin).map((r) => this.toDipLot(r as Record<string, unknown>));
    return rows.reduce((last, l) => Math.max(last, l.buyTx !== null ? l.boughtAt : 0, l.sellTx !== null ? (l.soldAt ?? 0) : 0), this.dipState(owner, coin).lastAttemptAt);
  }

  dipTotals(owner: string, coin: string): DipTotals {
    const rows = this.db.prepare('SELECT * FROM dip_lots WHERE owner = ? AND coin = ?').all(owner, coin).map((r) => this.toDipLot(r as Record<string, unknown>));
    const bought = rows.filter((l) => l.buyTx !== null);
    const sold = rows.filter((l) => l.soldAt !== null && l.sellTx !== null); // without a sale's transaction it was written off, not sold
    return {
      buys: bought.length,
      spentWei: bought.reduce((a, l) => a + l.costWei, 0n),
      sells: sold.length,
      soldCostWei: sold.reduce((a, l) => a + l.costWei, 0n),
      receivedWei: sold.reduce((a, l) => a + (l.soldWei ?? 0n), 0n),
    };
  }

  // ---------- Users' own dip funds ----------

  private toDipFund(r: Record<string, unknown>): DipFundRow {
    const big = (v: unknown) => BigInt(String(v));
    return {
      id: Number(r.id), tgId: Number(r.tg_id), coin: String(r.coin), address: r.address as Address, symbol: String(r.symbol), name: String(r.name),
      decimals: Number(r.decimals), pool: JSON.parse(String(r.pool)) as PoolKey, preset: String(r.preset), cashWei: big(r.cash_wei), putInWei: big(r.put_in_wei),
      takenOutWei: big(r.taken_out_wei), feeOwedWei: big(r.fee_owed_wei), feesPaidWei: big(r.fees_paid_wei), testCostWei: big(r.test_cost_wei),
      openedAt: Number(r.opened_at), closedAt: r.closed_at == null ? null : Number(r.closed_at), closedHow: (r.closed_how as DipFundRow['closedHow']) ?? null,
      options: parseOptions(String(r.options ?? '{}')),
    };
  }

  /** Starts a fund. Throws if this user already has an open fund for this coin. */
  createDipFund(f: Pick<DipFundRow, 'tgId' | 'coin' | 'address' | 'symbol' | 'name' | 'decimals' | 'pool' | 'preset' | 'cashWei' | 'putInWei' | 'testCostWei' | 'openedAt'> & { options?: FundOptions }): number {
    const r = this.db
      .prepare('INSERT INTO dip_funds (tg_id, coin, address, symbol, name, decimals, pool, preset, cash_wei, put_in_wei, test_cost_wei, opened_at, options) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(f.tgId, f.coin, f.address, f.symbol, f.name, f.decimals, JSON.stringify(f.pool), f.preset, f.cashWei.toString(), f.putInWei.toString(), f.testCostWei.toString(), f.openedAt, JSON.stringify(f.options ?? {}));
    return Number(r.lastInsertRowid);
  }

  getDipFund(id: number): DipFundRow | null {
    const r = this.db.prepare('SELECT * FROM dip_funds WHERE id = ?').get(id);
    return r ? this.toDipFund(r as Record<string, unknown>) : null;
  }

  /** The funds that are not closed: one user's, or everyone's. Oldest first. */
  openDipFunds(tgId?: number): DipFundRow[] {
    const rows = tgId === undefined
      ? this.db.prepare('SELECT * FROM dip_funds WHERE closed_at IS NULL ORDER BY id').all()
      : this.db.prepare('SELECT * FROM dip_funds WHERE closed_at IS NULL AND tg_id = ? ORDER BY id').all(tgId);
    return rows.map((r) => this.toDipFund(r as Record<string, unknown>));
  }

  updateDipFund(id: number, patch: Partial<Pick<DipFundRow, 'preset' | 'options' | 'cashWei' | 'putInWei' | 'takenOutWei' | 'feeOwedWei' | 'feesPaidWei' | 'closedAt' | 'closedHow'>>): void {
    const columns: Record<string, string> = {
      preset: 'preset', options: 'options', cashWei: 'cash_wei', putInWei: 'put_in_wei', takenOutWei: 'taken_out_wei', feeOwedWei: 'fee_owed_wei', feesPaidWei: 'fees_paid_wei',
      closedAt: 'closed_at', closedHow: 'closed_how',
    };
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    this.db
      .prepare(`UPDATE dip_funds SET ${entries.map(([k]) => `${columns[k]} = ?`).join(', ')} WHERE id = ?`)
      .run(...entries.map(([, v]) => (typeof v === 'bigint' ? v.toString() : v !== null && typeof v === 'object' ? JSON.stringify(v) : v)), id);
  }

  /**
   * Adds to a fund's waiting ETH, or takes from it (a negative amount). It never goes below zero: the fund's ETH is
   * only a number, and a number below zero would let airdrop farming use ETH that isn't there.
   */
  addDipCash(id: number, wei: bigint): void {
    const f = this.getDipFund(id);
    if (!f) return;
    const next = f.cashWei + wei;
    this.updateDipFund(id, { cashWei: next > 0n ? next : 0n });
  }

  /** Our fee on a trade of this fund: owed until it is paid. */
  addDipFeeOwed(id: number, wei: bigint): void {
    const f = this.getDipFund(id);
    if (f && wei > 0n) this.updateDipFund(id, { feeOwedWei: f.feeOwedWei + wei });
  }

  /** Records a payment of a fund's fee: what went to INKCOME's fund and what to the referrer. */
  recordDipFeePaid(id: number, toFund: bigint, referrerTg: number | null, toReferrer: bigint): void {
    const f = this.getDipFund(id);
    if (!f) return;
    const paid = toFund + toReferrer;
    this.updateDipFund(id, { feeOwedWei: f.feeOwedWei > paid ? f.feeOwedWei - paid : 0n, feesPaidWei: f.feesPaidWei + paid });
    this.db
      .prepare('INSERT INTO fees (payer_tg, treasury_wei, referrer_tg, referrer_wei, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(f.tgId, toFund.toString(), referrerTg, toReferrer.toString(), Date.now());
  }

  /** ETH in this user's wallet that belongs to their open dip funds: what they may still spend, and fees not paid yet. */
  dipReservedWei(tgId: number): bigint {
    return this.openDipFunds(tgId).reduce((a, f) => a + f.cashWei + f.feeOwedWei, 0n);
  }

  totals(tgId: number): { txCount: number; gasWei: bigint } {
    const rows = this.db.prepare("SELECT cost_wei FROM runs WHERE tg_id = ? AND status = 'ok'").all(tgId) as { cost_wei: string }[];
    return { txCount: rows.length, gasWei: rows.reduce((a, r) => a + BigInt(r.cost_wei), 0n) };
  }
}

/** A fund's stored options. Text that can't be read counts as none: the fund then follows its style. */
function parseOptions(json: string): FundOptions {
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as FundOptions) : {};
  } catch {
    return {};
  }
}

/** Strategies saved before daily GM and Tydro USDC existed switch to the current defaults. */
function parseStrategy(json: string): Strategy {
  const stored = JSON.parse(json) as Partial<Strategy>;
  if (!('dailyGm' in stored)) return { ...DEFAULT_STRATEGY };
  return { ...DEFAULT_STRATEGY, ...stored };
}
