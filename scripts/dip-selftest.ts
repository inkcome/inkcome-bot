// The dip tool without a chain: the rule, the price memory, the records and the screen. Sends nothing.
// Run: npx tsx scripts/dip-selftest.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseEther } from 'viem';
import { loadConfig } from '../src/config.js';
import { Db, type DipLot } from '../src/db.js';
import { dipEventText, dipText } from '../src/dip-screens.js';
import { startDipWatcher } from '../src/dip-watcher.js';
import { COINS, decide, dipPrice, readMarket, sellPrice, type DipMarket, type DipRules, crashRoomWei, NO_FALL, stopPrice } from '../src/farm/dip.js';
import { DIP_FUND, FarmService, type DipStatus } from '../src/farm/service.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2027, 0, 10, 12);
const coin = COINS.inkcome;
const ok = (msg: string) => console.log(`OK  ${msg}`);

const rules: DipRules = { dipPercent: 25, averageDays: 7, buyPercent: 10, maxBuyWei: parseEther('0.02'), minBuyWei: parseEther('0.002'), sellAtPercent: 100, tradeEveryMs: HOUR };
const lot = (id: number, buyPrice: number, over: Partial<DipLot> = {}): DipLot => ({
  id, owner: DIP_FUND, coin: coin.key, coins: parseEther('1000000'), costWei: parseEther('0.02'), buyPrice, boughtAt: NOW - DAY, buyTx: '0xabc', soldAt: null, soldWei: null, sellTx: null, ...over,
});
/** Hourly notes at `price` for `days`, oldest first, ending just before NOW. */
const hourly = (days: number, price: number) => Array.from({ length: days * 24 }, (_, i) => ({ at: NOW - (days * 24 - i) * HOUR + 60_000, price }));

// ---------- The price memory ----------
{
  // Two days of history where seven are needed: no average, and the day it will be there.
  let m = readMarket(hourly(2, 1), 1, 7, NOW);
  assert.equal(m.average, null);
  assert.ok(Math.abs(m.readyAt! - (NOW + 5 * DAY)) < 2 * HOUR, 'ready when the oldest note is seven days old');
  assert.equal(readMarket([], 1, 7, NOW).average, null, 'no notes at all');

  // Seven days: the average. Every hour counts once, however many notes it has.
  m = readMarket(hourly(7, 2), 1, 7, NOW);
  assert.equal(m.average, 2);
  const crowded = [...hourly(7, 2), ...Array.from({ length: 50 }, (_, i) => ({ at: NOW - 30 * 60_000 + i * 1000, price: 1 }))].sort((a, b) => a.at - b.at);
  m = readMarket(crowded, 1, 7, NOW);
  assert.ok(m.average! > 1.98 && m.average! < 2, `fifty notes in one hour count as one hour: ${m.average}`);

  // Holes (the bot was down and the gaps were not filled): no average, and no date either, because it is not a matter of waiting.
  const holes = readMarket(hourly(7, 2).filter((_, i) => i % 3 === 0), 1, 7, NOW);
  assert.deepEqual([holes.average, holes.readyAt], [null, null]);
  assert.equal(readMarket(hourly(7, 2).filter((_, i) => i % 8 !== 0), 1, 7, NOW).average, null, 'an eighth of the hours missing is too much');
  assert.equal(readMarket(hourly(7, 2).filter((_, i) => i % 20 !== 0), 1, 7, NOW).average, 2, 'a twentieth is not');

  // The steady price is the middle one of the last three notes: one spike doesn't move it, two notes in a row do.
  const at = (minutesAgo: number, price: number) => ({ at: NOW - minutesAgo * 60_000, price });
  assert.equal(readMarket([at(10, 1), at(5, 1), at(0, 5)], 5, 7, NOW).steady, 1, 'the newest note is a spike so far');
  assert.equal(readMarket([at(10, 1), at(5, 5), at(0, 5)], 5, 7, NOW).steady, 5, 'five minutes later it has held');
  assert.equal(readMarket([at(15, 1), at(10, 5), at(5, 1), at(0, 1)], 1, 7, NOW).steady, 1, 'a spike that is over');
  assert.ok(Number.isNaN(readMarket([], 3, 7, NOW).steady) && Number.isNaN(readMarket([at(5, 1), at(0, 1)], 1, 7, NOW).steady), 'with fewer than three notes nothing is steady yet');
  ok('price memory: enough history or the day it will be there, an average where every hour counts once, a steady price');
}

