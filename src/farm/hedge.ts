import { encodeFunctionData } from 'viem';
import { ADDR } from '../chain/addresses.js';
import { erc20Abi, wethAbi } from '../chain/abis.js';
import type { Db, HedgeRow, LpRow } from '../db.js';
import { endpointAbi, isTooSmall, NADO, NadoError, refusesAnything, subaccountName, type NadoAccount, type NadoApi } from '../nado/client.js';
import { assertSettled, checkMarket, ethInPosition, LpPriceError, readPool, sellUsdt0, swap, usdPerEth, walletFunds } from './lp.js';
import { sendTx } from './tx.js';
import type { FarmCtx, TxResult } from './types.js';

// "Price protection" for a Yield farming position.
//
// The position holds some ETH, so it loses dollars when ETH falls. The bot sells the same amount of ETH "short" on
// Nado: a bet that pays when ETH falls and costs when it rises. Together the two stay about the same in dollars, and
// the position still earns its fees. The bet needs a cushion of USDT0 on Nado, which the user sets aside in ETH.
//
// The position's ETH changes with the price, so the bet has to follow it. Nado takes no order under $100, so it
// follows in steps. If ETH rises far, the bet's losses eat the cushion; before Nado would close the bet by force,
// the bot makes it smaller and says so.
//
// What the bet is right now is always read from Nado. The records only say which step a protection is at, so every
// step can be repeated after an interruption without doing anything twice.

/** Nothing is wrong, but something has to arrive first. Looked at again at the next check. */
export class HedgeWaitError extends Error {
  constructor(message = 'The bot is still waiting for Nado. It carries on by itself within a few minutes.') {
    super(message);
    this.name = 'HedgeWaitError';
  }
}

export interface HedgeRules {
  /** The bet is cut when the cushion is worth less than this share of it… */
  lowMargin: number;
  /** …down to where the cushion is this share again. The bet is also never made bigger than that. */
  restoreMargin: number;
  /** How much worse than the best price an order may be filled, in hundredths of a percent. */
  slippageBps: number;
}

/** Orders are kept a little above Nado's minimum, so a small price move can't make one too small. */
const MIN_ORDER_BUFFER = 1.05;
/**
 * The smallest bet, as a multiple of Nado's smallest order: a new bet is only placed from MIN_BET up, and a bet that
 * is there is kept down to KEEP_BET. The gap keeps a position that hovers at the edge from placing and ending a bet
 * over and over. The room above 1 is for ETH falling before the bet is bought back.
 */
const MIN_BET = 1.3;
const KEEP_BET = 1.1;
/** Nado's best prices must be this close to its own reference price before the bot trades. */
const MAX_BOOK_GAP = 0.02;
/**
 * Nado needs this much USDT0 (6 decimals) before an account exists. It isn't worth asking back less than MIN_WITHDRAW:
 * Nado's fee of 1 USDT0 comes on top, so less than that could not even be asked for.
 */
const MIN_DEPOSIT = 5_000_000n;
const MIN_WITHDRAW = 3_000_000n;
/** Nado keeps 1 USDT0 of a withdrawal. A little more may be missing before it counts as "not arrived". */
const WITHDRAW_FEE_ROOM = 1_500_000n;
const CONFIRM_MISSING_MS = 5 * 60_000;
/** How long the bot waits, right after a deposit, for Nado to count it. Tests shorten this. */
export const hedgeTiming = { creditWaitMs: 40_000, creditPollMs: 4_000 };
const DEPOSIT_PATIENCE_MS = 30 * 60_000;
const REASK_AFTER_MS = 3 * 60_000;
const GIVE_UP_WAITING_MS = 3 * 60 * 60_000;
const SELL_TRIES = 6;
/** After this many looks in a row at which Nado didn't fill the order that ends a bet, the user is told. */
const CLOSE_TRIES = 3;
const NADO_WITHDRAW_FEE = 1_000_000n;
/** Dollars on Nado that are worth waiting or asking for again, and for how long the bot waits for Nado to let them out. */
const LEFT_WORTH_USD = 3;
const SETTLE_PATIENCE_MS = 6 * 60 * 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------- The rule ----------------

export interface HedgeView {
  /** ETH in the position: what the bet should be. */
  targetEth: number;
  /** The bet now. */
  shortEth: number;
  equityUsd: number;
  price: number;
  minOrderUsd: number;
  sizeStep: number;
}

