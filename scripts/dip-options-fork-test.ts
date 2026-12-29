// The options of users' dip funds on a local fork of Ink (no real funds), with real trades: their own numbers, the
// crash stop and a longer average (part "buying"), the stop-loss (part "stop"), and profits that go back to the wallet
// (part "profits"). Each part needs a fork of its own, so they can run at the same time.
// 1) In another terminal: anvil --fork-url https://rpc-gel.inkonchain.com --chain-id 57073
// 2) npx tsx scripts/dip-options-fork-test.ts buying   (or: stop, or: profits)
import assert from 'node:assert/strict';
import { createWalletClient, formatEther, http, parseEther, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { erc20Abi } from '../src/chain/abis.js';
import { ADDR } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db, dipOwner, type DipFundRow } from '../src/db.js';
import { dipFundText } from '../src/dip-fund-screens.js';
import { dipEventText } from '../src/dip-screens.js';
import { buyCoin, COINS, findCoin, readPrice, sellCoins, type FundOptions } from '../src/farm/dip.js';
import { DIP_FUND, FarmService, type DipEvent } from '../src/farm/service.js';
import { DEFAULT_STRATEGY, type FarmCtx } from '../src/farm/types.js';
import { forkTools, keepMining, useInkFees } from './lib/fork.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

const RPC = process.env.FORK_RPC_URL ?? 'http://127.0.0.1:8545';
const pub = makePublicClient(RPC);
pub.pollingInterval = 100;
const { anvil } = forkTools(pub);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RESERVE = parseEther('0.0005');
const eth = parseEther;
const coin = COINS.inkcome;
const KBTC: Address = '0x73E0C0d45E048D25Fc26Fa3159b0aA04BfA4Db98';
const prices = { eth: 1570, stable: 1 };

let skipped = 0;
const realNow = Date.now;
Date.now = () => realNow() + skipped;
const later = (minutes: number) => void (skipped += minutes * MINUTE);