// ---------- The rule ----------
{
  const market = (price: number, steady = price, average: number | null = 1): DipMarket => ({ price, steady, average, readyAt: average === null ? NOW + DAY : null });
  const eth = parseEther;
  const d = (m: DipMarket, cash: bigint, lots: DipLot[] = [], lastTradeAt = 0, r = rules) => decide(r, m, cash, lots, lastTradeAt, NOW);

  assert.equal(dipPrice(rules, 1), 0.75);
  assert.equal(sellPrice(rules, lot(1, 0.5)), 1);
  assert.deepEqual(d(market(0.76), eth('1')), { kind: 'wait', why: 'no-dip' }, '24% under is no dip');
  assert.deepEqual(d(market(0.75), eth('0.1')), { kind: 'buy', wei: eth('0.01') }, '25% under: a tenth of the waiting ETH');
  assert.deepEqual(d(market(0.5), eth('1')), { kind: 'buy', wei: eth('0.02') }, 'never more than the most per purchase');
  assert.deepEqual(d(market(0.5), eth('0.01')), { kind: 'buy', wei: eth('0.002') }, 'never less than the least');
  assert.deepEqual(d(market(0.5), eth('0.002')), { kind: 'buy', wei: eth('0.002') }, 'the last of it');
  assert.deepEqual(d(market(0.5), eth('0.0019')), { kind: 'wait', why: 'no-cash' });
  assert.deepEqual(d(market(0.5, 0.9), eth('1')), { kind: 'wait', why: 'no-dip' }, 'a price that fell a minute ago is not a dip yet');
  assert.deepEqual(d(market(0.9, 0.5), eth('1')), { kind: 'wait', why: 'no-dip' }, 'and one that already came back is none either');
  assert.deepEqual(d(market(0.5, 0.5, null), eth('1')), { kind: 'wait', why: 'history' }, 'without enough history there is no dip to speak of');
  assert.deepEqual(d(market(0.5), eth('1'), [], NOW - HOUR + 1000), { kind: 'wait', why: 'pause' }, 'one trade per hour');
  assert.equal(d(market(0.5), eth('1'), [], NOW - HOUR).kind, 'buy');

  // Selling: a purchase that doubled, the cheapest first, before any buying, and also without history.
  const [cheap, dear] = [lot(1, 0.3), lot(2, 0.45)];
  assert.deepEqual(d(market(1), eth('1'), [dear, cheap]), { kind: 'sell', lot: cheap });
  assert.deepEqual(d(market(0.7), eth('1'), [dear, cheap]), { kind: 'sell', lot: cheap }, 'selling comes before buying in the same dip');
  assert.equal(d(market(0.59), eth('0'), [dear, cheap]).kind, 'wait', 'not doubled yet');
  assert.deepEqual(d(market(0.95, 0.95, null), eth('0'), [dear]), { kind: 'sell', lot: dear }, 'selling needs no average');
  assert.equal(d(market(2, 0.5), eth('0'), [cheap]).kind, 'wait', 'a spike of a few minutes sells nothing');
  assert.deepEqual(d(market(2), eth('1'), [cheap], NOW - 1000), { kind: 'wait', why: 'pause' });
  // A reading that is no positive number never trades, in either direction.
  for (const broken of [market(0.5, Number.NaN), market(Number.NaN, 0.5), market(0, 0), market(0.5, 0.5, Number.NaN), market(5, Number.NaN)]) {
    assert.deepEqual(d(broken, eth('1'), [cheap]), { kind: 'wait', why: 'history' });
  }

  // Every number is a setting.
  const other: DipRules = { ...rules, dipPercent: 10, buyPercent: 50, maxBuyWei: eth('1'), sellAtPercent: 20, tradeEveryMs: 60_000 };
  assert.deepEqual(d(market(0.9), eth('0.4'), [], NOW - 61_000, other), { kind: 'buy', wei: eth('0.2') });
  assert.deepEqual(d(market(0.36), eth('0'), [cheap], 0, other), { kind: 'sell', lot: cheap });

  // The crash stop: in one fall at most this share of the fund's ETH, whatever is still waiting.
  const guarded: DipRules = { ...rules, crashStopPercent: 50 };
  const g = (cash: string, spent: string, stoppedOut = false, r = guarded, lots: DipLot[] = []) => decide(r, market(0.5), eth(cash), lots, 0, NOW, { spentWei: eth(spent), stoppedOut });
  assert.deepEqual(g('0.1', '0'), { kind: 'buy', wei: eth('0.01') }, 'at the start of a fall nothing changes');
  assert.deepEqual(g('0.06', '0.04'), { kind: 'buy', wei: eth('0.006') });
  assert.deepEqual(g('0.053', '0.047'), { kind: 'buy', wei: eth('0.003') }, 'the last purchase is cut down to what is still allowed');
  assert.deepEqual(g('0.0519', '0.0481'), { kind: 'wait', why: 'crash-stop' }, 'less than the smallest purchase is left: it stops');
  assert.deepEqual(g('0.04', '0.06'), { kind: 'wait', why: 'crash-stop' }, 'also when more was spent already (its owner took ETH out)');
  assert.deepEqual(g('0.001', '0.06'), { kind: 'wait', why: 'no-cash' });
  for (const off of [{ ...rules, crashStopPercent: 100 }, rules]) assert.deepEqual(g('0.04', '0.06', false, off), { kind: 'buy', wei: eth('0.004') }, 'switched off');
  assert.deepEqual(crashRoomWei(guarded, eth('0.06'), { spentWei: eth('0.04'), stoppedOut: false }), eth('0.01'));
  assert.equal(crashRoomWei(rules, eth('1'), NO_FALL), null);
  assert.deepEqual(decide(guarded, market(1), 0n, [cheap], 0, NOW, { spentWei: eth('1'), stoppedOut: true }), { kind: 'sell', lot: cheap }, 'it holds back purchases, never a sale');
  // A whole fall, purchase by purchase: it never spends more than half.
  for (const percent of [10, 25, 50, 75, 90]) {
    let [cash, spent, n] = [eth('0.3'), 0n, 0];
    for (;; n++) {
      const x = decide({ ...rules, crashStopPercent: percent }, market(0.5), cash, [], 0, NOW, { spentWei: spent, stoppedOut: false });
      if (x.kind !== 'buy') break;
      assert.ok(x.wei >= rules.minBuyWei && n < 1000);
      [cash, spent] = [cash - x.wei, spent + x.wei];
    }
    assert.ok(spent <= (eth('0.3') * BigInt(percent)) / 100n && spent > (eth('0.3') * BigInt(percent)) / 100n - rules.minBuyWei, `${percent}%: spent ${spent}`);
  }

  // The stop-loss: only when it is set, sells at a loss, the one furthest under first, and nothing is bought after it.
  const stops: DipRules = { ...rules, stopLossPercent: 30 };
  const [high, higher] = [lot(1, 1), lot(2, 1.2)];
  const s = (m: DipMarket, lots: DipLot[], last = 0, r = stops) => decide(r, m, eth('1'), lots, last, NOW);
  assert.equal(stopPrice(stops, high), 0.7);
  assert.equal(stopPrice(rules, high), null);
  assert.deepEqual(s(market(0.7), [high]), { kind: 'sell', lot: high, stop: true });
  assert.deepEqual(s(market(0.69), [high, higher]), { kind: 'sell', lot: higher, stop: true });
  assert.equal(s(market(0.71), [high]).kind, 'buy', 'not far enough under');
  assert.equal(s(market(0.7), [high], 0, rules).kind, 'buy', 'without a stop-loss nothing is ever sold at a loss');
  assert.notEqual(s(market(0.5, 0.9), [high]).kind, 'sell', 'a price that crashed a minute ago sells nothing yet');
  assert.deepEqual(s(market(0.65, 0.74), [high]), { kind: 'wait', why: 'stop-near' }, 'but nothing is bought into it either');
  assert.equal(s(market(0.65, 0.74), [high], 0, rules).kind, 'buy');
  assert.notEqual(s(market(0.9, 0.5), [high]).kind, 'sell');
  assert.deepEqual(s(market(0.6, 0.6, null), [high]), { kind: 'sell', lot: high, stop: true }, 'it needs no average');
  assert.equal(s(market(0.6), [high], NOW - 10 * 60_000).kind, 'sell', 'it does not wait for the hour between trades');
  assert.deepEqual(s(market(0.6), [high], NOW - 60_000), { kind: 'wait', why: 'pause' }, 'only a few minutes for the one before');
  for (const broken of [market(Number.NaN), market(0, 0), market(0.1, Number.NaN), market(Number.NaN, 0.1)]) assert.equal(s(broken, [high]).kind, 'wait', 'a broken reading never sells');
  assert.deepEqual(g('1', '0', true), { kind: 'wait', why: 'stopped-out' });

  // Buying paused: purchases stop, sales go on.
  const paused: DipRules = { ...rules, buying: false };
  assert.deepEqual(d(market(0.5), eth('1'), [], 0, paused), { kind: 'wait', why: 'buying-off' });
  assert.deepEqual(d(market(1), eth('1'), [cheap], 0, paused), { kind: 'sell', lot: cheap });
  ok('protection: the crash stop never lets one fall take more than its share, the stop-loss sells only when set, and a pause stops purchases but no sales');
  ok('the rule: when it buys, how much, when it sells, one trade per hour, spikes set nothing off, all numbers from settings');
}

