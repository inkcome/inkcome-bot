// Users' own dip funds (stage 2) without a chain: the styles, the pools a coin could have, the settings, the records,
// what is kept in the wallet for a fund, and every screen. Sends nothing.
// Run: npx tsx scripts/dip-funds-selftest.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseEther, type Address } from 'viem';
import { lowBalanceText, renderWalletCard } from '../src/bot.js';
import { ADDR } from '../src/chain/addresses.js';
import { loadConfig } from '../src/config.js';
import { Db, dipOwner, type DipFundRow } from '../src/db.js';
import {
  dipAskCoinText, dipCloseAskText, dipClosedText, dipConfirmText, dipFundText, dipHubText, dipOfferText, dipOpenedText, dipOptionsText, dipOptionText, dipStyleText, OPTION_WORDS, optionValues, parseAmount, parseCoin, parseOption,
} from '../src/dip-fund-screens.js';
import { dipEventText, pricePer } from '../src/dip-screens.js';
import { cleanName, cleanOptions, coinKey, coinOfFund, COINS, DIP_PRESETS, fundRules, isDipPreset, MAX_TEST_LOSS_PERCENT, optionLimits, optionOk, pickPool, poolCandidates, presetRules, testTradeOk, type Coin, type DipPreset, type DipRules, type FundOptions, type NumberOption } from '../src/farm/dip.js';
import { FarmService, type DipOffer, type DipStatus } from '../src/farm/service.js';
import { DEFAULT_STRATEGY } from '../src/farm/types.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

const HOUR = 3_600_000;
const NOW = Date.UTC(2027, 0, 10, 12);
const ok = (msg: string) => console.log(`OK  ${msg}`);
const eth = parseEther;
const rules: DipRules = { dipPercent: 25, averageDays: 7, buyPercent: 10, maxBuyWei: eth('0.02'), minBuyWei: eth('0.002'), sellAtPercent: 100, tradeEveryMs: HOUR };
const COIN_A: Address = '0x00000000000000000000000000000000000000A1';
const COIN_B: Address = '0x00000000000000000000000000000000000000b2';
const WALLET: Address = '0x00000000000000000000000000000000000F00D5';
const pool = (coin: Address) => ({ currency0: '0x0000000000000000000000000000000000000000' as Address, currency1: coin, fee: 3000, tickSpacing: 60, hooks: '0x0000000000000000000000000000000000000000' as Address });
/** A name as a coin's maker could write it to break a message: tags, an ampersand, text that runs backwards, a line break. */
const NASTY = '<b>Free</b> & "ETH"\u202e\n<a href=x>';
/** What the bot keeps of it: one line, nothing that turns the text around, and not longer than a symbol or a name may be. */
const [NASTY_SYMBOL, NASTY_NAME] = [cleanName(NASTY, 16), cleanName(NASTY, 40)];
assert.deepEqual([NASTY_SYMBOL, NASTY_NAME], ['<b>Free</b> & "E', '<b>Free</b> & "ETH" <a href=x>']);
const plainText = (html: string) => {
  assertValidTelegramHtml(html);
  return html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
};

// ---------- The three styles ----------
{
  assert.deepEqual(Object.keys(DIP_PRESETS), ['careful', 'balanced', 'eager']);
  assert.deepEqual(presetRules(rules, 'balanced'), rules, 'balanced is the settings as they are');
  assert.deepEqual(presetRules(rules, 'careful'), { ...rules, dipPercent: 35 }, 'careful waits for a deeper dip');
  assert.deepEqual(presetRules(rules, 'eager'), { ...rules, dipPercent: 15, sellAtPercent: 50 }, 'eager buys a shallower dip and sells sooner');
  assert.deepEqual(presetRules(rules, 'no such style'), rules, 'an unknown name is the balanced one');
  assert.deepEqual(presetRules(rules, 'toString'), rules, 'also a name that every object has');
  assert.ok(isDipPreset('eager') && !isDipPreset('constructor'));
  // The styles follow the settings: change DIP_PERCENT and all three move.
  const other = { ...rules, dipPercent: 40, sellAtPercent: 30 };
  assert.deepEqual([presetRules(other, 'careful').dipPercent, presetRules(other, 'eager').dipPercent, presetRules(other, 'eager').sellAtPercent], [56, 24, 15]);
  // And they stay inside what makes sense.
  assert.equal(presetRules({ ...rules, dipPercent: 90 }, 'careful').dipPercent, 95);
  assert.equal(presetRules({ ...rules, sellAtPercent: 6 }, 'eager').sellAtPercent, 5);
  ok('the styles: balanced is the settings, careful a deeper dip, eager a shallower one and an earlier sale, all from the same settings');
}

// ---------- A fund's own numbers ----------
{
  const all: FundOptions = { dipPercent: 40, averageDays: 14, buyPercent: 20, maxBuyEth: 0.01, sellAtPercent: 30, tradeEveryMinutes: 15, crashStopPercent: 25, stopLossPercent: 50, profits: 'free', buying: false };
  const base: DipRules = { ...rules, crashStopPercent: 50 };
  assert.deepEqual(fundRules(base, 'eager', all), { dipPercent: 40, averageDays: 14, buyPercent: 20, maxBuyWei: eth('0.01'), minBuyWei: eth('0.002'), sellAtPercent: 30, tradeEveryMs: 15 * 60_000, crashStopPercent: 25, stopLossPercent: 50, buying: false });
  for (const style of ['careful', 'balanced', 'eager']) assert.deepEqual(fundRules(base, style), presetRules(base, style), 'without options a fund follows its style');
  assert.deepEqual(fundRules(base, 'eager', { sellAtPercent: 200 }), { ...presetRules(base, 'eager'), sellAtPercent: 200 }, 'one number changed, the rest is the style');
  // Nothing outside the limits reaches a rule, whatever is stored.
  const bad = { dipPercent: 1, averageDays: 0, buyPercent: 500, maxBuyEth: 1, sellAtPercent: -5, tradeEveryMinutes: 0, crashStopPercent: 0, stopLossPercent: 100, profits: 'mine', buying: 'no', more: 1 };
  assert.deepEqual(cleanOptions(bad, base), {});
  assert.deepEqual(fundRules(base, 'balanced', bad as never), base);
  for (const junk of [null, undefined, 'x', 5, { dipPercent: '25' }, { dipPercent: Number.NaN }, { maxBuyEth: Number.POSITIVE_INFINITY }]) assert.deepEqual(cleanOptions(junk, base), {});
  assert.deepEqual(cleanOptions({ crashStopPercent: 100, stopLossPercent: 0 }, base), { crashStopPercent: 100, stopLossPercent: 0 }, 'the values that switch something off are values too');
  // A purchase never spends more than the bot's own limit, also when that is lowered later.
  assert.equal(fundRules({ ...base, maxBuyWei: eth('0.005') }, 'balanced', { maxBuyEth: 0.01 }).maxBuyWei, eth('0.005'));
  assert.deepEqual(optionLimits('maxBuyEth', base), { min: 0.002, max: 0.02, choices: [0.002, 0.005, 0.01, 0.02] });
  assert.deepEqual(optionLimits('maxBuyEth', { ...base, maxBuyWei: loadConfig().dipMaxBuyWei }), { min: 0.002, max: 0.1, choices: [0.002, 0.005, 0.01, 0.02, 0.05, 0.1] }, "with the owner's limit of 0.1 ETH");
  // Every button is a value that can be saved, and comes back as the number it shows.
  for (const key of Object.keys(OPTION_WORDS) as NumberOption[]) {
    const l = optionLimits(key, base);
    for (const v of [...l.choices, l.min, l.max, ...(l.off === undefined ? [] : [l.off])]) {
      assert.ok(optionOk(key, v, base), `${key} ${v}`);
      assert.equal(optionValues(fundRules(base, 'balanced', { [key]: v }))[key], v, `${key} ${v}`);
      assert.ok(`do:999999:${key}:${v}`.length <= 64 && /^\d+(\.\d+)?$/.test(String(v)), 'it fits into a Telegram button');
    }
  }
  assert.deepEqual([parseOption('25'), parseOption('25%'), parseOption(' 0,01 ETH'), parseOption('12 days'), parseOption('45 min'), parseOption('-30%'), parseOption('+50')], [25, 25, 0.01, 12, 45, 30, 50]);
  for (const x of ['', 'lots', '1e3', '0x5', '5 5', '%', '1.2.3']) assert.equal(parseOption(x), null, x);
  ok("a fund's own numbers: each within its limits, nonsense falls back to the style, the bot's most per purchase always holds, every button works");
}