/** An order to send: `eth` > 0 buys (makes the bet smaller), `eth` < 0 sells (makes it bigger). */
export interface HedgeOrder {
  eth: number;
  reduceOnly: boolean;
  /** `follow`: the position changed. `thin`: the cushion got thin. `end`: the position holds too little ETH to bet against. */
  why: 'follow' | 'thin' | 'end';
}

/**
 * What to do with the bet right now, or null to leave it.
 * Nado takes no order under its minimum. So the bet changes in steps of at least that, and it is either nothing or
 * comfortably more than the minimum: a bet that small could not be bought back in one order when it has to end.
 */
export function plan(v: HedgeView, r: HedgeRules): HedgeOrder | null {
  if (!(v.price > 0) || !(v.sizeStep > 0)) return null;
  const steps = (eth: number) => Math.floor(eth / v.sizeStep + 1e-9) * v.sizeStep;
  const minOrderEth = (v.minOrderUsd * MIN_ORDER_BUFFER) / v.price;
  const carried = Math.max(0, v.equityUsd) / (r.restoreMargin * v.price);
  let want = Math.max(0, v.targetEth);
  let why: HedgeOrder['why'] = 'follow';
  if (v.shortEth > 0 && v.equityUsd / (v.shortEth * v.price) < r.lowMargin && carried < want) {
    want = carried;
    why = 'thin';
  }
  // Never make the bet bigger than the cushion carries.
  if (want > v.shortEth && want > carried) want = Math.max(v.shortEth, carried);
  want = steps(want);
  if (want * v.price < v.minOrderUsd * (v.shortEth > 0 ? KEEP_BET : MIN_BET)) {
    want = 0;
    if (why === 'follow') why = 'end';
  }
  const diff = want - v.shortEth;
  if (Math.abs(diff) < v.sizeStep / 2) return null;
  // Ending the bet is one order for all of it. Any other change must be worth at least the smallest order.
  if (want !== 0 && Math.abs(diff) < minOrderEth) return null;
  return { eth: -diff, reduceOnly: diff < 0 && v.shortEth > 0, why };
}

const viewOf = (targetEth: number, a: NadoAccount): HedgeView => ({
  targetEth, shortEth: a.shortEth, equityUsd: a.equityUsd, price: a.price, minOrderUsd: a.minOrderUsd, sizeStep: a.sizeStep,
});

/** The smallest position, in ETH inside it, that can be protected. */
export const minProtectedEth = (a: Pick<NadoAccount, 'minOrderUsd' | 'price'>) => (a.minOrderUsd * MIN_BET * 1.15) / a.price;

// ---------------- Orders ----------------

async function send(ctx: FarmCtx, nado: NadoApi, a: NadoAccount, o: HedgeOrder, r: HedgeRules): Promise<void> {
  const book = await nado.book();
  if (Math.abs(book.bid / a.price - 1) > MAX_BOOK_GAP || Math.abs(book.ask / a.price - 1) > MAX_BOOK_GAP) {
    throw new Error("Nado's ETH prices are too far from its reference price right now.");
  }
  const slip = r.slippageBps / 10_000;
  const [sellAt, buyAt] = [book.bid * (1 - slip), book.ask * (1 + slip)];
  try {
    await nado.order(ctx.wallet, ctx.address, o.eth, o.eth < 0 ? sellAt : buyAt, o.reduceOnly, a);
  } catch (err) {
    if (!isTooSmall(err) || o.eth < 0) throw err;
    // The rest of a bet is too small to buy back in one order: make it big enough first, then buy all of it.
    const extra = Math.ceil(((a.minOrderUsd * MIN_ORDER_BUFFER) / a.price) / a.sizeStep) * a.sizeStep;
    await nado.order(ctx.wallet, ctx.address, -extra, sellAt, false, a);
    await nado.order(ctx.wallet, ctx.address, o.eth + extra, buyAt, true, a);
  }
}

/**
 * Throws unless Nado takes orders from this bot. Asked before a cushion leaves the wallet: the deposit is an ordinary
 * transaction and always goes through, but orders and withdrawals are requests to Nado's server, which refuses some
 * countries (the bot's server counts, not the user). A cushion sent there anyway could not be bet with or taken back.
 * The question is an order that can't do anything: it may only make a bet smaller, and there is none (call it only
 * then). Nado's answer to it is always a refusal; which one says whether it would take a real order.
 */