const settings = {
  ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, ADMIN_TELEGRAM_ID: 1, gasReserveWei: RESERVE, SWAP_SLIPPAGE_BPS: 100, LP_ENABLED: 'off' as const, HOOK_ENABLED: 'off' as const,
  DIP_ENABLED: 'on' as const, DIP_PERCENT: 25, DIP_AVERAGE_DAYS: 1, DIP_BUY_PERCENT: 10, dipMaxBuyWei: eth('0.02'), dipMinBuyWei: eth('0.002'), DIP_SELL_AT_PERCENT: 100, DIP_TRADE_EVERY_MINUTES: 60, DIP_CRASH_STOP_PERCENT: 50,
  DIP_FEE_PERCENT: 0.5, dipFeePpm: 5000n, dipMaxFundWei: eth('1'), dipMinFundWei: eth('0.01'), DIP_MAX_FUNDS: 3, dipTestTradeWei: eth('0.0005'),
};
const setEth = (who: Address, amount: string) => anvil('anvil_setBalance', [who, toHex(parseEther(amount))]);
const balance = (who: Address) => pub.getBalance({ address: who });
const coins = (who: Address) => pub.readContract({ address: coin.address, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const price = async () => (await readPrice(pub, coin))!;
const signer = (account: PrivateKeyAccount) => createWalletClient({ account, chain: ink, transport: http(RPC) });

const db = new Db(':memory:');
const keys = new Map<number, PrivateKeyAccount>();
const ownFund = privateKeyToAccount(generatePrivateKey());
/** A bot that has just started: nothing in its memory but the database. */
function start(): FarmService {
  const farm = new FarmService(settings, db);
  (farm as unknown as { pub: typeof pub }).pub = pub;
  const ctxFor = farm.ctxFor.bind(farm);
  farm.ctxFor = (u) => ({ ...ctxFor(u), wallet: signer(keys.get(u.tgId)!) });
  farm.dipFundWallet = async () => ({ wallet: signer(ownFund), address: ownFund.address });
  return farm;
}
async function user(tgId: number, amount: string) {
  const account = privateKeyToAccount(generatePrivateKey());
  keys.set(tgId, account);
  db.insertUser({ tgId, walletId: `w${tgId}`, address: account.address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  await setEth(account.address, amount);
  return db.getUser(tgId)!;
}
/** The last day at `factor` times today's price, and the last minutes at today's: above 1 a dip, below 1 a recovery. */
async function pretend(factor: number) {
  const [p, now] = [await price(), Date.now()];
  db.prunePrices(now + 1);
  for (let h = 1; h <= 25; h++) db.savePrice(coin.key, now - h * HOUR + 1, p * factor);
  for (const m of [11, 6]) db.savePrice(coin.key, now - m * MINUTE, p);
}
const lots = (f: DipFundRow) => db.openDipLots(dipOwner(f.id), coin.key);
const fresh = (f: DipFundRow) => db.getDipFund(f.id)!;
const valid = (e: DipEvent) => assertValidTelegramHtml(dipEventText(e, prices, 0.5));
const outside = async (tgId: number) => (await balance(db.getUser(tgId)!.address)) - db.dipReservedWei(tgId);
const near = (a: bigint, b: bigint, by: bigint, msg: string) => assert.ok((a > b ? a - b : b - a) <= by, `${msg}: ${formatEther(a)} vs ${formatEther(b)}`);
const began = realNow();
const ok = (msg: string) => console.log(`OK  ${msg} (${Math.round((realNow() - began) / 1000)}s)`);
const found = () => findCoin(pub, ADDR.INKCOME, { minBuyWei: settings.dipMinBuyWei, maxBuyWei: settings.dipMaxBuyWei });

async function buying() {
  let farm = start();
  const u = await user(1, '0.3');
  const options: FundOptions = { dipPercent: 40, buyPercent: 20, maxBuyEth: 0.01, tradeEveryMinutes: 10, crashStopPercent: 25 };
  const f = (await farm.openDipFund(u, await found(), eth('0.1'), 'balanced', options)).fund!;
  assert.deepEqual(f.options, options);
  // INKCOME's own fund next to it, with the crash stop from the settings.
  await setEth(ownFund.address, '0.0125');

  await pretend(1.5); // a third under: the style would buy, this fund waits for 40%
  assert.deepEqual(await farm.checkDipFunds(), []);
  await pretend(2);
  const spent: bigint[] = [];
  let held: DipEvent | undefined;
  for (let i = 0; i < 6 && !held; i++) {
    for (const e of await farm.checkDipFunds()) {
      valid(e);
      if (e.kind === 'bought') spent.push(e.wei);
      else held = e;
    }
    later(11);
  }
  assert.deepEqual(spent.slice(0, 2), [eth('0.01'), eth('0.01')], "20% of the ETH, cut down to the owner's own most per purchase, ten minutes apart");
  const total = spent.reduce((a, w) => a + w, 0n);
  assert.ok(total <= eth('0.025') && total > eth('0.0225'), `a quarter of the fund and no more: ${formatEther(total)} ETH in ${spent.length} purchases`);
  assert.ok(held?.kind === 'crash-stop' && held.fund?.id === f.id && held.spentWei === total && held.percent === 25, 'then the owner is told that it stopped');
  farm = start(); // a restart: it neither buys nor tells them again
  assert.deepEqual(await farm.checkDipFunds(), []);
  const status = await farm.dipFundStatus(fresh(f));
  assert.deepEqual(status.decision, { kind: 'wait', why: 'crash-stop' });
  assertValidTelegramHtml(dipFundText(status, prices, settings));
  // The price is back at its average: the fall is over, and the next one has its own quarter.
  await pretend(0.95);
  assert.deepEqual(await farm.checkDipFunds(), []);
  later(11);
  await pretend(2);
  const again = await farm.checkDipFunds();
  assert.deepEqual(again.map((e) => e.kind), ['bought'], 'after a recovery it buys the next fall');
  assert.equal(await coins(u.address), lots(f).reduce((a, l) => a + l.coins, 0n), 'the records match the wallet');
  ok(`own numbers and the crash stop: ${spent.length} purchases took ${formatEther(total)} of 0.1 ETH, one message, still stopped after a restart, and it buys again after a recovery`);

  // Buying paused by the owner: nothing, however deep the dip.
  farm.setDipOptions(u, f.id, { buying: false });
  later(11);
  assert.deepEqual(await farm.checkDipFunds(), []);
  farm.setDipOptions(u, f.id, { buying: true });
  assert.deepEqual((await farm.checkDipFunds()).map((e) => e.kind), ['bought']);
  ok('buying paused and switched on again');

  // INKCOME's own fund: 0.012 ETH, so half of it is three purchases of the smallest size.
  const own: DipEvent[] = [];
  for (let i = 0; i < 6; i++) {
    const e = await farm.checkDip();
    if (e) own.push(e);
    later(61);
  }
  own.forEach(valid);
  assert.deepEqual(own.map((e) => e.kind).slice(-1), ['crash-stop'], `it stops too: ${own.map((e) => e.kind).join(', ')}`);
  const ownSpent = db.openDipLots(DIP_FUND, coin.key).reduce((a, l) => a + l.costWei, 0n);
  assert.ok(ownSpent >= eth('0.004') && ownSpent <= eth('0.0061'), `half of its ETH at most: ${formatEther(ownSpent)}`);
  assert.equal(own.at(-1)!.fund, undefined, 'and that is told to the admin');
  ok("INKCOME's own fund stops at half of its ETH");

  // A longer average: the bot reads that much history from the chain, and trades by it.
  const kbtc = await farm.dipOffer(u, KBTC);
  assert.ok(kbtc.historyDays >= 3, `kBTC has ${kbtc.historyDays} days of history`);
  const k = (await farm.openDipFund(u, kbtc, eth('0.02'), 'balanced', { averageDays: 3 })).fund!;
  await farm.checkDipFunds();
  const notes = db.pricesSince(k.coin, Date.now() - 3 * 24 * HOUR);
  const market = (await farm.dipFundStatus(k)).market!;
  assert.ok(notes.length >= 66 && market.average !== null, `three days of hourly prices came from the chain (${notes.length})`);
  ok(`a three-day average for a fund, next to one-day averages: ${notes.length} prices read from the chain's history`);
}

async function whaleCtx(ethToSpend: number): Promise<FarmCtx> {
  const whale = privateKeyToAccount(generatePrivateKey());
  await setEth(whale.address, '1000');
  const big: FarmCtx = { pub, wallet: signer(whale), address: whale.address, dryRun: false, gasReserveWei: RESERVE, slippageBps: 500 };
  for (let spent = 0; spent < ethToSpend; spent += 5) await buyCoin(big, coin, eth('5'), []);
  return big;
}

async function stop() {
  const farm = start();
  const big = await whaleCtx(10); // what it sells again below

  const [u1, u2] = [await user(1, '0.2'), await user(2, '0.2')];
  const guarded = (await farm.openDipFund(u1, await found(), eth('0.1'), 'balanced', { stopLossPercent: 20, tradeEveryMinutes: 10 })).fund!;
  const plain = (await farm.openDipFund(u2, await found(), eth('0.1'), 'balanced', { tradeEveryMinutes: 10 })).fund!;
  await pretend(1.5);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await farm.checkDipFunds()).map((e) => e.kind), ['bought', 'bought']);
    later(11);
  }
  const costs = lots(guarded).map((l) => l.costWei);
  const out1 = await outside(1);

  // A real fall: the whale sells until the price is a third under what the funds paid.
  const paid = Math.min(...lots(guarded).map((l) => l.buyPrice));
  for (let i = 0; i < 40 && (await price()) > paid * 0.68; i++) await sellCoins(big, coin, (await coins(big.address)) / 12n, 0n, []);
  assert.ok((await price()) <= paid * 0.7, 'the whale crashed the price');
  let events = await farm.checkDipFunds();
  assert.ok(events.every((e) => e.kind !== 'sold' && e.fund!.id !== guarded.id), 'the first look after a crash sells nothing, it could be a spike, and the fund with the stop-loss does not buy into it');
  assert.deepEqual((await farm.dipFundStatus(fresh(guarded))).decision, { kind: 'wait', why: 'stop-near' });
  later(6);
  events = await farm.checkDipFunds();
  events.forEach(valid);
  let sold = events.filter((e) => e.kind === 'sold') as Extract<DipEvent, { kind: 'sold' }>[];
  assert.deepEqual(sold.map((e) => [e.fund!.id, e.stop]), [[guarded.id, true]], 'six minutes later the stop-loss sells, and only in the fund that has one');
  assert.ok(sold[0].receivedWei < sold[0].costWei && sold[0].receivedWei > sold[0].costWei / 2n, `at a loss: ${formatEther(sold[0].costWei)} ETH became ${formatEther(sold[0].receivedWei)}`);
  // The next sale fails at first (the router is broken for a moment). It is tried again five minutes later.
  later(6);
  const code = await pub.getCode({ address: ADDR.UNIVERSAL_ROUTER });
  await anvil('anvil_setCode', [ADDR.UNIVERSAL_ROUTER, '0x5f5ffd']);
  // Broken for longer: its owner is told at the third failure, and it keeps trying every five minutes, not every hour.
  const failed: DipEvent[] = [];
  for (let i = 0; i < 4; i++) {
    failed.push(...(await farm.checkDipFunds()).filter((e) => e.fund!.id === guarded.id));
    const { retryAt } = await farm.dipFundStatus(fresh(guarded));
    assert.ok(retryAt > Date.now() && retryAt <= Date.now() + 5 * MINUTE, `failure ${i + 1}: the next try is within five minutes (${retryAt} at ${Date.now()})`);
    later(6);
  }
  failed.forEach(valid);
  assert.ok(failed.length === 1 && failed[0].kind === 'failed' && failed[0].stop && /every 5 minutes/.test(dipEventText(failed[0], prices)), 'told once');
  await anvil('anvil_setCode', [ADDR.UNIVERSAL_ROUTER, code]);
  assert.equal(lots(guarded).length, 1);
  sold = (await farm.checkDipFunds()).filter((e) => e.kind === 'sold') as typeof sold;
  assert.deepEqual([sold.length, lots(guarded).length, await coins(u1.address)], [1, 0, 0n], 'the second purchase follows a few minutes later, without waiting for the pause');
  const totals = db.dipTotals(dipOwner(guarded.id), coin.key);
  assert.deepEqual([totals.sells, totals.soldCostWei], [2, costs[0] + costs[1]]);
  near(await outside(1), out1, eth('0.000002'), 'the sales, gas and fees are all inside the fund');
  // It must not buy the same fall again, also after a restart. After a recovery it does.
  await pretend(2);
  later(11);
  const reborn = start();
  assert.ok((await reborn.checkDipFunds()).every((e) => e.fund!.id !== guarded.id), 'stopped out: it does not buy the same fall again');
  assert.deepEqual((await reborn.dipFundStatus(fresh(guarded))).decision, { kind: 'wait', why: 'stopped-out' });
  await pretend(0.95);
  await reborn.checkDipFunds();
  later(11);
  await pretend(2);
  assert.ok((await reborn.checkDipFunds()).some((e) => e.kind === 'bought' && e.fund!.id === guarded.id), 'after a recovery it buys again');
  ok(`the stop-loss: ${formatEther(costs[0] + costs[1])} ETH of purchases were sold for ${formatEther(totals.receivedWei)}, the fund without one held on, and nothing was bought again in the same fall`);

  assert.ok(lots(plain).length >= 2);
}

async function profits() {
  const farm = start();
  const big = await whaleCtx(0);
  const plain = (await farm.openDipFund(await user(2, '0.2'), await found(), eth('0.1'), 'balanced', { sellAtPercent: 20, tradeEveryMinutes: 10, profits: 'free' })).fund!;
  await pretend(1.5);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await farm.checkDipFunds()).map((e) => e.kind), ['bought']);
    later(11);
  }
  // A real rise: the profit goes back to the wallet, what the purchase cost stays in the fund.
  const dearest = Math.max(...lots(plain).map((l) => l.buyPrice));
  for (let i = 0; i < 60 && (await price()) < dearest * 1.35; i++) await buyCoin(big, coin, eth('2'), []);
  assert.deepEqual(await farm.checkDipFunds(), [], 'the jump is watched first');
  later(6);
  const [before, out2] = [fresh(plain), await outside(2)];
  const events = await farm.checkDipFunds();
  events.forEach(valid);
  const s = events.find((e) => e.kind === 'sold' && e.fund!.id === plain.id) as Extract<DipEvent, { kind: 'sold' }>;
  assert.ok(s, 'six minutes later it sells');
  const profit = s.receivedWei - (s.receivedWei * 5n) / 1000n - s.costWei;
  assert.ok(profit > 0n && s.freedWei === profit, 'the profit after our fee is what is freed');
  const after = fresh(plain);
  assert.equal(after.takenOutWei - before.takenOutWei, profit);
  assert.ok(after.cashWei - before.cashWei <= s.costWei && after.cashWei - before.cashWei > s.costWei - eth('0.0002'), 'the fund has back what the purchase cost, less gas');
  near((await outside(2)) - out2, profit, eth('0.000002'), 'and the profit is really free in the wallet');
  ok(`profits to the wallet: ${formatEther(s.costWei)} ETH became ${formatEther(s.receivedWei)}, and ${formatEther(profit)} ETH of it is free`);
}

async function main() {
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  const part = process.argv[2];
  const parts: Record<string, () => Promise<void>> = { buying, stop, profits };
  assert.ok(part && Object.hasOwn(parts, part), `say which part: ${Object.keys(parts).join(', ')}`);
  useInkFees(RPC);
  keepMining(pub);
  await parts[part]();
  console.log(`\nDip fund options fork test (${part}) passed (${Math.round((realNow() - began) / 1000)}s)`);
  process.exit(0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