// ---------- The settings ----------
{
  const service = (over: Record<string, unknown>) => new FarmService({ ...loadConfig(), ...over } as ReturnType<typeof loadConfig>, new Db(':memory:'));
  const base = loadConfig();
  const r = service({ DIP_PERCENT: 40, DIP_AVERAGE_DAYS: 3, DIP_BUY_PERCENT: 20, dipMaxBuyWei: parseEther('0.05'), dipMinBuyWei: parseEther('0.001'), DIP_SELL_AT_PERCENT: 50, DIP_TRADE_EVERY_MINUTES: 30 }).dipRules();
  assert.deepEqual(r, { dipPercent: 40, averageDays: 3, buyPercent: 20, maxBuyWei: parseEther('0.05'), minBuyWei: parseEther('0.001'), sellAtPercent: 50, tradeEveryMs: 30 * 60_000, crashStopPercent: 50 });
  assert.equal(service({ DIP_CRASH_STOP_PERCENT: 100 }).dipRules().crashStopPercent, 100, 'the crash stop can be switched off');
  const admin = base.ADMIN_TELEGRAM_ID ?? 1;
  const [off, adminOnly, on] = (['off', 'admin', 'on'] as const).map((DIP_ENABLED) => service({ DIP_ENABLED, ADMIN_TELEGRAM_ID: admin }));
  assert.deepEqual([off.dipAllowed(admin), adminOnly.dipAllowed(admin), adminOnly.dipAllowed(admin + 1), on.dipAllowed(admin + 1)], [false, true, false, true]);
  assert.equal(await off.checkDip(), null, 'off: nothing happens, and no wallet is made');
  // A setting that makes no sense stops the bot at the start with a message that names it, instead of trading by it.
  const tryStart = (env: Record<string, string>) => spawnSync('npx', ['tsx', '-e', "import('./src/config.js').then((m) => { const c = m.loadConfig(); console.log('STARTED', c.DIP_PERCENT, c.dipMaxBuyWei, c.DIP_ENABLED); })"], { encoding: 'utf8', env: { ...process.env, ...env } });
  const good = tryStart({ DIP_ENABLED: 'admin', DIP_PERCENT: '40', DIP_MAX_BUY_ETH: '0.05' });
  assert.match(good.stdout, /STARTED 40 50000000000000000n? admin/, good.stderr);
  for (const [bad, name] of [
    [{ DIP_PERCENT: '0' }, 'DIP_PERCENT'], [{ DIP_PERCENT: '150' }, 'DIP_PERCENT'], [{ DIP_PERCENT: '' }, 'DIP_PERCENT'], [{ DIP_MAX_BUY_ETH: 'lots' }, 'DIP_MAX_BUY_ETH'], [{ DIP_MAX_BUY_ETH: '0,02' }, 'DIP_MAX_BUY_ETH'],
    [{ DIP_MIN_BUY_ETH: '0' }, 'DIP_MIN_BUY_ETH'], [{ DIP_MIN_BUY_ETH: '0.05', DIP_MAX_BUY_ETH: '0.02' }, 'DIP_MIN_BUY_ETH'], [{ DIP_AVERAGE_DAYS: '0' }, 'DIP_AVERAGE_DAYS'],
    [{ DIP_SELL_AT_PERCENT: '-5' }, 'DIP_SELL_AT_PERCENT'], [{ DIP_TRADE_EVERY_MINUTES: '0' }, 'DIP_TRADE_EVERY_MINUTES'], [{ DIP_BUY_PERCENT: '101' }, 'DIP_BUY_PERCENT'], [{ DIP_CRASH_STOP_PERCENT: '0' }, 'DIP_CRASH_STOP_PERCENT'], [{ DIP_CRASH_STOP_PERCENT: '101' }, 'DIP_CRASH_STOP_PERCENT'],
  ] as const) {
    const r = tryStart({ DIP_ENABLED: 'admin', ...bad });
    assert.ok(r.status !== 0 && !r.stdout.includes('STARTED') && r.stderr.includes(name), `${JSON.stringify(bad)} must stop the start and name ${name}: ${r.stderr.slice(0, 200)}`);
  }
  const unknown = tryStart({ DIP_ENABLED: 'yes' });
  assert.ok(unknown.status !== 0 && unknown.stderr.includes('DIP_ENABLED'));
  // While the fund is off, a typo in one of its numbers must not take the whole bot down.
  assert.match(tryStart({ DIP_ENABLED: 'off', DIP_MAX_BUY_ETH: '0,02', DIP_PERCENT: '' }).stdout, /STARTED 25 100000000000000000n? off/);
  // Without the setting, or with it left empty, the fund is on for the admin: it works after a deploy by itself.
  for (const unset of [{}, { DIP_ENABLED: '' }, { DIP_ENABLED: ' ' }] as Record<string, string>[]) {
    assert.match(tryStart(unset).stdout, /STARTED 25 100000000000000000n? admin/, `with ${JSON.stringify(unset)} the fund is on for the admin`);
  }
  const typo = tryStart({ DIP_PERCENT: '900' });
  assert.ok(typo.status !== 0 && typo.stderr.includes('DIP_PERCENT'), 'and then its numbers are checked');
  ok('the settings reach the rule, off / admin / on show the screen to the right people, a setting that makes no sense stops the start, and only when the fund is switched on');
}