export async function assertNadoTakesOrders(ctx: FarmCtx, nado: NadoApi, a: NadoAccount): Promise<void> {
  const eth = Math.ceil((a.minOrderUsd * MIN_BET) / a.price / a.sizeStep) * a.sizeStep;
  try {
    await nado.order(ctx.wallet, ctx.address, eth, a.price * 0.9, true, a);
  } catch (err) {
    if (!refusesAnything(err)) return;
    throw new Error(`Nado doesn't take bets from the bot's server right now, so protection can't be switched on. Nado says: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------- Steps ----------------

export interface HedgeSettings {
  rules: HedgeRules;
  now: number;
  /** An earlier attempt was interrupted, so its last transaction may still be on its way. */
  resumed: boolean;
  /** Reference ETH price in USD, or null when the oracle can't be read. */
  ethUsd: number | null;
  /** The user's position that isn't closed, if any. */
  lp: LpRow | null;
}

/** Something that happened, to tell the user about. `usd` is the USDT0 that moved, where it applies. */
export interface HedgeNote {
  kind: 'on' | 'cancelled' | 'adjusted' | 'thin' | 'requested' | 'off' | 'unseen';
  usd?: number;
  note?: string;
  /** With `thin`: the cushion no longer carries even the smallest bet, so the bet was ended. */
  ended?: boolean;
}

const usd6 = (usdt0: bigint) => Number(usdt0) / 1e6;
const above = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
/** The wallet's WETH and USDT0 are the position's while it is being opened, moved or closed. */
const lpUsesWallet = (lp: LpRow | null) => lp !== null && lp.closedAt === null && lp.step !== 'open';

/**
 * Dollars on Nado that are this protection's: what the bot's compartment is worth now, above what it was worth before
 * this protection started. Worth, not the USDT0 balance: Nado moves a finished bet's result into the balance at some
 * later moment, and that changes the balance but not the worth.
 */
const ownOnNado = (row: HedgeRow, a: NadoAccount) => (a.exists ? a.equityUsd - Number(row.nadoBaseUsdt0) / 1e6 : 0);

/** Whether Nado has counted this protection's deposit. Money left on Nado from earlier is never taken for it. */
export const isCredited = (row: HedgeRow, a: NadoAccount) =>
  row.depositedAt !== null && row.marginUsdt0 > 0n && ownOnNado(row, a) >= usd6(row.marginUsdt0) * 0.99;

const allowanceForNado = (ctx: FarmCtx) => ctx.pub.readContract({ address: ADDR.USDT0, abi: erc20Abi, functionName: 'allowance', args: [ctx.address, NADO.ENDPOINT] });

/**
 * Whether the deposit this record says was handed to the network really took the USDT0 to Nado.
 * The bot approves exactly the deposit's amount, and the deposit uses that approval up. So an approval that is gone
 * means the deposit happened, whatever became of its answer; one that is still there means it did not (the send
 * failed, or the transaction reverted), and the USDT0 is in the wallet or was used by something else since.
 */
async function depositLeft(ctx: FarmCtx, row: HedgeRow): Promise<boolean> {
  return row.depositedAt !== null && (await allowanceForNado(ctx)) === 0n;
}

/** Makes the bet follow the position. Returns what it did, or null. */
async function follow(ctx: FarmCtx, db: Db, nado: NadoApi, row: HedgeRow, s: HedgeSettings, out: TxResult[], known?: NadoAccount): Promise<HedgeNote | null> {
  if (!s.lp || s.lp.closedAt !== null) {
    // The position is gone, so there is nothing left to protect.
    return close(ctx, db, nado, await beginClose(ctx, db, row), s, out);
  }
  if (s.lp.step !== 'open' || s.lp.tokenId === null) return null;
  const [{ eth }, a] = await Promise.all([ethInPosition(ctx, s.lp), known ?? nado.account(ctx.address)]);
  const o = plan(viewOf(eth, a), s.rules);
  if (!o) return null;
  await send(ctx, nado, a, o, s.rules);
  db.updateHedge(row.id, { trades: row.trades + 1, ...(o.why === 'thin' ? { reducedAt: s.now } : {}) });
  return o.why === 'thin' ? { kind: 'thin', ended: Math.abs(a.shortEth - o.eth) < a.sizeStep / 2 } : { kind: 'adjusted' };
}

/** Takes the cushion to Nado and places the first bet. */
async function fund(ctx: FarmCtx, db: Db, nado: NadoApi, row: HedgeRow, s: HedgeSettings, out: TxResult[]): Promise<HedgeNote | null> {
  const start = async (a: NadoAccount): Promise<HedgeNote> => {
    db.updateHedge(row.id, { step: 'open', missingSince: null, creditedAt: s.now });
    const on: HedgeNote = { kind: 'on', usd: usd6(db.getHedge(row.id)!.marginUsdt0) };
    try {
      await follow(ctx, db, nado, db.getHedge(row.id)!, s, out, a);
    } catch (err) {
      // The cushion is on Nado, so the protection is on. The bet itself is tried again at every check.
      on.note = `The first bet couldn't be placed yet (${err instanceof Error ? err.message : String(err)}). The bot tries again within a few minutes.`;
    }
    return on;
  };
  const credited = (a: NadoAccount) => isCredited(db.getHedge(row.id)!, a);

  let a = await nado.account(ctx.address);
  if (credited(a)) return start(a);
  if (s.resumed) await assertSettled(ctx);
  if (lpUsesWallet(s.lp)) throw new HedgeWaitError();

  for (let wrapped = false; ; ) {
    row = db.getHedge(row.id)!;
    if (await depositLeft(ctx, row)) {
      // The USDT0 is with Nado: wait for Nado to count it. Never deposit again, never give up.
      if (s.now - row.depositedAt! < DEPOSIT_PATIENCE_MS) throw new HedgeWaitError();
      throw new Error("Nado still hasn't counted the deposit. The bot keeps looking.");
    }
    const now = await walletFunds(ctx);
    const [usdt0, weth] = [above(now.usdt0, row.baseUsdt0), above(now.weth, row.baseWeth)];
    if (usdt0 >= MIN_DEPOSIT) {
      // Never more than the cushion was meant to be: USDT0 that reached the wallet some other way stays there.
      const meant = BigInt(Math.floor((Number(row.marginWei) / 1e18) * usdPerEth(await readPool(ctx)) * 1.05 * 1e6));
      const amount = usdt0 < meant ? usdt0 : meant;
      // The USDT0 is here, so an earlier try that was noted as sent never happened. Forget it before the approval
      // is touched: "noted as sent, approval gone" must only ever mean that a deposit took the money.
      if (row.depositedAt !== null) db.updateHedge(row.id, { depositedAt: null });
      // Exactly this amount is approved, so the approval being used up proves the deposit (see depositLeft).
      const approved = await allowanceForNado(ctx);
      const approve = (value: bigint) => sendTx(ctx, 'Approve USDT0 for Nado', { to: ADDR.USDT0, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [NADO.ENDPOINT, value] }) });
      if (approved !== amount) {
        if (approved !== 0n) await approve(0n); // some dollar tokens refuse to change an approval that isn't zero
        out.push(await approve(amount));
      }
      out.push(await sendTx(ctx, 'Nado: deposit USDT0', {
        to: NADO.ENDPOINT,
        data: encodeFunctionData({ abi: endpointAbi, functionName: 'depositCollateral', args: [subaccountName(), NADO.QUOTE_PRODUCT, amount] }),
      }, { dependsOnPrevious: true, onBroadcast: () => db.updateHedge(row.id, { depositedAt: s.now, marginUsdt0: amount }) }));
      // The cushion has left the wallet: whatever USDT0 is there from now on is not this protection's.
      db.updateHedge(row.id, { baseUsdt0: (await walletFunds(ctx)).usdt0 });
      // The transaction went through, so there is nothing to ask the chain: wait for Nado to count it.
      for (const until = Date.now() + hedgeTiming.creditWaitMs; Date.now() < until; await sleep(hedgeTiming.creditPollMs)) {
        a = await nado.account(ctx.address);
        if (credited(a)) return start(a);
      }
      throw new HedgeWaitError();
    }
    // A deposit that was noted as sent but never happened, and whose USDT0 is no longer here: something else used it.
    if (row.depositedAt !== null) db.updateHedge(row.id, { depositedAt: null });
    if (weth > 0n) {
      const p = await readPool(ctx);
      checkMarket(p, s.ethUsd);
      await swap(ctx, 'weth', weth, p, out);
      continue;
    }
    if (!s.resumed && !wrapped) {
      out.push(await sendTx(ctx, 'Wrap ETH', { to: ADDR.WETH, value: row.marginWei, data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }) }));
      wrapped = true;
      continue;
    }
    // Nothing of the cushion is in the wallet. If Nado holds money of this protection after all, the protection is on.
    if (ownOnNado(row, a) >= LEFT_WORTH_USD) {
      db.updateHedge(row.id, { depositedAt: s.now, marginUsdt0: BigInt(Math.floor(ownOnNado(row, a) * 1e6)) });
      return start(a);
    }
    // Otherwise the start stopped before anything left the wallet's ETH, or the money was turned back into ETH
    // since. Looked at twice, some minutes apart, because an RPC can be behind.
    if (row.missingSince === null) db.updateHedge(row.id, { missingSince: s.now });
    if (row.missingSince === null || s.now - row.missingSince < CONFIRM_MISSING_MS) throw new HedgeWaitError();
    db.updateHedge(row.id, { closedAt: s.now, returnedUsdt0: 0n });
    return { kind: 'cancelled' };
  }
}

