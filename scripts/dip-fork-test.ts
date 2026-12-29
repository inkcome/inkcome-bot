// The dip fund on a local fork of Ink (no real funds): real purchases and sales of $INKCOME through Uniswap's
// router, decided by the fund's rule. The price history is written into the test's own database, so a dip can be
// staged without moving the market; the rise that sets off a sale is a real one, made by a whale on the fork.
// 1) In another terminal: anvil --fork-url https://rpc-gel.inkonchain.com --chain-id 57073
// 2) npx tsx scripts/dip-fork-test.ts
import assert from 'node:assert/strict';
import { createWalletClient, encodeFunctionData, formatEther, http, parseEther, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { erc20Abi, permit2Abi } from '../src/chain/abis.js';
import { ADDR } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { coinAmount, dipEventText, dipText } from '../src/dip-screens.js';
import { buyCoin, COINS, readPrice } from '../src/farm/dip.js';
import { DIP_FUND, FarmService } from '../src/farm/service.js';
import type { FarmCtx } from '../src/farm/types.js';
import { forkTools, keepMining, useInkFees } from './lib/fork.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

const RPC = process.env.FORK_RPC_URL ?? 'http://127.0.0.1:8545';
const pub = makePublicClient(RPC);
pub.pollingInterval = 100;
const { anvil } = forkTools(pub);
const HOUR = 3_600_000;
const MINUTE = 60_000;
const coin = COINS.inkcome;
const RESERVE = parseEther('0.0005');
/** The smallest contract that refuses every call. */
const BROKEN = '0x5f5ffd';

const ctxOf = (account: PrivateKeyAccount, dryRun = false): FarmCtx => ({ pub, wallet: createWalletClient({ account, chain: ink, transport: http(RPC) }), address: account.address, dryRun, gasReserveWei: RESERVE, slippageBps: 100 });
const settings = {
  ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, ADMIN_TELEGRAM_ID: 1, gasReserveWei: RESERVE, SWAP_SLIPPAGE_BPS: 100,
  DIP_ENABLED: 'admin' as 'off' | 'admin' | 'on', DIP_PERCENT: 25, DIP_AVERAGE_DAYS: 1, DIP_BUY_PERCENT: 10, dipMaxBuyWei: parseEther('0.02'), dipMinBuyWei: parseEther('0.002'), DIP_SELL_AT_PERCENT: 100, DIP_TRADE_EVERY_MINUTES: 60, DIP_CRASH_STOP_PERCENT: 50,
};
/** A fund with its own records and its own throwaway wallet (in place of the Privy wallet). */
function fund(over: Partial<typeof settings> = {}, account = privateKeyToAccount(generatePrivateKey())) {
  const db = new Db(':memory:');
  const farm = new FarmService({ ...settings, ...over }, db);
  (farm as unknown as { pub: typeof pub }).pub = pub;
  farm.dipFundWallet = async () => ({ wallet: createWalletClient({ account, chain: ink, transport: http(RPC) }), address: account.address });
  return { farm, db, account, address: account.address };
}
const setEth = (who: Address, amount: string) => anvil('anvil_setBalance', [who, toHex(parseEther(amount))]);
const eth = (who: Address) => pub.getBalance({ address: who });
const coins = (who: Address) => pub.readContract({ address: coin.address, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const sent = (who: Address) => pub.getTransactionCount({ address: who });
const price = async () => (await readPrice(pub, coin))!;
/**
 * Writes a price history into `db`: the last day at `factor` times today's price, and the last minutes at today's.
 * The hours are the ones the bot itself would fill in from the chain, so it finds nothing missing.
 */
async function pretend(db: Db, factor: number, now: number) {
  const p = await price();
  for (let h = 1; h <= 25; h++) db.savePrice(coin.key, now - h * HOUR + 1, p * factor);
  db.savePrice(coin.key, now - 11 * MINUTE, p);
  db.savePrice(coin.key, now - 6 * MINUTE, p);
  return p;
}
async function broken<T>(contract: Address, fn: () => Promise<T>): Promise<T> {
  const code = await pub.getCode({ address: contract });
  await anvil('anvil_setCode', [contract, BROKEN]);
  try {
    return await fn();
  } finally {
    await anvil('anvil_setCode', [contract, code]);
  }
}
const ok = (msg: string) => console.log(`OK  ${msg}`);
const prices = { eth: 1570, stable: 1 };

async function main() {
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  useInkFees(RPC);
  keepMining(pub);
  const t = Date.now();

  // ---------- 1. Switched off: nothing at all ----------
  const off = fund({ DIP_ENABLED: 'off' });
  await pretend(off.db, 1.5, t);
  await setEth(off.address, '0.1');
  const notesBefore = off.db.pricesSince(coin.key, 0).length;
  assert.equal(await off.farm.checkDip(t), null);
  assert.deepEqual([off.db.pricesSince(coin.key, 0).length, await sent(off.address), off.db.openDipLots(DIP_FUND, coin.key).length], [notesBefore, 0, 0]);
  ok('switched off: no price is noted and nothing is bought, even in a dip with ETH waiting');

  // ---------- 2. The price memory fills itself in from the chain ----------
  const fresh = fund();
  assert.equal(await fresh.farm.checkDip(t), null, 'an empty fund buys nothing');
  const notes = fresh.db.pricesSince(coin.key, 0);
  const now0 = await price();
  assert.ok(notes.length >= 20, `the last day's hourly prices came from the chain's history (${notes.length} notes)`);
  assert.ok(notes.every((n) => n.price > now0 / 10 && n.price < now0 * 10), 'and they are prices of this coin');
  assert.equal(notes.at(-1)!.at, t, 'plus the price just read');
  const real = await fresh.farm.dipStatus(t);
  assert.ok(real.market?.average, 'so there is an average right away');
  console.log(`    $INKCOME now: ${(real.market!.price * 1e6).toPrecision(4)} ETH per million; average of the last day: ${(real.market!.average! * 1e6).toPrecision(4)} (${((real.market!.price / real.market!.average! - 1) * 100).toFixed(1)}%)`);
  assert.equal(await fresh.farm.checkDip(t + MINUTE), null);
  assert.equal(fresh.db.pricesSince(coin.key, 0).length, notes.length, 'a minute later no second note: one every 5 minutes');
  assert.equal(await fresh.farm.checkDip(t + 5 * MINUTE), null);
  assert.equal(fresh.db.pricesSince(coin.key, 0).length, notes.length + 1);
  ok("the price memory: the missing hours come from the chain's own history, then one note every 5 minutes");

  // ---------- 3. No dip: it waits ----------
  const calm = fund();
  await pretend(calm.db, 1.0, t);
  await setEth(calm.address, '0.1');
  assert.equal(await calm.farm.checkDip(t), null);
  assert.equal((await calm.farm.dipStatus(t)).decision?.kind, 'wait');
  assert.equal(await sent(calm.address), 0);
  ok('no dip: the fund keeps its ETH and waits');

  // ---------- 4. A dip: it buys, in pieces, one an hour ----------
  const f = fund();
  const p0 = await pretend(f.db, 1.5, t); // the price is about a third under the last day's average
  await setEth(f.address, '0.0505'); // 0.05 ETH to buy with, the rest is the gas reserve
  let e = await f.farm.checkDip(t);
  assert.ok(e?.kind === 'bought' && e.result.hash, 'it buys');
  assert.equal(e.wei, parseEther('0.005'), 'a tenth of the waiting ETH');
  assert.ok(e.underPercent > 25 && e.underPercent < 40, `the dip it saw: ${e.underPercent.toFixed(1)}% under`);
  assert.equal(await coins(f.address), e.coins, 'the coins are in the fund');
  let lots = f.db.openDipLots(DIP_FUND, coin.key);
  assert.deepEqual([lots.length, lots[0].coins, lots[0].costWei, lots[0].buyTx], [1, e.coins, parseEther('0.005'), e.result.hash]);
  assert.ok(lots[0].buyPrice > p0 * 0.99 && lots[0].buyPrice < p0 * 1.03, 'bought at about the price it saw');
  console.log(`    bought ${coinAmount(e.coins, coin)} $INKCOME for 0.005 ETH`);
  assertValidTelegramHtml(dipEventText(e, prices));

  assert.equal(await f.farm.checkDip(t + 59 * MINUTE), null, 'not again within the hour');
  // The pause is in the database, not in the bot's memory: a bot that was restarted keeps to it.
  const restarted = new FarmService({ ...settings }, f.db);
  (restarted as unknown as { pub: typeof pub }).pub = pub;
  restarted.dipFundWallet = async () => ({ wallet: createWalletClient({ account: f.account, chain: ink, transport: http(RPC) }), address: f.address });
  assert.equal(await restarted.checkDip(t + 59 * MINUTE + 1000), null, 'nor after a restart');
  assert.equal(await sent(f.address), 1);
  e = await f.farm.checkDip(t + 61 * MINUTE);
  assert.ok(e?.kind === 'bought' && e.wei > parseEther('0.0044') && e.wei < parseEther('0.0045'), 'an hour later: a tenth of what is left');

  await setEth(f.address, '1.0005');
  e = await f.farm.checkDip(t + 122 * MINUTE);
  assert.ok(e?.kind === 'bought' && e.wei === parseEther('0.02'), 'a big fund still buys at most 0.02 ETH at a time');
  await setEth(f.address, '0.0015');
  assert.equal(await f.farm.checkDip(t + 183 * MINUTE), null, 'with less than 0.002 ETH waiting it buys nothing');
  assert.deepEqual((await f.farm.dipStatus(t + 183 * MINUTE)).decision, { kind: 'wait', why: 'no-cash' });
  lots = f.db.openDipLots(DIP_FUND, coin.key);
  assert.equal(lots.length, 3);
  assert.equal(await coins(f.address), lots.reduce((a, l) => a + l.coins, 0n), 'every coin in the fund belongs to a recorded purchase');
  assert.deepEqual(f.db.dipTotals(DIP_FUND, coin.key), { buys: 3, spentWei: lots.reduce((a, l) => a + l.costWei, 0n), sells: 0, soldCostWei: 0n, receivedWei: 0n });
  ok('a dip: it buys a tenth of its ETH, at most 0.02 ETH, at most once an hour, and stops when the ETH is used up');

  // ---------- 5. The price more than doubles: it sells, one purchase an hour, and the ETH waits again ----------
  const whale = privateKeyToAccount(generatePrivateKey());
  await setEth(whale.address, '1000');
  const target = Math.max(...lots.map((l) => l.buyPrice)) * 2.6;
  let pumped = 0;
  while ((await price()) < target) {
    assert.ok(pumped < 300, 'the whale could not double the price with 300 ETH');
    await buyCoin(ctxOf(whale), coin, parseEther('5'), []);
    pumped += 5;
  }
  console.log(`    a whale bought for ${pumped} ETH: the price is now ${((await price()) / p0).toFixed(2)} times what the fund paid`);
  await setEth(f.address, '0.0015');
  const sentBefore = await sent(f.address);
  assert.equal(await f.farm.checkDip(t + 244 * MINUTE), null, 'the first look after the jump sells nothing: it could be a spike');
  assert.equal(await sent(f.address), sentBefore);
  const ethBefore = await eth(f.address);
  e = await f.farm.checkDip(t + 250 * MINUTE);
  assert.ok(e?.kind === 'sold' && e.result.hash, 'six minutes later the price is still up: it sells');
  const cheapest = [...lots].sort((a, b) => a.buyPrice - b.buyPrice)[0];
  assert.deepEqual([e.coins, e.costWei], [cheapest.coins, cheapest.costWei], 'the purchase that was bought cheapest');
  assert.ok(e.receivedWei > (e.costWei * 22n) / 10n, `it brought more than double: ${formatEther(e.receivedWei)} ETH for ${formatEther(e.costWei)}`);
  assert.ok((await eth(f.address)) > ethBefore + (e.costWei * 2n), 'and the ETH is back in the fund, waiting for the next dip');
  assertValidTelegramHtml(dipEventText(e, prices));
  assert.equal(await pub.readContract({ address: coin.address, abi: erc20Abi, functionName: 'allowance', args: [f.address, ADDR.PERMIT2] }), 0n, 'nothing stays approved for Permit2');
  const [left] = await pub.readContract({ address: ADDR.PERMIT2, abi: permit2Abi, functionName: 'allowance', args: [f.address, coin.address, ADDR.UNIVERSAL_ROUTER] });
  assert.equal(left, 0n, 'nor for the router');
  assert.equal(await f.farm.checkDip(t + 300 * MINUTE), null, 'one sale an hour');
  e = await f.farm.checkDip(t + 311 * MINUTE);
  assert.ok(e?.kind === 'sold');
  e = await f.farm.checkDip(t + 372 * MINUTE);
  assert.ok(e?.kind === 'sold');
  assert.equal(await f.farm.checkDip(t + 433 * MINUTE), null, 'nothing left to sell, and no dip');
  const totals = f.db.dipTotals(DIP_FUND, coin.key);
  assert.deepEqual([totals.buys, totals.sells, totals.soldCostWei, f.db.openDipLots(DIP_FUND, coin.key).length, await coins(f.address)], [3, 3, totals.spentWei, 0, 0n]);
  assert.ok(totals.receivedWei > totals.spentWei * 2n);
  console.log(`    three purchases for ${formatEther(totals.spentWei)} ETH were sold for ${formatEther(totals.receivedWei)} ETH`);
  const after = await f.farm.dipStatus(t + 433 * MINUTE);
  assert.ok(after.cashWei > totals.spentWei * 2n, 'the fund has more ETH for the next dip than it started with');
  const screen = dipText(after, prices, { mode: 'admin', dryRun: false });
  assertValidTelegramHtml(screen);
  assert.match(screen.replace(/<[^>]+>/g, ''), /Bought 3 times for [\d.]+ ETH\. Sold 3 times for [\d.]+ ETH; those had cost [\d.]+ ETH \(\+[\d.]+ ETH\)/);
  assert.ok(screen.includes(f.address));
  ok('a rise: a jump is first watched, then each purchase is sold at more than double, one an hour, and the ETH waits for the next dip');

  // ---------- 6. A sale that would bring no more than the purchase cost is left alone ----------
  const g = fund();
  await pretend(g.db, 1.0, t + 433 * MINUTE);
  await setEth(g.address, '0.0105');
  const some = (await buyCoin(await g.farm.dipFundCtx(), coin, parseEther('0.005'), []))!;
  g.db.addDipLot({ owner: DIP_FUND, coin: coin.key, coins: some.coins, costWei: parseEther('10'), buyPrice: some.price / 10, boughtAt: t, buyTx: '0x01' });
  const sentG = await sent(g.address);
  assert.equal(await g.farm.checkDip(t + 433 * MINUTE), null);
  assert.deepEqual([await sent(g.address), g.db.openDipLots(DIP_FUND, coin.key).length, await coins(g.address)], [sentG, 1, some.coins], 'nothing was sent, not even an approval');
  // Such a purchase must not hold up the rest: in a dip the fund still buys.
  // (Without the crash stop: the made-up 10 ETH purchase would count as far more than half of this fund.)
  const g2 = fund({ DIP_CRASH_STOP_PERCENT: 100 }, g.account);
  await pretend(g2.db, 1.5, t + 433 * MINUTE);
  g2.db.addDipLot({ owner: DIP_FUND, coin: coin.key, coins: some.coins, costWei: parseEther('10'), buyPrice: some.price / 10, boughtAt: t, buyTx: '0x01' });
  await setEth(g.address, '0.0505');
  e = await g2.farm.checkDip(t + 433 * MINUTE);
  assert.ok(e?.kind === 'bought', 'it is passed over, and the dip is bought');
  assert.equal(g2.db.openDipLots(DIP_FUND, coin.key).length, 2);
  ok('a purchase whose sale would bring less than it cost stays in the fund, and does not stop the fund from buying');

  // ---------- 7. Coins that no purchase accounts for join the fund, as one record ----------
  const h = fund({}, g.account); // the same wallet with empty records, as after a lost record
  const pNow = await pretend(h.db, 1.2, t + 433 * MINUTE); // the average of the last day is about a fifth above today's price
  const inWallet = await coins(g.address);
  assert.equal(await h.farm.checkDip(t + 433 * MINUTE), null);
  let adopted = h.db.openDipLots(DIP_FUND, coin.key);
  assert.deepEqual([adopted.length, adopted[0].coins, adopted[0].buyTx], [1, inWallet, null]);
  assert.ok(adopted[0].buyPrice > pNow * 1.1 && adopted[0].buyPrice < pNow * 1.25, 'booked at the average, which is higher than today: never sold cheaper than the rule would have');
  assert.equal(h.db.lastDipTradeAt(DIP_FUND, coin.key), 0, 'finding coins is not a trade');
  assert.equal(await h.farm.checkDip(t + 439 * MINUTE), null);
  assert.equal(h.db.openDipLots(DIP_FUND, coin.key).length, 1, 'and they are counted once');
  // Someone sends the fund coins, three times: still one record, so gifts can't fill the fund with purchases of their own.
  const giver = ctxOf(whale);
  for (let i = 1; i <= 3; i++) {
    const gift = (await buyCoin(giver, coin, parseEther('0.004'), []))!.coins;
    await giver.wallet.sendTransaction({ account: whale, chain: ink, to: coin.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [g.address, gift] }) }).then((hash) => pub.waitForTransactionReceipt({ hash }));
    assert.equal(await h.farm.checkDip(t + (439 + 5 * i) * MINUTE), null);
  }
  adopted = h.db.openDipLots(DIP_FUND, coin.key);
  assert.deepEqual([adopted.length, adopted[0].coins], [1, await coins(g.address)], 'one record holds them all');
  // Dust is left alone.
  await giver.wallet.sendTransaction({ account: whale, chain: ink, to: coin.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [g.address, parseEther('100')] }) }).then((hash) => pub.waitForTransactionReceipt({ hash }));
  assert.equal(await h.farm.checkDip(t + 460 * MINUTE), null);
  adopted = h.db.openDipLots(DIP_FUND, coin.key);
  assert.deepEqual([adopted.length, (await coins(g.address)) - adopted[0].coins], [1, parseEther('100')], '100 coins (a few cents) are not recorded');
  ok('coins found in the wallet (sent to the fund, or bought just before a crash) become one record at a careful price, and dust is ignored');

  // ---------- 8. Trades that fail: two quick tries, then the admin is told once and it tries hourly ----------
  const k = fund();
  const T = t + 470 * MINUTE;
  await pretend(k.db, 1.5, T);
  await setEth(k.address, '0.0505');
  const routerCode = await pub.getCode({ address: ADDR.UNIVERSAL_ROUTER });
  await anvil('anvil_setCode', [ADDR.UNIVERSAL_ROUTER, BROKEN]);
  assert.equal(await k.farm.checkDip(T), null, 'the first failure is not reported: it is usually the network');
  assert.equal(await k.farm.checkDip(T + 4 * MINUTE), null, 'and not retried at once');
  assert.equal(await k.farm.checkDip(T + 5 * MINUTE), null, 'five minutes later: the second failure');
  assert.ok((await k.farm.dipStatus(T + 6 * MINUTE)).retryAt === T + 10 * MINUTE, 'the screen says when it tries again');
  e = await k.farm.checkDip(T + 10 * MINUTE);
  assert.ok(e?.kind === 'failed' && e.what === 'buy' && e.error.length > 0, 'the third failure in a row is reported');
  assertValidTelegramHtml(dipEventText(e, null));
  assert.deepEqual([await eth(k.address), await coins(k.address), k.db.openDipLots(DIP_FUND, coin.key).length, await sent(k.address)], [parseEther('0.0505'), 0n, 0, 0], 'nothing was sent and nothing was spent');
  assert.equal(await k.farm.checkDip(T + 30 * MINUTE), null);
  assert.equal(await k.farm.checkDip(T + 70 * MINUTE), null, 'an hour later it fails again, and is not reported a second time');
  await anvil('anvil_setCode', [ADDR.UNIVERSAL_ROUTER, routerCode]);
  assert.equal(await k.farm.checkDip(T + 100 * MINUTE), null, 'not before the next hour, although buying works again');
  e = await k.farm.checkDip(T + 130 * MINUTE);
  assert.ok(e?.kind === 'bought', 'then it buys');
  ok('a purchase that keeps failing: two quick tries, one message to the admin, then hourly tries, and nothing is spent');

  // A sale that fails must not hold up the other purchases.
  const two = fund();
  const T2 = t + 610 * MINUTE;
  const pT2 = await pretend(two.db, 1.0, T2);
  await setEth(two.address, '0.0205');
  const lotA = (await buyCoin(await two.farm.dipFundCtx(), coin, parseEther('0.005'), []))!;
  const lotB = (await buyCoin(await two.farm.dipFundCtx(), coin, parseEther('0.005'), []))!;
  // Recorded as bought far below today's price, so both have "risen enough"; A is the cheaper one and comes first.
  const idA = two.db.addDipLot({ owner: DIP_FUND, coin: coin.key, coins: lotA.coins, costWei: parseEther('0.001'), buyPrice: pT2 / 4, boughtAt: t, buyTx: '0x0a' });
  two.db.addDipLot({ owner: DIP_FUND, coin: coin.key, coins: lotB.coins, costWei: parseEther('0.001'), buyPrice: pT2 / 3, boughtAt: t, buyTx: '0x0b' });
  const sentTwo = await sent(two.address);
  await anvil('anvil_setCode', [ADDR.UNIVERSAL_ROUTER, BROKEN]);
  assert.equal(await two.farm.checkDip(T2), null, "A's sale fails at the swap, after its two approvals");
  await anvil('anvil_setCode', [ADDR.UNIVERSAL_ROUTER, routerCode]);
  assert.equal((await sent(two.address)) - sentTwo, 2, 'only the two approvals were sent');
  e = await two.farm.checkDip(T2 + 5 * MINUTE);
  assert.ok(e?.kind === 'sold' && e.coins === lotB.coins, 'five minutes later B is sold: A is left alone for an hour');
  assert.deepEqual(two.db.openDipLots(DIP_FUND, coin.key).map((l) => l.id), [idA]);
  e = await two.farm.checkDip(T2 + 66 * MINUTE);
  assert.ok(e?.kind === 'sold' && e.coins === lotA.coins, 'and A an hour later');
  assert.equal(await pub.readContract({ address: coin.address, abi: erc20Abi, functionName: 'allowance', args: [two.address, ADDR.PERMIT2] }), 0n, 'nothing stays approved');
  ok("a sale that fails after its approvals doesn't hold up the next purchase's sale, and is tried again an hour later");

  // Test mode with purchases waiting to be sold: the sale is simulated, the purchase stays.
  const dryTwo = fund({ DRY_RUN: true }, two.account);
  await pretend(dryTwo.db, 1.0, T2 + 70 * MINUTE);
  await setEth(two.address, '0.0105');
  const lotC = (await buyCoin(ctxOf(two.account), coin, parseEther('0.005'), []))!;
  dryTwo.db.addDipLot({ owner: DIP_FUND, coin: coin.key, coins: lotC.coins, costWei: parseEther('0.001'), buyPrice: pT2 / 4, boughtAt: t, buyTx: '0x0c' });
  const sentDry = await sent(two.address);
  assert.equal(await dryTwo.farm.checkDip(T2 + 70 * MINUTE), null);
  assert.deepEqual([await sent(two.address), dryTwo.db.openDipLots(DIP_FUND, coin.key).length, await coins(two.address)], [sentDry, 1, lotC.coins], 'no approval, no sale, no change in the records');
  ok('test mode with a purchase that could be sold: simulated only');

  // ---------- 8b. The worst moments: the trade goes through, but the bot can't write it down ----------
  // A purchase lands and the record fails (a crash, a full disk): the coins are found at the next look.
  const c = fund();
  await pretend(c.db, 1.5, t + 501 * MINUTE);
  await setEth(c.address, '0.0505');
  const add = c.db.addDipLot.bind(c.db);
  c.db.addDipLot = () => {
    c.db.addDipLot = add;
    throw new Error('disk full');
  };
  assert.equal(await c.farm.checkDip(t + 501 * MINUTE), null, 'the bot takes it for a failure');
  const landed = await coins(c.address);
  assert.ok(landed > 0n && c.db.openDipLots(DIP_FUND, coin.key).length === 0, 'although the coins did arrive');
  assert.equal(await c.farm.checkDip(t + 506 * MINUTE), null);
  let rec = c.db.openDipLots(DIP_FUND, coin.key);
  assert.deepEqual([rec.length, rec[0].coins, rec[0].buyTx], [1, landed, null], 'five minutes later they are in the records, once');
  assert.equal(await sent(c.address), 1, 'and nothing was bought a second time meanwhile');

  // A sale lands and the record fails: the purchase is written off at the next look, and never sold twice.
  const second = await c.farm.checkDip(t + 562 * MINUTE);
  assert.ok(second?.kind === 'bought', 'an hour later the dip is bought again, as the rule says');
  rec = c.db.openDipLots(DIP_FUND, coin.key);
  assert.equal(rec.length, 2);
  // The found coins were booked at the average (about 1.5 times the price then), the second purchase at the price itself.
  // The price jumps again, far enough for both.
  while ((await price()) < Math.max(...rec.map((l) => l.buyPrice)) * 2.4) await buyCoin(ctxOf(whale), coin, parseEther('5'), []);
  await c.farm.checkDip(t + 623 * MINUTE); // watched first
  const close = c.db.closeDipLot.bind(c.db);
  c.db.closeDipLot = () => {
    c.db.closeDipLot = close;
    throw new Error('disk full');
  };
  const ethC = await eth(c.address);
  assert.equal(await c.farm.checkDip(t + 629 * MINUTE), null, 'the bot takes it for a failure');
  assert.ok((await eth(c.address)) > ethC, 'the ETH from the sale did arrive');
  assert.equal(c.db.openDipLots(DIP_FUND, coin.key).length, 2, 'and the records still show both purchases');
  // A server that is behind the fund's last transaction answers "the wallet still has all its coins": not believed.
  const realPub = (c.farm as unknown as { pub: typeof pub }).pub;
  const stale = Object.assign(Object.create(realPub), { multicall: async () => [1n, await eth(c.address), rec[0].coins + rec[1].coins] });
  // The same after a restart: the block of the last transaction is in the database.
  const reborn = new FarmService({ ...settings }, c.db);
  (reborn as unknown as { pub: typeof pub }).pub = stale;
  reborn.dipFundWallet = async () => ({ wallet: createWalletClient({ account: c.account, chain: ink, transport: http(RPC) }), address: c.address });
  assert.equal(await reborn.checkDip(t + 633 * MINUTE), null);
  assert.equal(c.db.openDipLots(DIP_FUND, coin.key).length, 2, 'a restarted bot does not believe it either');
  (c.farm as unknown as { pub: typeof pub }).pub = stale;
  assert.equal(await c.farm.checkDip(t + 634 * MINUTE), null);
  assert.equal(c.db.openDipLots(DIP_FUND, coin.key).length, 2, 'an out-of-date answer changes nothing');
  (c.farm as unknown as { pub: typeof pub }).pub = realPub;
  assert.equal(await c.farm.checkDip(t + 639 * MINUTE), null);
  rec = c.db.openDipLots(DIP_FUND, coin.key);
  assert.equal(rec.length, 1, 'with a current answer the sold purchase is written off');
  assert.equal(await coins(c.address), rec[0].coins, 'the records match the wallet again');
  assert.deepEqual([c.db.dipTotals(DIP_FUND, coin.key).sells, c.db.lastDipTradeAt(DIP_FUND, coin.key)], [0, t + 629 * MINUTE], 'it is not counted as a sale, because what it brought is not known; but the pause counts from when it was sent');
  e = await c.farm.checkDip(t + 690 * MINUTE);
  assert.ok(e?.kind === 'sold' && e.coins === rec[0].coins, 'the other purchase is sold normally afterwards');
  assert.deepEqual([await coins(c.address), c.db.openDipLots(DIP_FUND, coin.key).length], [0n, 0]);
  ok('a trade that goes through but can\'t be written down: the records are put right from the wallet, nothing is bought or sold twice, and a lagging server is not believed');

  // The records are for one wallet. Under another wallet the fund does nothing, loudly.
  const other = new FarmService({ ...settings }, c.db);
  (other as unknown as { pub: typeof pub }).pub = pub;
  other.dipFundWallet = async () => ({ wallet: createWalletClient({ account: whale, chain: ink, transport: http(RPC) }), address: whale.address });
  await assert.rejects(other.checkDip(t + 700 * MINUTE), /records are for/);

  // ---------- 9. Test mode: simulated only ----------
  const dry = fund({ DRY_RUN: true });
  await pretend(dry.db, 1.5, t + 501 * MINUTE);
  await setEth(dry.address, '0.0505');
  assert.equal(await dry.farm.checkDip(t + 501 * MINUTE), null);
  assert.deepEqual([await sent(dry.address), await coins(dry.address), dry.db.openDipLots(DIP_FUND, coin.key).length], [0, 0n, 0]);
  assert.deepEqual((await dry.farm.dipStatus(t + 501 * MINUTE)).decision, { kind: 'buy', wei: parseEther('0.005') }, 'it would have bought');
  ok('test mode: the purchase is simulated, nothing is sent and nothing is recorded');

  console.log('\nDip fund fork test passed');
  process.exit(0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