// ---------- The records ----------
{
  const db = new Db(':memory:');
  db.savePrice('inkcome', 1000, 1);
  db.savePrice('inkcome', 2000, 2);
  db.savePrice('inkcome', 2000, 3); // the same moment again replaces it
  db.savePrice('other', 500, 9);
  assert.deepEqual(db.pricesSince('inkcome', 0), [{ at: 1000, price: 1 }, { at: 2000, price: 3 }]);
  assert.deepEqual(db.pricesSince('inkcome', 1500), [{ at: 2000, price: 3 }]);
  assert.equal(db.oldestPriceAt('inkcome'), 1000);
  assert.equal(db.oldestPriceAt('nothing'), null);
  db.prunePrices(1500);
  assert.deepEqual([db.oldestPriceAt('inkcome'), db.oldestPriceAt('other')], [2000, null]);

  assert.equal(db.lastDipTradeAt(DIP_FUND, 'inkcome'), 0);
  const a = db.addDipLot({ owner: DIP_FUND, coin: 'inkcome', coins: 10n ** 24n, costWei: parseEther('0.02'), buyPrice: 2e-8, boughtAt: 5000, buyTx: '0x1' });
  const b = db.addDipLot({ owner: DIP_FUND, coin: 'inkcome', coins: 5n * 10n ** 23n, costWei: parseEther('0.01'), buyPrice: 2e-8, boughtAt: 6000, buyTx: '0x2' });
  const found = db.addDipLot({ owner: DIP_FUND, coin: 'inkcome', coins: 1n, costWei: 1n, buyPrice: 2e-8, boughtAt: 9000, buyTx: null });
  db.addDipLot({ owner: 'tg-7', coin: 'inkcome', coins: 1n, costWei: 1n, buyPrice: 1, boughtAt: 9500, buyTx: '0x9' });
  assert.deepEqual(db.openDipLots(DIP_FUND, 'inkcome').map((l) => l.id), [a, b, found], "the fund's own, oldest first");
  assert.equal(db.lastDipTradeAt(DIP_FUND, 'inkcome'), 6000, 'coins that were only found are no trade');
  db.closeDipLot(a, parseEther('0.041'), 7000, '0x3');
  db.closeDipLot(a, 1n, 8000, '0x4'); // a second time changes nothing
  assert.deepEqual(db.openDipLots(DIP_FUND, 'inkcome').map((l) => l.id), [b, found]);
  assert.equal(db.lastDipTradeAt(DIP_FUND, 'inkcome'), 7000);
  assert.deepEqual(db.dipTotals(DIP_FUND, 'inkcome'), { buys: 2, spentWei: parseEther('0.03'), sells: 1, soldCostWei: parseEther('0.02'), receivedWei: parseEther('0.041') });
  // A purchase whose coins are gone is written off (no sale's transaction): no sale in the totals, no trade for the pause.
  db.resizeDipLot(b, 2n * 10n ** 23n, parseEther('0.004'), 2e-8);
  assert.deepEqual(db.openDipLots(DIP_FUND, 'inkcome').map((l) => [l.id, l.coins, l.costWei]), [[b, 2n * 10n ** 23n, parseEther('0.004')], [found, 1n, 1n]]);
  db.closeDipLot(b, parseEther('0.004'), 9900, null);
  assert.equal(db.lastDipTradeAt(DIP_FUND, 'inkcome'), 7000);
  assert.deepEqual([db.dipTotals(DIP_FUND, 'inkcome').sells, db.dipTotals(DIP_FUND, 'inkcome').receivedWei], [1, parseEther('0.041')]);
  // What is not a purchase: the wallet the records are for, the last swap that was sent, the last transaction's block.
  assert.deepEqual(db.dipState(DIP_FUND, 'inkcome'), { wallet: null, lastAttemptAt: 0, lastTxBlock: 0n, pendingBuyWei: 0n });
  db.setDipState(DIP_FUND, 'inkcome', { wallet: '0xabc' });
  db.setDipState(DIP_FUND, 'inkcome', { lastAttemptAt: 12_000 });
  db.setDipState(DIP_FUND, 'inkcome', { lastTxBlock: 64_000_000n });
  assert.deepEqual(db.dipState(DIP_FUND, 'inkcome'), { wallet: '0xabc', lastAttemptAt: 12_000, lastTxBlock: 64_000_000n, pendingBuyWei: 0n });
  assert.equal(db.lastDipTradeAt(DIP_FUND, 'inkcome'), 12_000, 'a swap that was sent counts for the pause, also when it was never seen to go through');
  assert.deepEqual(db.dipState('tg-7', 'inkcome'), { wallet: null, lastAttemptAt: 0, lastTxBlock: 0n, pendingBuyWei: 0n }, 'each owner apart');
  ok('the records: prices, purchases, sales, totals, each owner apart');
}