/**
 * Marks a protection as ending. One that was open has no money in the wallet, so the wallet's WETH and USDT0 of this
 * moment are noted: only what arrives on top of them is the protection's.
 */
export async function beginClose(ctx: FarmCtx, db: Db, row: HedgeRow): Promise<HedgeRow> {
  if (row.step === 'open') {
    const now = await walletFunds(ctx);
    db.updateHedge(row.id, { step: 'closing', baseUsdt0: now.usdt0, baseWeth: now.weth });
  } else if (row.step === 'funding') {
    // Keeps the baseline: part of the cushion may still be in the wallet.
    db.updateHedge(row.id, { step: 'closing', missingSince: null });
  }
  return db.getHedge(row.id)!;
}

/** Ends the bet and asks Nado for the cushion back. */
async function close(ctx: FarmCtx, db: Db, nado: NadoApi, row: HedgeRow, s: HedgeSettings, out: TxResult[]): Promise<HedgeNote | null> {
  let a = await nado.account(ctx.address);
  // A deposit that left the wallet and that Nado hasn't counted yet has to be waited for: ending here would leave it
  // on Nado with no record. A deposit that never left (the send failed) is still in the wallet, and is dealt with below.
  if (row.depositedAt !== null && row.creditedAt === null) {
    // The deposit may still be waiting to be processed: what the chain says about it is only final once it isn't.
    await assertSettled(ctx);
    if (isCredited(row, a)) db.updateHedge(row.id, { creditedAt: s.now });
    else if (await depositLeft(ctx, row)) {
      if (s.now - row.depositedAt < DEPOSIT_PATIENCE_MS) throw new HedgeWaitError('The cushion is still on its way to Nado. The bot takes it back as soon as Nado has counted it.');
      throw new Error("Nado still hasn't counted the deposit, so it can't be taken back yet. The bot keeps looking.");
    }
  }
  if (a.exists && Math.abs(a.shortEth) >= a.sizeStep / 2) {
    await send(ctx, nado, a, { eth: a.shortEth, reduceOnly: true, why: 'end' }, s.rules);
    a = await nado.account(ctx.address);
    if (Math.abs(a.shortEth) >= a.sizeStep / 2) {
      // Nado filled none or only part of it. A few looks may pass like that; after them the user is told.
      db.updateHedge(row.id, { sellTries: row.sellTries + 1 });
      if (row.sellTries + 1 < CLOSE_TRIES) throw new HedgeWaitError('The bet on Nado is not fully closed yet. The bot tries again within a few minutes.');
      throw new Error("The bet on Nado couldn't be closed yet: Nado didn't fill the order. The bot keeps trying.");
    }
  }
  if (row.sellTries) db.updateHedge(row.id, { sellTries: 0 });
  const free = a.exists ? await nado.withdrawable(ctx.address) : 0n;
  // Nado has refused to pay out for six hours: stop asking, and tell the user what is there (below).
  const refusedTooLong = row.lateTold && row.missingSince !== null && s.now - row.missingSince >= SETTLE_PATIENCE_MS;
  if (free >= MIN_WITHDRAW && !refusedTooLong) {
    const [now, nonce] = await Promise.all([walletFunds(ctx), nado.txNonce(ctx.address)]);
    // Written down first: from here on the money may be on its way, whatever this function gets to see of it.
    db.updateHedge(row.id, { step: 'withdrawing', baseUsdt0: now.usdt0, baseWeth: now.weth, expectUsdt0: free, requestedAt: s.now, requestNonce: nonce, sellTries: 0 });
    const refused = (err: unknown) => err instanceof NadoError && err.code !== null;
    try {
      try {
        await nado.withdraw(ctx.wallet, ctx.address, free, nonce);
      } catch (err) {
        // Refused by Nado itself (not a lost connection): its fee comes on top of the amount. Ask for that much less.
        if (!refused(err)) throw err;
        db.updateHedge(row.id, { expectUsdt0: free - NADO_WITHDRAW_FEE });
        await nado.withdraw(ctx.wallet, ctx.address, free - NADO_WITHDRAW_FEE, nonce);
      }
    } catch (err) {
      // Nado said no to both: nothing is on its way. Back to asking, and the clock for giving up starts.
      if (refused(err)) db.updateHedge(row.id, { step: 'closing', expectUsdt0: 0n, lateTold: true, missingSince: row.lateTold ? row.missingSince ?? s.now : s.now });
      throw err;
    }
    db.updateHedge(row.id, { missingSince: null, lateTold: false });
    return { kind: 'requested', usd: usd6(db.getHedge(row.id)!.expectUsdt0) };
  }
  const back = row.returnedUsdt0 ?? 0n;
  let note: string | undefined;
  const left = ownOnNado(row, a);
  if (left >= LEFT_WORTH_USD) {
    // Money is there that Nado doesn't let out yet, such as a bet's gain it hasn't settled. Wait for it, but not for ever.
    if (row.missingSince === null) db.updateHedge(row.id, { missingSince: s.now });
    if (!refusedTooLong && s.now - (row.missingSince ?? s.now) < SETTLE_PATIENCE_MS) throw new HedgeWaitError('Nado has not released the rest of the cushion yet. The bot asks again within a few minutes.');
    note = `About $${left.toFixed(2)} is still on Nado, and Nado doesn't let the bot take it out. You can take it out yourself at nado.xyz with this wallet's private key (account "${NADO.SUBACCOUNT}").`;
  }
  // Nothing more is coming from Nado. A start that was stopped halfway may have left its money in the wallet as WETH
  // or USDT0: it becomes plain ETH again.
  if (lpUsesWallet(s.lp)) throw new HedgeWaitError();
  const now = await walletFunds(ctx);
  const weth = above(now.weth, row.baseWeth);
  if (weth > 0n) out.push(await sendTx(ctx, 'Unwrap WETH', { to: ADDR.WETH, data: encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [weth] }) }));
  if (above(now.usdt0, row.baseUsdt0) >= MIN_WITHDRAW) {
    try {
      await sellUsdt0(ctx, out);
    } catch (err) {
      if (!(err instanceof LpPriceError)) throw err;
      note = [note, 'Part of it stayed in USDT0 (digital dollars), because swapping it on Aero right now would have been a bad deal.'].filter(Boolean).join(' ');
    }
  }
  db.updateHedge(row.id, { closedAt: s.now, returnedUsdt0: back });
  return { kind: 'off', usd: usd6(back), note };
}