// ---------- The pools a coin could have, and what a coin may call itself ----------
{
  const c = poolCandidates(COIN_A);
  assert.equal(c.length, 17);
  assert.deepEqual(c[0], { kind: 'hookit', pool: { currency0: '0x0000000000000000000000000000000000000000', currency1: COIN_A, fee: 0, tickSpacing: 60, hooks: ADDR.HOOKIT_HOOK } });
  assert.ok(c.slice(1).every((x) => x.kind === 'Uniswap v4' && x.pool.hooks === '0x0000000000000000000000000000000000000000' && x.pool.currency1 === COIN_A));
  assert.ok(c.some((x) => x.pool.fee === 3000 && x.pool.tickSpacing === 60) && c.some((x) => x.pool.fee === 100 && x.pool.tickSpacing === 200));
  assert.equal(new Set(c.map((x) => `${x.kind} ${x.pool.fee} ${x.pool.tickSpacing}`)).size, 17, 'no pool twice');
  assert.equal(poolCandidates(COIN_A, { fee: 50_000, tickSpacing: 61 }).length, 18, 'a plain pool its owner named is asked too');
  assert.equal(poolCandidates(COIN_A, { fee: 3000, tickSpacing: 60 }).length, 17, 'but not a second time');
  assert.deepEqual(COINS.inkcome.pool, c[0].pool.currency1 === COIN_A ? { ...c[0].pool, currency1: ADDR.INKCOME } : null, "$INKCOME's own pool is the hookit candidate");

  // A price is the price of one pool. So the name a coin has in the price memory holds its pool: two funds share a
  // history only when they trade the same coin in the same pool, and nobody's fund goes by a pool someone else picked.
  assert.equal(coinKey(ADDR.INKCOME, COINS.inkcome.pool), 'inkcome', "$INKCOME in its hookit pool keeps stage 1's name, so its price history is shared");
  assert.equal(coinKey(ADDR.INKCOME.toLowerCase() as Address, { ...COINS.inkcome.pool, hooks: ADDR.HOOKIT_HOOK.toLowerCase() as Address }), 'inkcome');
  assert.equal(coinKey(ADDR.INKCOME, { ...pool(ADDR.INKCOME), fee: 50_000, tickSpacing: 61 }), `${ADDR.INKCOME.toLowerCase()}:50000:61:0x0000000000000000000000000000000000000000`, "the same coin in another pool is not INKCOME's own fund's price");
  assert.equal(coinKey(COIN_A, pool(COIN_A)), `${COIN_A.toLowerCase()}:3000:60:0x0000000000000000000000000000000000000000`);
  assert.notEqual(coinKey(COIN_A, pool(COIN_A)), coinKey(COIN_A, { ...pool(COIN_A), fee: 100 }));
  assert.notEqual(coinKey(COIN_A, pool(COIN_A)), coinKey(COIN_A, { ...pool(COIN_A), hooks: ADDR.HOOKIT_HOOK }));
  // Of several pools the deepest wins: the one that gives the most for the biggest purchase. One that can't take it comes last.
  const [deep, shallow, tiny] = [{ n: 'deep', big: 900n }, { n: 'shallow', big: 500n }, { n: 'tiny', big: null }];
  for (const order of [[deep, shallow, tiny], [tiny, shallow, deep], [shallow, tiny, deep], [tiny, deep, shallow]]) assert.equal(pickPool(order).n, 'deep');
  assert.equal(pickPool([tiny, shallow]).n, 'shallow');
  assert.equal(pickPool([tiny]).n, 'tiny', 'taken only when no pool can do the biggest purchase');

  assert.equal(cleanName('kBTC', 16), 'kBTC');
  assert.equal(cleanName('  USD₮0\n', 16), 'USD₮0');
  assert.equal(cleanName('海妖', 16), '海妖');
  assert.equal(cleanName(`A\u0000B\u202eC\u200bD\tE`, 16), 'A B C D E', 'control characters and direction marks become spaces');
  assert.equal(cleanName('x'.repeat(100), 16).length, 16);
  assert.equal([...cleanName('😀'.repeat(30), 16)].length, 16, 'cut by characters, not in the middle of one');
  assert.deepEqual([cleanName(undefined, 16), cleanName(42, 16), cleanName('\u0000\n', 16)], ['', '', '']);

  assert.deepEqual(parseCoin(` ${COIN_A.toLowerCase()} `), { address: COIN_A });
  assert.deepEqual(parseCoin(`${COIN_A} 50000 61`), { address: COIN_A, extra: { fee: 50_000, tickSpacing: 61 } });
  for (const bad of ['', 'kBTC', '0x123', `${COIN_A}0`, `${COIN_A} 3000`, `${COIN_A} 2000000 60`, `${COIN_A} 3000 0`, `${COIN_A} 3000 40000`, `${COIN_A} x y`]) assert.equal(parseCoin(bad), null, bad);
  assert.deepEqual([parseAmount('0.05'), parseAmount('0,05'), parseAmount(' 1 '), parseAmount('0')], [eth('0.05'), eth('0.05'), eth('1'), 0n]);
  for (const bad of ['', 'max', '-1', '1e3', '0x10', '1.2.3', '0.0000000000000000001', '1 ETH']) assert.equal(parseAmount(bad), null, bad);

  assert.equal(MAX_TEST_LOSS_PERCENT, 20n);
  assert.ok(testTradeOk(eth('0.0005'), eth('0.00049')) && testTradeOk(eth('0.0005'), eth('0.0004')), 'a hookit round trip (2% lost) and exactly 20% pass');
  assert.ok(!testTradeOk(eth('0.0005'), eth('0.0004') - 1n) && !testTradeOk(eth('0.0005'), 0n), 'more than 20% lost, or nothing back, fails');
  ok('the pools that are asked, the name a coin gets in the records, names made safe, typed addresses and amounts, the test trade\'s limit');
}