// ---------- The screen ----------
{
  const wallet = '0x00000000000000000000000000000000000F00D5' as const;
  const status = (over: Partial<DipStatus>): DipStatus => ({
    coin, rules, wallet, ethWei: parseEther('0.0505'), cashWei: parseEther('0.05'), gasReserveWei: parseEther('0.0005'), coinsHeld: 0n,
    market: { price: 1.666e-8, steady: 1.666e-8, average: 1.9e-8, readyAt: null }, decision: { kind: 'wait', why: 'no-dip' }, lots: [],
    totals: { buys: 0, spentWei: 0n, sells: 0, soldCostWei: 0n, receivedWei: 0n }, loadingHistory: false, retryAt: 0, ...over,
  });
  const prices = { eth: 1570, stable: 1 };
  const show = (s: DipStatus, admin?: Parameters<typeof dipText>[2]) => {
    const html = dipText(s, prices, admin);
    assertValidTelegramHtml(html);
    return html.replace(/<[^>]+>/g, '');
  };

  let t = show(status({}));
  assert.match(t, /25% or more under its 7-day average[\s\S]*10% of its waiting ETH at a time \(at least 0\.002, at most 0\.02 ETH\)[\s\S]*every hour[\s\S]*has doubled[\s\S]*Nothing is taken out/);
  assert.match(t, /Price: 0\.01666 ETH per million \$INKCOME\n7-day average: 0\.019, so the price is 12\.3% under it\n🟡 Waiting for a dip\. It buys below 0\.01425 ETH per million/);
  assert.match(t, /ETH waiting for a dip: 0\.05 ETH \(\$78\.50\)\n\$INKCOME: none yet[\s\S]*No purchase yet\./);
  assert.ok(!t.includes('Only you see this') && t.includes('no promise'));

  t = show(status({ market: { price: 1.666e-8, steady: 1.666e-8, average: null, readyAt: Date.UTC(2026, 11, 30, 21, 16) } }));
  assert.match(t, /Not buying yet\. The fund needs 7 days of price history[\s\S]*from 2026-12-30 21:16 UTC/);
  assert.match(show(status({ market: { price: 1.666e-8, steady: 1.666e-8, average: null, readyAt: null } })), /Not buying right now\. The bot's price history for this coin has holes/);
  assert.match(show(status({ loadingHistory: true, market: { price: 1.666e-8, steady: 1.666e-8, average: null, readyAt: NOW } })), /has just started and is still reading this coin's price history/);

  const held = [lot(1, 1.2e-8), lot(2, 1.4e-8)];
  t = show(status({
    decision: { kind: 'buy', wei: parseEther('0.005') }, coinsHeld: parseEther('2000000'), lots: held,
    totals: { buys: 3, spentWei: parseEther('0.06'), sells: 1, soldCostWei: parseEther('0.02'), receivedWei: parseEther('0.041') },
  }));
  assert.match(t, /🟢 A dip\. The fund buys for 0\.005 ETH next\.\n/);
  assert.match(show(status({ decision: { kind: 'buy', wei: parseEther('0.005') }, retryAt: Date.UTC(2027, 0, 10, 13, 5) })), /buys for 0\.005 ETH next\. The last try didn't work; the next one is at 2027-01-10 13:05 UTC\./);
  assert.match(t, /\$INKCOME: 2,000,000, worth about 0\.03332 ETH \(\$52\.31\)\nIn 2 purchases\. The next one is sold at 0\.024 ETH per million\./);
  assert.match(t, /Bought 3 times for 0\.06 ETH\. Sold once for 0\.041 ETH; those had cost 0\.02 ETH \(\+0\.021 ETH\)\./);

  assert.match(show(status({ decision: { kind: 'wait', why: 'no-cash' } })), /A dip, but nothing to buy with\. The fund needs at least 0\.002 ETH/);
  assert.match(show(status({ decision: { kind: 'wait', why: 'pause' } })), /traded less than an hour ago/);
  assert.match(show(status({ decision: { kind: 'sell', lot: held[0] } })), /A purchase has risen enough\. The fund sells it next\./);
  assert.match(show(status({ rules: { ...rules, tradeEveryMs: 60_000 }, decision: { kind: 'wait', why: 'pause' } })), /every minute[\s\S]*traded less than a minute ago/);
  assert.match(show(status({ market: null, decision: null })), /gives no price for \$INKCOME right now/);
  assert.match(show(status({ rules: { ...rules, sellAtPercent: 30, tradeEveryMs: 2 * HOUR, averageDays: 0.5 } })), /0\.5-day average[\s\S]*every 2 hours[\s\S]*is 30% above what it was bought at/);

  t = show(status({}), { mode: 'admin', dryRun: true });
  assert.match(t, /Only you see this \(admin\)\nDip fund: working, and only you can see this screen \(test mode: it only simulates\)[\s\S]*0x00000000000000000000000000000000000F00D5[\s\S]*no command that takes ETH or coins out[\s\S]*0\.0005 ETH always stays there for gas/);

  const result = { action: 'x', hash: '0xabc' as const, costWei: 1n, dryRun: false };
  for (const e of [
    { kind: 'bought', coin, coins: parseEther('1151623'), wei: parseEther('0.02'), underPercent: 27.345, result },
    { kind: 'sold', coin, coins: parseEther('1151623'), costWei: parseEther('0.02'), receivedWei: parseEther('0.041'), result },
    { kind: 'sold', coin, coins: parseEther('5'), costWei: parseEther('0.02'), receivedWei: parseEther('0.019'), result },
    { kind: 'failed', coin, what: 'sell', error: 'reverted: <unknown> & more' },
    { kind: 'failed', coin, what: 'buy', error: 'x' },
    { kind: 'failed', coin, what: 'sell', error: 'Execution reverted with reason: custom error 0xf96fb071: \u0000\u0000\u0001\u00ff\u0010.' },
  ] as const) {
    assertValidTelegramHtml(dipEventText(e, prices));
    assertValidTelegramHtml(dipEventText(e, null));
  }
  assert.match(dipEventText({ kind: 'bought', coin, coins: parseEther('1151623'), wei: parseEther('0.02'), underPercent: 27.345, result }, prices), /bought 1,151,623 \$INKCOME[\s\S]*for 0\.02 ETH \(\$31\.40\)\. The price is 27\.3% under its average/);
  assert.match(dipEventText({ kind: 'failed', coin, what: 'sell', error: 'custom error 0xf96fb071: \u0000\u0001\u00ff.' }, null), /The last answer was:\ncustom error 0xf96fb071: \.\nThe fund's ETH and coins stay/);
  assert.match(dipEventText({ kind: 'sold', coin, coins: 1n, costWei: parseEther('0.02'), receivedWei: parseEther('0.041'), result }, null), /had cost 0\.02 ETH: <b>\+0\.021 ETH<\/b>\. The ETH waits for the next dip/);
  ok('the screen and the messages: every state reads right and is valid for Telegram');
}

// ---------- The timer ----------
{
  // A look that takes longer than the timer's interval is not started a second time; a look that fails, and a message
  // that can't be delivered, don't stop the timer.
  let running = 0;
  let most = 0;
  let looks = 0;
  let told = 0;
  const farm = {
    checkDip: async () => {
      looks++;
      running++;
      most = Math.max(most, running);
      await sleep(40);
      running--;
      if (looks === 2) throw new Error('the RPC is down');
      return looks === 3 || looks === 4 ? ({ kind: 'failed', coin, what: 'buy', error: 'x' } as const) : null;
    },
    checkDipFunds: async () => [],
  };
  const stop = startDipWatcher({ farm, everySeconds: 0.01, onEvent: async () => { told++; if (told === 1) throw new Error('Telegram is down'); } });
  await sleep(400);
  stop();
  const after = looks;
  await sleep(100);
  assert.equal(most, 1, 'never two looks at once');
  assert.ok(after >= 5 && told === 2, `it carried on after a failed look and an undelivered message (${after} looks, ${told} messages)`);
  assert.equal(looks, after, 'and stops when told to');
  ok('the timer: one look at a time, and neither a failed look nor an undelivered message stops it');
}

console.log('\nDip tool self-test passed');