/** Waits for the cushion to arrive in the wallet and turns it back into ETH. */
async function receive(ctx: FarmCtx, db: Db, nado: NadoApi, row: HedgeRow, s: HedgeSettings, out: TxResult[]): Promise<HedgeNote | null> {
  if (lpUsesWallet(s.lp)) throw new HedgeWaitError();
  const now = await walletFunds(ctx);
  const arrived = above(now.usdt0, row.baseUsdt0);
  const waited = s.now - (row.requestedAt ?? s.now);
  // Read before anything is sold: if Nado can't be reached, the USDT0 is still in the wallet at the next look.
  const a = await nado.account(ctx.address);
  const more = a.exists && (ownOnNado(row, a) >= LEFT_WORTH_USD || Math.abs(a.shortEth) >= a.sizeStep / 2);
  /** Closes the record, or goes back for what is still on Nado (a gain that was settled after the bet ended). */
  const done = (kind: 'off' | 'unseen', note?: string): HedgeNote | null => {
    const total = db.getHedge(row.id)!.returnedUsdt0 ?? 0n;
    if (more) {
      db.updateHedge(row.id, { step: 'closing', sellTries: 0, missingSince: null });
      return null;
    }
    db.updateHedge(row.id, { closedAt: s.now });
    return { kind, usd: usd6(total), note };
  };
  /** Turns the wallet's USDT0 into ETH, and WETH an interrupted swap left behind. Returns a note if that has to wait. */
  const sell = async (patient: boolean): Promise<string | undefined> => {
    try {
      const have = await walletFunds(ctx);
      if (have.usdt0 > 0n) await sellUsdt0(ctx, out);
      else if (above(have.weth, row.baseWeth) > 0n) out.push(await sendTx(ctx, 'Unwrap WETH', { to: ADDR.WETH, data: encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [above(have.weth, row.baseWeth)] }) }));
    } catch (err) {
      if (!(err instanceof LpPriceError)) throw err;
      db.updateHedge(row.id, { sellTries: row.sellTries + 1 });
      if (patient && row.sellTries + 1 < SELL_TRIES) throw new HedgeWaitError();
      return 'It stayed in USDT0 (digital dollars), because swapping it on Aero would have been a bad deal for a while now.';
    }
  };
  // `expectUsdt0` is set to nothing once the cushion has been seen in the wallet: from then on only its sale is left,
  // also if that sale was interrupted halfway and the USDT0 is already gone.
  const seen = row.expectUsdt0 === 0n;
  const room = row.expectUsdt0 / 5n < WITHDRAW_FEE_ROOM ? row.expectUsdt0 / 5n : WITHDRAW_FEE_ROOM;
  if (!seen && arrived + room < row.expectUsdt0) {
    // Nado counts the requests it accepts. Only if that count has not moved did the request never get there.
    const taken = row.requestNonce === null || (await nado.txNonce(ctx.address)) > row.requestNonce;
    if (!taken) {
      // Ask again, but not at once: Nado may just be slow to answer.
      if (waited < REASK_AFTER_MS) throw new HedgeWaitError();
      db.updateHedge(row.id, { step: 'closing' });
      return close(ctx, db, nado, db.getHedge(row.id)!, s, out);
    }
    if (waited < GIVE_UP_WAITING_MS) throw new HedgeWaitError();
    // Nado has it on its way or has sent it, and the bot never saw it as USDT0 of its own: it landed while something
    // else was using the wallet. Whatever USDT0 the wallet holds now becomes ETH, as a farming round would do.
    db.updateHedge(row.id, { returnedUsdt0: (row.returnedUsdt0 ?? 0n) + row.expectUsdt0, expectUsdt0: 0n });
    return done('unseen', await sell(false));
  }
  if (!seen) db.updateHedge(row.id, { returnedUsdt0: (row.returnedUsdt0 ?? 0n) + arrived, expectUsdt0: 0n });
  return done('off', await sell(true));
}