// ---------- The settings ----------
{
  const c = loadConfig();
  assert.deepEqual([c.dipFeePpm, c.dipMaxFundWei, c.DIP_MAX_FUNDS], [5000n, eth('1'), 3], 'what the owner agreed to: 0.5% per trade, 1 ETH per fund, 3 funds per user');
  assert.deepEqual([c.dipMinFundWei, c.dipTestTradeWei], [eth('0.01'), eth('0.0005')]);
  const tryStart = (env: Record<string, string>) => spawnSync('npx', ['tsx', '-e', "import('./src/config.js').then((m) => { const c = m.loadConfig(); console.log('STARTED', c.dipFeePpm, c.dipMaxFundWei, c.DIP_MAX_FUNDS, c.dipMinFundWei, c.dipTestTradeWei); })"], { encoding: 'utf8', env: { ...process.env, DIP_ENABLED: 'admin', ...env } });
  assert.match(tryStart({ DIP_FEE_PERCENT: '1', DIP_MAX_FUND_ETH: '2.5', DIP_MAX_FUNDS: '5', DIP_MIN_FUND_ETH: '0.02', DIP_TEST_TRADE_ETH: '0.001' }).stdout, /STARTED 10000n? 2500000000000000000n? 5 20000000000000000n? 1000000000000000n?/);
  assert.match(tryStart({ DIP_FEE_PERCENT: '0' }).stdout, /STARTED 0n? /, 'the fee can be switched off');
  for (const [bad, name] of [
    [{ DIP_FEE_PERCENT: '9' }, 'DIP_FEE_PERCENT'], [{ DIP_FEE_PERCENT: '-1' }, 'DIP_FEE_PERCENT'], [{ DIP_FEE_PERCENT: 'half' }, 'DIP_FEE_PERCENT'],
    [{ DIP_MAX_FUNDS: '0' }, 'DIP_MAX_FUNDS'], [{ DIP_MAX_FUNDS: '2.5' }, 'DIP_MAX_FUNDS'], [{ DIP_MAX_FUND_ETH: 'one' }, 'DIP_MAX_FUND_ETH'],
    [{ DIP_MIN_FUND_ETH: '2' }, 'DIP_MIN_FUND_ETH'], [{ DIP_MIN_FUND_ETH: '0.001' }, 'DIP_MIN_FUND_ETH'], [{ DIP_TEST_TRADE_ETH: '0' }, 'DIP_TEST_TRADE_ETH'], [{ DIP_TEST_TRADE_ETH: '0.5' }, 'DIP_MIN_FUND_ETH'],
  ] as const) {
    const r = tryStart(bad);
    assert.ok(r.status !== 0 && !r.stdout.includes('STARTED') && r.stderr.includes(name), `${JSON.stringify(bad)} must stop the start and name ${name}: ${r.stderr.slice(0, 200)}`);
  }
  assert.match(tryStart({ DIP_ENABLED: 'off', DIP_FEE_PERCENT: 'half', DIP_MAX_FUNDS: '0' }).stdout, /STARTED 5000n? /, 'while the dip tool is off, a typo in its numbers does not stop the bot');
  ok('the settings: fee, the most and the least per fund, funds per user, the test trade; a value that makes no sense stops the start');
}