/**
 * Carries a protection one step on: an unfinished start or end toward its goal, an open one after its position.
 * Transactions that went through are added to `out`, also when it throws.
 */
export async function advanceHedge(ctx: FarmCtx, db: Db, nado: NadoApi, id: number, s: HedgeSettings, out: TxResult[]): Promise<HedgeNote | null> {
  const row = db.getHedge(id);
  if (!row || row.closedAt !== null) return null;
  // Orders on Nado can't be simulated: in test mode nothing of a protection is touched.
  if (ctx.dryRun) throw new Error('Test mode: price protection is not touched.');
  switch (row.step) {
    case 'funding': return fund(ctx, db, nado, row, s, out);
    case 'open': return follow(ctx, db, nado, row, s, out);
    case 'closing': return close(ctx, db, nado, row, s, out);
    case 'withdrawing': return receive(ctx, db, nado, row, s, out);
  }
}

// ---------------- Reading ----------------

export interface HedgeStatus {
  row: HedgeRow;
  /** The bet in ETH, what the cushion is worth now in dollars, and the cushion as a share of the bet (null: no bet). */
  shortEth: number;
  equityUsd: number;
  marginShare: number | null;
  price: number;
}

export async function readHedge(nado: NadoApi, address: FarmCtx['address'], row: HedgeRow): Promise<HedgeStatus> {
  const a = await nado.account(address);
  const bet = a.shortEth * a.price;
  return { row, shortEth: a.shortEth, equityUsd: a.equityUsd, marginShare: bet > 1 ? a.equityUsd / bet : null, price: a.price };
}