// ---------- The records ----------
const fundOf = (db: Db, tgId: number, coin: Address, over: Partial<Parameters<Db['createDipFund']>[0]> = {}) =>
  db.createDipFund({ tgId, coin: coinKey(coin, pool(coin)), address: coin, symbol: 'AAA', name: 'Coin A', decimals: 18, pool: pool(coin), preset: 'balanced', cashWei: eth('0.0999'), putInWei: eth('0.1'), testCostWei: eth('0.0001'), openedAt: NOW, ...over });
{
  const db = new Db(':memory:');
  for (const tgId of [7, 8, 9]) db.insertUser({ tgId, walletId: `w${tgId}`, address: WALLET, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: tgId === 7 ? 9 : null });
  const a = fundOf(db, 7, COIN_A);
  const f = db.getDipFund(a)!;
  assert.deepEqual(
    [f.id, f.tgId, f.coin, f.address, f.symbol, f.name, f.decimals, f.pool, f.preset, f.cashWei, f.putInWei, f.takenOutWei, f.feeOwedWei, f.feesPaidWei, f.testCostWei, f.openedAt, f.closedAt, f.closedHow],
    [a, 7, coinKey(COIN_A, pool(COIN_A)), COIN_A, 'AAA', 'Coin A', 18, pool(COIN_A), 'balanced', eth('0.0999'), eth('0.1'), 0n, 0n, 0n, eth('0.0001'), NOW, null, null],
  );
  assert.deepEqual(coinOfFund(f), { key: coinKey(COIN_A, pool(COIN_A)), symbol: 'AAA', address: COIN_A, decimals: 18, pool: pool(COIN_A) } satisfies Coin);
  assert.throws(() => fundOf(db, 7, COIN_A), /UNIQUE/, 'one open fund per coin and user');
  assert.throws(() => fundOf(db, 7, COIN_A, { coin: coinKey(COIN_A, { ...pool(COIN_A), fee: 100 }), pool: { ...pool(COIN_A), fee: 100 } }), /UNIQUE/, 'also in another pool: a fund\'s coins are all coins of that kind in the wallet');
  const b = fundOf(db, 7, COIN_B, { symbol: 'BBB', cashWei: eth('0.02') });
  const other = fundOf(db, 8, COIN_A);
  assert.deepEqual(db.openDipFunds(7).map((x) => x.id), [a, b]);
  assert.deepEqual(db.openDipFunds().map((x) => x.id), [a, b, other], "everyone's, oldest first");
  assert.equal(db.getDipFund(999), null);
  assert.equal(dipOwner(a), `f${a}`);

  // The fund's ETH is a number: it goes up and down, and never below zero.
  db.addDipCash(a, -eth('0.01'));
  db.addDipCash(a, eth('0.004'));
  assert.equal(db.getDipFund(a)!.cashWei, eth('0.0939'));
  db.addDipCash(b, -eth('5'));
  assert.equal(db.getDipFund(b)!.cashWei, 0n, 'never below zero');
  db.addDipCash(999, eth('1')); // no such fund: nothing happens

  // Our fee: owed, then paid, partly to the referrer.
  db.addDipFeeOwed(a, eth('0.00005'));
  db.addDipFeeOwed(a, 0n);
  assert.equal(db.getDipFund(a)!.feeOwedWei, eth('0.00005'));
  assert.equal(db.dipReservedWei(7), eth('0.0939') + eth('0.00005'), "what stays in the wallet: every open fund's waiting ETH and fees not paid yet");
  assert.deepEqual([db.dipReservedWei(8), db.dipReservedWei(9), db.dipReservedWei(12345)], [eth('0.0999'), 0n, 0n]);
  db.recordDipFeePaid(a, eth('0.000035'), 9, eth('0.000015'));
  assert.deepEqual([db.getDipFund(a)!.feeOwedWei, db.getDipFund(a)!.feesPaidWei], [0n, eth('0.00005')]);
  assert.deepEqual(db.referralStats(9), { invited: 1, earnedWei: eth('0.000015') }, "the referrer's share shows up in their referral earnings");
  assert.equal(db.getUser(7)!.feeOwedWei, 0n, 'and the swap fee the user owes the platform is another account');

  // Purchases of a user's fund are kept under the fund's own name, apart from INKCOME's and from other funds.
  db.addDipLot({ owner: dipOwner(a), coin: f.coin, coins: 10n ** 24n, costWei: eth('0.01'), buyPrice: 1e-8, boughtAt: NOW, buyTx: '0x1' });
  db.addDipLot({ owner: dipOwner(other), coin: f.coin, coins: 1n, costWei: 1n, buyPrice: 1, boughtAt: NOW, buyTx: '0x2' });
  assert.deepEqual([db.openDipLots(dipOwner(a), f.coin).length, db.openDipLots(dipOwner(other), f.coin).length, db.openDipLots('fund', f.coin).length], [1, 1, 0]);
  db.setDipState(dipOwner(a), f.coin, { pendingBuyWei: eth('0.005'), lastAttemptAt: NOW });
  assert.deepEqual(db.dipState(dipOwner(a), f.coin), { wallet: null, lastAttemptAt: NOW, lastTxBlock: 0n, pendingBuyWei: eth('0.005') });

  // Closing: the fund leaves the open ones, its ETH is no longer set aside, and a new fund for the same coin can follow.
  db.updateDipFund(a, { closedAt: NOW + 1, closedHow: 'sold', cashWei: 0n, takenOutWei: eth('0.0939') });
  assert.deepEqual(db.openDipFunds(7).map((x) => x.id), [b]);
  assert.equal(db.dipReservedWei(7), 0n);
  assert.deepEqual([db.getDipFund(a)!.closedAt, db.getDipFund(a)!.closedHow], [NOW + 1, 'sold']);
  const again = fundOf(db, 7, COIN_A);
  assert.ok(again > other && db.openDipLots(dipOwner(again), f.coin).length === 0, "a new fund starts with empty records: the old fund's purchases are not its own");
  db.updateDipFund(b, {}); // nothing to change is fine
  db.updateDipFund(b, { preset: 'eager' });
  assert.equal(db.getDipFund(b)!.preset, 'eager');
  ok('the records: funds, one per coin and user, waiting ETH that never goes below zero, fees and the referral share, purchases kept apart, closing');

  // A fund's options, and what it remembers of a fall. Neither gets in the way of the other records of the same fund.
  assert.deepEqual(db.getDipFund(b)!.options, {});
  db.updateDipFund(b, { options: { dipPercent: 40, profits: 'free' } });
  assert.deepEqual([db.getDipFund(b)!.options, db.getDipFund(b)!.preset], [{ dipPercent: 40, profits: 'free' }, 'eager']);
  const withOptions = fundOf(db, 9, COIN_A, { options: { buying: false } });
  assert.deepEqual(db.getDipFund(withOptions)!.options, { buying: false });
  const me = [dipOwner(b), f.coin] as const;
  assert.deepEqual(db.dipFallMarks(...me), { since: 0, stoppedAt: 0, toldAt: 0 });
  db.setDipFallMarks(...me, { stoppedAt: 5 });
  db.setDipState(...me, { lastAttemptAt: 7, wallet: WALLET });
  db.setDipFallMarks(...me, { since: 9 });
  assert.deepEqual([db.dipFallMarks(...me), db.dipState(...me)], [{ since: 9, stoppedAt: 5, toldAt: 0 }, { wallet: WALLET, lastAttemptAt: 7, lastTxBlock: 0n, pendingBuyWei: 0n }]);

  // A database made by the live version (stage 1) gains the new table and column, and still opens in that version.
  const dir = mkdtempSync(join(tmpdir(), 'dip-funds-'));
  try {
    const path = join(dir, 'live.db');
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE users (tg_id INTEGER PRIMARY KEY, wallet_id TEXT NOT NULL, address TEXT NOT NULL, strategy TEXT NOT NULL, state TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, ref_code TEXT, referred_by INTEGER, fee_owed_wei TEXT NOT NULL DEFAULT '0', low_alerted_at INTEGER, last_report_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE dip_state (owner TEXT NOT NULL, coin TEXT NOT NULL, wallet TEXT, last_attempt_at INTEGER NOT NULL DEFAULT 0, last_tx_block TEXT NOT NULL DEFAULT '0', PRIMARY KEY (owner, coin));
      INSERT INTO dip_state (owner, coin, wallet, last_attempt_at, last_tx_block) VALUES ('fund', 'inkcome', '0xabc', 5000, '64000000');
    `);
    old.close();
    const upgraded = new Db(path);
    assert.deepEqual(upgraded.dipState('fund', 'inkcome'), { wallet: '0xabc', lastAttemptAt: 5000, lastTxBlock: 64_000_000n, pendingBuyWei: 0n }, "the live fund's state is kept");
    upgraded.insertUser({ tgId: 7, walletId: 'w', address: WALLET, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
    const id = fundOf(upgraded, 7, COIN_A);
    upgraded.setDipState(dipOwner(id), coinKey(COIN_A, pool(COIN_A)), { pendingBuyWei: 5n });
    upgraded.close();
    // What the live version does with this file: it writes the fund's state with the columns it knows.
    const back = new DatabaseSync(path);
    back.prepare('INSERT OR REPLACE INTO dip_state (owner, coin, wallet, last_attempt_at, last_tx_block) VALUES (?, ?, ?, ?, ?)').run('fund', 'inkcome', '0xabc', 6000, '64000001');
    back.close();
    const reopened = new Db(path);
    assert.deepEqual(reopened.dipState('fund', 'inkcome'), { wallet: '0xabc', lastAttemptAt: 6000, lastTxBlock: 64_000_001n, pendingBuyWei: 0n });
    assert.equal(reopened.openDipFunds(7).length, 1, "and the users' funds are still there after a rollback and a second upgrade");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  ok('a database from the live version gains the new table and column, and still works in the live version (a rollback)');
}

// ---------- What stays in the wallet for a fund ----------
{
  const base = loadConfig();
  const admin = base.ADMIN_TELEGRAM_ID ?? 1;
  const make = (over: Record<string, unknown> = {}) => {
    const db = new Db(':memory:');
    const farm = new FarmService({ ...base, ADMIN_TELEGRAM_ID: admin, gasReserveWei: eth('0.0005'), DIP_ENABLED: 'admin', ...over } as ReturnType<typeof loadConfig>, db);
    for (const tgId of [admin, admin + 1]) db.insertUser({ tgId, walletId: `w${tgId}`, address: WALLET, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
    return { db, farm, me: db.getUser(admin)!, you: db.getUser(admin + 1)! };
  };
  const { db, farm, me, you } = make();
  assert.equal(farm.reservedWei(me.tgId), eth('0.0005'), 'without a fund: the gas reserve, as before');
  assert.equal(farm.lpGasWei(me), 0n, 'and a withdrawal keeps nothing back');
  assert.equal(farm.ctxFor(me).gasReserveWei, eth('0.0005'));
  assert.equal(farm.ctxFor(me).dipSetAsideWei, undefined);

  const a = fundOf(db, me.tgId, COIN_A, { cashWei: eth('0.05') });
  const b = fundOf(db, me.tgId, COIN_B, { cashWei: eth('0.02'), symbol: 'BBB' });
  db.addDipFeeOwed(b, eth('0.00001'));
  const set = eth('0.05') + eth('0.02') + eth('0.00001');
  assert.equal(farm.reservedWei(me.tgId), eth('0.0005') + set, "airdrop farming's reserve: gas plus both funds' ETH and the unpaid fee");
  assert.deepEqual([farm.ctxFor(me).gasReserveWei, farm.ctxFor(me).dipSetAsideWei], [eth('0.0005') + set, set]);
  assert.equal(farm.lpGasWei(me), eth('0.0005') + set, 'a withdrawal of ETH leaves the same');
  assert.match(farm.keepReason(me), /^0\.07001 ETH that belongs to your dip funds, and 0\.0005 ETH as gas for your dip funds$/);
  assert.deepEqual([farm.reservedWei(you.tgId), farm.lpGasWei(you)], [eth('0.0005'), 0n], "another user's wallet is not touched by it");

  assert.deepEqual(farm.dipFunds(me.tgId).map((f) => f.id), [a, b]);
  assert.equal(farm.dipFundOf(me.tgId, a)!.id, a);
  assert.equal(farm.dipFundOf(you.tgId, a), null, "nobody gets at someone else's fund by its number");
  assert.equal(farm.dipFundOf(me.tgId, 999), null);
  assert.equal(farm.setDipPreset(me, a, 'careful').preset, 'careful');
  assert.throws(() => farm.setDipPreset(you, a, 'eager'), /closed/);
  assert.equal(farm.dipFundRules('eager').dipPercent, base.DIP_PERCENT * 0.6);
  // Options: only the owner's, only values that make sense, and a new style keeps what it doesn't set itself.
  assert.deepEqual(farm.setDipOptions(me, a, { dipPercent: 45, averageDays: 14 }).options, { dipPercent: 45, averageDays: 14 });
  assert.deepEqual(farm.setDipOptions(me, a, { stopLossPercent: 30, buying: false }).options, { dipPercent: 45, averageDays: 14, stopLossPercent: 30, buying: false });
  assert.throws(() => farm.setDipOptions(you, a, { dipPercent: 10 }), /closed/);
  assert.throws(() => farm.setDipOptions(me, a, { dipPercent: 95 }), /a number from 5 to 90/);
  assert.throws(() => farm.setDipOptions(me, a, { maxBuyEth: 5 }), /a number from 0\.002 to 0\.1\./);
  assert.equal(farm.dipFundOf(me.tgId, a)!.options.dipPercent, 45, 'a refused value changes nothing');
  assert.deepEqual(farm.setDipPreset(me, a, 'eager').options, { averageDays: 14, stopLossPercent: 30, buying: false });
  assert.deepEqual(farm.setDipOptions(me, a, { averageDays: undefined, stopLossPercent: undefined, buying: true }).options, {});
  db.updateDipFund(a, { closedAt: NOW, closedHow: 'kept', cashWei: 0n });
  assert.equal(farm.dipFundOf(me.tgId, a), null, 'a closed fund is gone from the screens');

  // Who may open one: with `admin` only the admin, with `on` everyone, with `off` nobody. A fund that is open is always its owner's to see.
  assert.deepEqual([farm.dipAllowed(me.tgId), farm.dipAllowed(you.tgId)], [true, false]);
  assert.deepEqual([make({ DIP_ENABLED: 'on' }).farm.dipAllowed(you.tgId), make({ DIP_ENABLED: 'off' }).farm.dipAllowed(me.tgId)], [true, false]);
  assert.deepEqual(await make({ DIP_ENABLED: 'off' }).farm.checkDipFunds(), [], 'off: no fund trades');
  ok('what stays in the wallet: the gas reserve plus every open fund\'s ETH, for farming and for withdrawals; each user apart; who may open a fund');
}

// ---------- The screens ----------
{
  const cfg = { ...loadConfig(), DRY_RUN: false };
  const prices = { eth: 1570, stable: 1 };
  const nasty: Coin = { key: coinKey(COIN_A, pool(COIN_A)), symbol: NASTY_SYMBOL, address: COIN_A, decimals: 18, pool: pool(COIN_A) };
  const kbtc: Coin = { key: coinKey(COIN_B, pool(COIN_B)), symbol: 'kBTC', address: COIN_B, decimals: 8, pool: pool(COIN_B) };
  const fund = (coin: Coin, over: Partial<DipFundRow> = {}): DipFundRow => ({
    id: 4, tgId: 7, coin: coin.key, address: coin.address, symbol: coin.symbol, name: coin === kbtc ? 'Kraken Wrapped BTC' : NASTY_NAME, decimals: coin.decimals, pool: coin.pool, preset: 'balanced',
    cashWei: eth('0.0999'), putInWei: eth('0.1'), takenOutWei: 0n, feeOwedWei: 0n, feesPaidWei: 0n, testCostWei: eth('0.00002'), openedAt: NOW, closedAt: null, closedHow: null, options: {}, ...over,
  });
  const offer = (coin: Coin, over: Partial<DipOffer> = {}): DipOffer => ({
    coin, name: coin === kbtc ? 'Kraken Wrapped BTC' : NASTY_NAME, kind: coin === kbtc ? 'Uniswap v4' : 'hookit', price: coin === kbtc ? 41.27 : 1.666e-8, impactMinPercent: 0.04, impactMaxPercent: 2.4,
    oldEnough: true, historyDays: 30, heldCoins: 0n, freeWei: eth('0.3'), minWei: eth('0.01'), maxWei: eth('0.3'), testWei: eth('0.0005'), feePercent: 0.5, ...over,
  });
  const txLines = (r: unknown[]) => `• ${r.length} transactions`;

  assert.equal(pricePer(1.666e-8, kbtc), '0.01666 ETH per million kBTC');
  assert.equal(pricePer(41.27, kbtc), '41.27 ETH per kBTC', 'a coin that costs something is priced by the coin, not by the million');
  assert.equal(pricePer(0.0012345, kbtc, true), '<b>0.001234 ETH</b> per kBTC');

  // The list.
  let t = plainText(dipHubText([], true, cfg));
  assert.match(t, /Dip funds[\s\S]*any Ink coin with a pool the bot can trade in, up to 3 at a time[\s\S]*Your funds\nYou have none yet\./);
  t = plainText(dipHubText([fund(nasty), fund(kbtc, { cashWei: eth('0.02') })], true, cfg));
  assert.match(t, /• <b>Free<\/b> & "E: 0\.0999 ETH waiting for a dip\n• kBTC: 0\.02 ETH waiting for a dip/, "a coin's symbol is shown as text, whatever it is");
  assert.match(plainText(dipHubText([fund(kbtc), fund(kbtc), fund(kbtc)], true, cfg)), /You have 3 funds, which is the most one wallet can have/);
  assert.match(plainText(dipHubText([fund(kbtc)], false, cfg)), /New funds are closed right now\. Funds that are open keep working and can be closed at any time/);

  // Opening, step by step.
  t = plainText(dipAskCoinText(cfg));
  assert.match(t, /Send me the coin's contract address on Ink[\s\S]*You can lose money[\s\S]*does not know why a price falls[\s\S]*coins made to trap buyers[\s\S]*one tiny test trade \(0\.0005 ETH[\s\S]*can't know what the coin's maker changes tomorrow[\s\S]*Our fee is 0\.5% of each purchase and sale/);
  assert.ok(!plainText(dipAskCoinText({ ...cfg, dipFeePpm: 0n })).includes('Our fee'), 'without a fee, no word about one');

  t = plainText(dipOfferText(offer(kbtc), rules));
  assert.match(t, /Kraken Wrapped BTC \(kBTC\)\n0x00000000000000000000000000000000000000b2[\s\S]*Pool: Uniswap v4, against ETH\nPrice: 41\.27 ETH per kBTC\nA purchase of 0\.002 ETH moves the price by less than 0\.1%, one of 0\.02 ETH by about 2\.4%\./);
  assert.match(t, /has 7 days of price history, so the fund can start[\s\S]*Anyone can make a coin with the same name[\s\S]*How much ETH may the fund use\?\nYou have 0\.3 ETH free in your wallet \(ETH on Tydro doesn't count\)\. Reply with a number between 0\.01 and 0\.3, or max\./);
  t = plainText(dipOfferText(offer(nasty, { oldEnough: false, impactMaxPercent: Number.POSITIVE_INFINITY }), rules));
  assert.match(t, /Pool: hookit, against ETH\nPrice: 0\.01666 ETH per million[\s\S]*one of 0\.02 ETH by more than the pool can take[\s\S]*This coin is younger than 7 days\. The fund starts trading once the coin has 7 days of price history/);
  t = plainText(dipOfferText(offer(kbtc, { freeWei: eth('0.004'), maxWei: eth('0.004') }), rules));
  assert.match(t, /A fund needs at least 0\.01 ETH that is free in your wallet\. You have 0\.004 ETH free/);
  assert.ok(!t.includes('How much ETH may the fund use'));
  // Coins of this kind that are in the wallet already will be the fund's: said before the fund opens, twice.
  assert.ok(!plainText(dipOfferText(offer(kbtc), rules)).includes('already holds'));
  assert.match(plainText(dipOfferText(offer(kbtc, { heldCoins: 250_000_000n }), rules)), /Your wallet already holds 2 kBTC\. With a fund for this coin they belong to the fund: it sells them when the price has risen[\s\S]*move them out of this wallet first/);

  const rulesOf = (p: DipPreset) => presetRules(rules, p);
  t = plainText(dipStyleText(offer(kbtc), eth('0.1'), rulesOf));
  assert.match(t, /How should the kBTC fund trade with its 0\.1 ETH\?[\s\S]*Careful: buys when the price is 35% or more under its 7-day average, sells a purchase when the price has doubled\n[\s\S]*Balanced: buys when the price is 25% or more[\s\S]*Eager: buys when the price is 15% or more under its 7-day average, sells a purchase when the price is 50% above what it was bought at[\s\S]*waiting for deep dips earned and shallow ones lost/);

  t = plainText(dipConfirmText(offer(nasty), eth('0.1'), 'eager', rulesOf('eager'), prices, cfg));
  assert.match(t, /Open this fund\?[\s\S]*ETH for the fund: 0\.1 ETH \(\$157\.00\)\. It stays in your wallet, and airdrop farming and withdrawals leave it alone\.\nStyle: ⚡ Eager\. It buys when the price is 15% or more[\s\S]*One purchase is 10% of its waiting ETH \(at least 0\.002, at most 0\.02 ETH\), at most one purchase or sale every hour/);
  assert.match(t, /First, a test trade: the bot buys [\s\S]* for 0\.0005 ETH and sells it straight back\. If that doesn't work, no fund is opened[\s\S]*Our fee: 0\.5% of each purchase and sale\.[\s\S]*You can lose money[\s\S]*add ETH, take ETH out or close the fund at any time/);
  assert.ok(!t.includes('Test mode') && !t.includes('already holds'));
  assert.match(plainText(dipConfirmText(offer(nasty, { heldCoins: eth('5000000') }), eth('0.1'), 'eager', rulesOf('eager'), prices, cfg)), /Your wallet already holds 5,000,000 [\s\S]*they belong to the fund[\s\S]*You can lose money/);
  assert.match(plainText(dipConfirmText(offer(kbtc), eth('0.1'), 'balanced', rules, null, { ...cfg, DRY_RUN: true })), /Test mode: this will only be simulated, and no fund is opened/);

  t = plainText(dipOpenedText(offer(kbtc), { fund: fund(kbtc), results: [1, 2, 3, 4] as never, testCostWei: eth('0.00002') }, txLines, rules));
  assert.match(t, /Your kBTC dip fund is open\nThe test trade worked: the coin could be bought and sold again\. It cost 0\.00002 ETH\.\n• 4 transactions\n\nThe fund has 0\.0999 ETH waiting\. It buys when the price dips, and tells you each time\./);
  assert.match(plainText(dipOpenedText(offer(kbtc, { oldEnough: false, historyDays: 3 }), { fund: fund(kbtc), results: [], testCostWei: 0n }, txLines, rules)), /It starts trading once the coin has 7 days of price history/);
  assert.match(plainText(dipOpenedText(offer(kbtc), { fund: null, results: [1] as never, testCostWei: 0n }, txLines, rules)), /Simulated[\s\S]*no fund was opened/);

  // A fund's own screen, in every state.
  const status = (coin: Coin, over: Partial<DipStatus> = {}): DipStatus => ({
    coin, rules, wallet: WALLET, ethWei: eth('0.2'), cashWei: eth('0.0999'), spendableWei: eth('0.0999'), gasReserveWei: eth('0.0005'), coinsHeld: 0n,
    market: { price: 1.666e-8, steady: 1.666e-8, average: 1.9e-8, readyAt: null }, decision: { kind: 'wait', why: 'no-dip' }, lots: [],
    totals: { buys: 0, spentWei: 0n, sells: 0, soldCostWei: 0n, receivedWei: 0n }, loadingHistory: false, retryAt: 0, fund: fund(coin), ...over,
  });
  t = plainText(dipFundText(status(nasty), prices, cfg));
  assert.match(t, /Your <b>Free<\/b> & "E dip fund\n<b>Free<\/b> & "ETH" <a href=x> · 0x[\s\S]*Style: ⚖️ Balanced\. It buys when the price is 25% or more under its 7-day average, sells a purchase when the price has doubled\.[\s\S]*Our fee is 0\.5% of each purchase and sale\./);
  assert.match(t, /Now\nPrice: 0\.01666 ETH per million [\s\S]*\n7-day average: 0\.019 ETH per million [\s\S]*, so the price is 12\.3% under it\n🟡 Waiting for a dip\. It buys below 0\.01425 ETH per million/);
  assert.match(t, /The fund holds\nETH waiting for a dip: 0\.0999 ETH \(\$156\.84\)\n[\s\S]*: none yet\n\nSo far\nYou gave it 0\.1 ETH\. The test trade at the start cost 0\.00002 ETH\.\nNo purchase yet\.\n\nEverything is in your own wallet\. Coins of this kind that are in it or arrive in it belong to the fund[\s\S]*can lose money/);
  assert.ok(!t.includes('Our fee so far') && !t.includes('only has'));

  const lot = (id: number, buyPrice: number) => ({ id, owner: 'f4', coin: kbtc.key, coins: 12_000n, costWei: eth('0.005'), buyPrice, boughtAt: NOW, buyTx: '0x1', soldAt: null, soldWei: null, sellTx: null });
  t = plainText(dipFundText(status(kbtc, {
    market: { price: 41.27, steady: 41.2, average: 60, readyAt: null }, decision: { kind: 'buy', wei: eth('0.00999') }, coinsHeld: 24_000n, lots: [lot(1, 40), lot(2, 42)],
    totals: { buys: 3, spentWei: eth('0.015'), sells: 1, soldCostWei: eth('0.005'), receivedWei: eth('0.0102') },
    fund: fund(kbtc, { preset: 'careful', takenOutWei: eth('0.01'), feesPaidWei: eth('0.0001'), feeOwedWei: eth('0.00002') }), rules: rulesOf('careful'), spendableWei: eth('0.03'),
  }), prices, cfg));
  assert.match(t, /Style: 🛡 Careful\. It buys when the price is 35% or more[\s\S]*Price: 41\.27 ETH per kBTC\n7-day average: 60 ETH per kBTC, so the price is 31\.2% under it\n🟢 A dip\. The fund buys for 0\.00999 ETH next\./);
  assert.match(t, /ETH waiting for a dip: 0\.0999 ETH \(\$156\.84\)\n⚠️ Your wallet only has 0\.03 ETH free for it right now\. The fund can only spend what is in the wallet\.\nkBTC: under 0\.01, worth about 0\.009904 ETH \(\$15\.55\)\nIn 2 purchases, which cost 0\.01 ETH\. The next one is sold at 80 ETH per kBTC\./);
  assert.match(t, /You gave it 0\.1 ETH and took 0\.01 ETH out again\.[\s\S]*Bought 3 times for 0\.015 ETH\. Sold once for 0\.0102 ETH; those had cost 0\.005 ETH \(\+0\.0052 ETH\)\.\nOur fee so far: 0\.00012 ETH\./);
  for (const over of [
    { market: null, decision: null }, { loadingHistory: true, market: { price: 1, steady: 1, average: null, readyAt: NOW } }, { market: { price: 1, steady: 1, average: null, readyAt: null } },
    { market: { price: 1, steady: 1, average: null, readyAt: NOW + 5 * 24 * HOUR } }, { decision: { kind: 'wait', why: 'pause' } }, { decision: { kind: 'wait', why: 'no-cash' } },
    { decision: { kind: 'sell', lot: lot(1, 40) }, retryAt: NOW + HOUR }, { cashWei: 0n, spendableWei: 0n },
  ] as Partial<DipStatus>[]) {
    plainText(dipFundText(status(nasty, over), prices, cfg));
    plainText(dipFundText(status(kbtc, over), null, { ...cfg, dipFeePpm: 0n }));
  }
  assert.match(plainText(dipFundText(status(kbtc, { loadingHistory: true, market: { price: 1, steady: 1, average: null, readyAt: NOW } }), prices, cfg)), /still reading this coin's price history from the chain/);
  assert.match(plainText(dipFundText(status(kbtc, { market: { price: 1, steady: 1, average: null, readyAt: Date.UTC(2027, 0, 12, 9) } }), prices, cfg)), /Not buying yet\. The fund needs 7 days of price history[\s\S]*from 2027-01-12 09:00 UTC/);

  // Options on the screens: in the rule, in the state of the fund, in the overview and in each number's own screen.
  const mine: FundOptions = { crashStopPercent: 50, stopLossPercent: 30, profits: 'free' };
  const mineRules = fundRules({ ...rules, crashStopPercent: 50 }, 'balanced', mine);
  t = plainText(dipFundText(status(kbtc, { fund: fund(kbtc, { options: mine }), rules: mineRules, coinsHeld: 12_000n, lots: [lot(1, 40)], decision: { kind: 'wait', why: 'crash-stop' }, fall: { spentWei: eth('0.05'), stoppedOut: false } }), prices, cfg));
  assert.match(t, /Style: ⚖️ Balanced, with your own numbers\.[\s\S]*In one fall it spends at most 50% of its ETH[\s\S]*Stop-loss: a purchase is sold, at a loss, when the price is 30% under what it was bought at\. The profit of each sale becomes free in your wallet\./);
  assert.match(t, /🛟 Crash stop\. The fund spent 0\.05 ETH in this fall, which is as much as its rule allows \(50% of its ETH\)[\s\S]*The stop-loss sells the first one at 28 ETH per kBTC\./);
  assert.match(plainText(dipFundText(status(kbtc, { rules: { ...rules, buying: false }, decision: { kind: 'wait', why: 'buying-off' } }), prices, cfg)), /⏸ Buying is paused\. The fund still sells/);
  assert.match(plainText(dipFundText(status(kbtc, { decision: { kind: 'wait', why: 'stopped-out' } }), prices, cfg)), /✂️ Stopped out\./);
  assert.match(plainText(dipFundText(status(kbtc, { decision: { kind: 'wait', why: 'stop-near' } }), prices, cfg)), /✂️ At the stop-loss\. [\s\S]*sells in a few minutes if the price stays there/);
  assert.match(plainText(dipFundText(status(kbtc, { decision: { kind: 'sell', lot: lot(1, 40), stop: true } }), prices, cfg)), /✂️ A purchase has fallen to the stop-loss/);
  assert.match(plainText(dipConfirmText(offer(kbtc, { historyDays: 7 }), eth('0.1'), 'balanced', { ...mineRules, averageDays: 30 }, prices, cfg, mine)), /with your own numbers[\s\S]*Stop-loss:[\s\S]*younger than 30 days, so the fund only waits/);
  t = plainText(dipOptionsText(NASTY_SYMBOL, 'eager', { ...mine, dipPercent: 40 }, fundRules({ ...rules, crashStopPercent: 50 }, 'eager', { ...mine, dipPercent: 40 })));
  assert.match(t, /📉 Dip: 40% \(yours\)\n📊 Average: 7 days\n🛒 One purchase: 10%\n🔝 At most: 0\.02 ETH\n💰 Sell at: \+50%\n⏱ Pause: 1 hour\n🛟 Crash stop: 50% \(yours\)\n✂️ Stop-loss: -30% \(yours\)\n♻️ Profits: free in your wallet[\s\S]*Buying: on/);
  for (const key of Object.keys(OPTION_WORDS) as NumberOption[]) plainText(dipOptionText(key, mineRules, optionLimits(key, rules)));
  assert.match(plainText(dipOptionText('stopLossPercent', rules, optionLimits('stopLossPercent', rules))), /Now: off[\s\S]*at a loss[\s\S]*type your own \(-10% to -90%\)/);

  // Closing.
  t = plainText(dipCloseAskText(fund(kbtc), { coins: 24_000n, wouldBringWei: eth('0.0093'), costWei: eth('0.01') }, 41.27, prices, cfg));
  assert.match(t, /Close your kBTC dip fund\?\n\nIt holds under 0\.01 kBTC, which cost 0\.01 ETH\. Selling them all now would bring about 0\.0093 ETH \(\$14\.60\), before our fee of 0\.5%\. That is 6\.1% under the price of a small sale, because selling this much at once moves the price\.[\s\S]*Sell the coins: you get ETH[\s\S]*Keep the coins: they stay in your wallet[\s\S]*Either way the fund's 0\.0999 ETH becomes free in your wallet again/);
  assert.ok(!plainText(dipCloseAskText(fund(kbtc), { coins: 24_000n, wouldBringWei: eth('0.0099'), costWei: eth('0.01') }, 41.27, prices, cfg)).includes('under the price of a small sale'), 'a small difference is not worth a sentence');
  assert.match(plainText(dipCloseAskText(fund(nasty), { coins: 10n ** 24n, wouldBringWei: null, costWei: eth('0.01') }, null, null, cfg)), /The pool gives no price for selling them right now, so they can only be kept/);
  assert.match(plainText(dipCloseAskText(fund(kbtc), { coins: 0n, wouldBringWei: 0n, costWei: 0n }, 41.27, prices, cfg)), /It holds no kBTC\. Its 0\.0999 ETH becomes free in your wallet again/);
  assert.match(plainText(dipCloseAskText(fund(kbtc), { coins: 1n, wouldBringWei: 5n, costWei: 0n }, 41.27, prices, { ...cfg, DRY_RUN: true })), /Test mode: selling is not possible/);
  t = plainText(dipClosedText({ fund: fund(nasty, { closedAt: NOW, closedHow: 'sold' }), results: [1, 2, 3] as never, receivedWei: eth('0.012'), feeWei: eth('0.00006'), freedWei: eth('0.1118'), coinsKept: 0n }, txLines));
  assert.match(t, /dip fund is closed\nIts [\s\S]* were sold for 0\.012 ETH \(our fee: 0\.00006 ETH\)\.\n0\.1118 ETH is free in your wallet again\.\n• 3 transactions/);
  assert.match(plainText(dipClosedText({ fund: fund(kbtc, { closedAt: NOW, closedHow: 'kept' }), results: [], receivedWei: 0n, feeWei: 0n, freedWei: eth('0.0999'), coinsKept: 24_000n }, txLines)), /Its under 0\.01 kBTC stay in your wallet\. To move them, use 🔑 Export key\.\n0\.0999 ETH is free in your wallet again\.$/);
  assert.match(plainText(dipClosedText({ fund: fund(kbtc, { closedAt: NOW, closedHow: 'kept' }), results: [], receivedWei: 0n, feeWei: 0n, freedWei: 0n, coinsKept: 0n }, txLines)), /It held no kBTC\./);

  // What a fund's owner is told when it trades.
  const result = { action: 'x', hash: '0xabc' as const, costWei: 1n, dryRun: false };
  t = plainText(dipEventText({ kind: 'bought', coin: nasty, coins: eth('1151623'), wei: eth('0.00999'), underPercent: 27.345, result, fund: fund(nasty) }, prices, 0.5));
  assert.match(t, /Your dip fund bought 1,151,623 <b>Free<\/b>[\s\S]*\nBought for 0\.00999 ETH \(\$15\.68\)\. Our fee of 0\.5% is in that\. The price is 27\.3% under its average\./);
  t = plainText(dipEventText({ kind: 'sold', coin: kbtc, coins: 12_000n, costWei: eth('0.005'), receivedWei: eth('0.0102'), result, fund: fund(kbtc) }, prices, 0.5));
  assert.match(t, /Your dip fund sold under 0\.01 kBTC\nSold for 0\.0102 ETH \(\$16\.01\)\. They had cost 0\.005 ETH: \+0\.0052 ETH\. After our fee of 0\.5%, 0\.010149 ETH waits for the next dip\./);
  assert.match(plainText(dipEventText({ kind: 'sold', coin: kbtc, coins: 12_000n, costWei: eth('0.005'), receivedWei: eth('0.0102'), result, fund: fund(kbtc) }, null, 0)), /\+0\.0052 ETH\. The ETH waits for the next dip\./);
  t = plainText(dipEventText({ kind: 'failed', coin: nasty, what: 'sell', error: 'custom error <0xf96fb071>: \u0000\u0001\u00ff.', fund: fund(nasty) }, null, 0.5));
  assert.match(t, /dip fund couldn't sell\nIt tried three times\. The last answer was:\ncustom error <0xf96fb071>: \.\nIts ETH and coins are still in your wallet\. It tries again every hour/);
  t = plainText(dipEventText({ kind: 'sold', coin: kbtc, coins: 12_000n, costWei: eth('0.005'), receivedWei: eth('0.0034'), stop: true, result, fund: fund(kbtc) }, prices, 0.5));
  assert.match(t, /sold under 0\.01 kBTC at its stop-loss\nSold for 0\.0034 ETH[\s\S]*-0\.0016 ETH[\s\S]*0\.003383 ETH stays in the fund\. It buys again after/);
  t = plainText(dipEventText({ kind: 'sold', coin: kbtc, coins: 12_000n, costWei: eth('0.005'), receivedWei: eth('0.0102'), freedWei: eth('0.005149'), result, fund: fund(kbtc) }, prices, 0.5));
  assert.match(t, /The profit after our fee of 0\.5%, 0\.005149 ETH, is free in your wallet, as you set it/);
  t = plainText(dipEventText({ kind: 'crash-stop', coin: nasty, spentWei: eth('0.05'), percent: 50, fund: fund(nasty) }, prices, 0.5));
  assert.match(t, /Your <b>Free<\/b> & "E dip fund stopped buying for now\nIt spent 0\.05 ETH \(\$78\.50\) in this fall[\s\S]*50% of its ETH/);
  assert.match(plainText(dipEventText({ kind: 'crash-stop', coin: COINS.inkcome, spentWei: eth('0.05'), percent: 50 }, null)), /^🛟 The dip fund stopped buying for now/);
  // INKCOME's own fund is still told to the admin in the words stage 1 uses.
  assert.match(plainText(dipEventText({ kind: 'bought', coin: COINS.inkcome, coins: eth('5'), wei: eth('0.02'), underPercent: 30, result }, prices, 0.5)), /^📉 The dip fund bought 5 \$INKCOME\nBought for 0\.02 ETH \(\$31\.40\)\. The price is 30% under its average\.$/);

  // The wallet card and the low-balance message say what belongs to a fund.
  const portfolio = { eth: eth('0.2'), weth: 0n, usdc: 0n, usdcE: 0n, usdt0: 0n, tydroWeth: 0n, tydroUsdc: 0n };
  const card = (dip?: { funds: number; waitingWei: bigint }) => plainText(renderWalletCard({ address: WALLET, active: true, dryRun: false, portfolio, prices, totals: { txCount: 0, gasWei: 0n }, dip }));
  assert.ok(!card().includes('ip fund'), 'without a fund the wallet card is as it was');
  assert.match(card({ funds: 1, waitingWei: eth('0.0999') }), /ETH: 0\.2 \(\$314\.00\)\n📉 Dip fund: 0\.0999 of the ETH above waits for a dip \(\$156\.84\)\. Coins a fund bought are not in the total\./);
  assert.match(card({ funds: 2, waitingWei: eth('0.12') }), /📉 2 dip funds: 0\.12 of the ETH above waits/);
  assert.match(plainText(lowBalanceText(WALLET, { ...portfolio, eth: eth('0.1002') }, eth('0.0005'))), /Your wallet has 0\.1002 ETH, and the bot always keeps 0\.0005 ETH for gas\.\n/, 'without a fund the message is as it was');
  assert.match(plainText(lowBalanceText(WALLET, { ...portfolio, eth: eth('0.1002') }, eth('0.0005'), eth('0.0999'))), /Your wallet has 0\.1002 ETH\. 0\.0999 ETH of it belongs to your dip funds, and the bot always keeps 0\.0005 ETH for gas\. You can also take ETH out of a dip fund/);
  ok('the screens: the list, every step of opening, a fund in every state, closing, the messages, the wallet card; all valid for Telegram, whatever a coin calls itself');
}

console.log("\nUsers' dip funds self-test passed");
