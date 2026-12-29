// Two wallets of one person on a local fork of Ink (no real funds), with real trades: a fund for the same coin in each,
// next to airdrop farming in the first. Whatever happens in one wallet, nothing may move in the other.
// 1) In another terminal: anvil --fork-url https://rpc-gel.inkonchain.com --chain-id 57073
// 2) npx tsx scripts/dip-wallets-fork-test.ts
import assert from 'node:assert/strict';
import { createWalletClient, formatEther, http, parseEther, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { erc20Abi } from '../src/chain/abis.js';
import { ADDR } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db, dipOwner, type UserRow } from '../src/db.js';
import { findCoin, readPrice, type Coin } from '../src/farm/dip.js';
import { BusyError, FarmService } from '../src/farm/service.js';
import { DEFAULT_STRATEGY } from '../src/farm/types.js';
import { forkTools, keepMining, useInkFees } from './lib/fork.js';

const RPC = process.env.FORK_RPC_URL ?? 'http://127.0.0.1:8545';
const pub = makePublicClient(RPC);
pub.pollingInterval = 100;
const { anvil } = forkTools(pub);
const eth = parseEther;
const MINUTE = 60_000;
const RESERVE = eth('0.0005');
let skipped = 0;
const realNow = Date.now;
Date.now = () => realNow() + skipped;
const later = (minutes: number) => void (skipped += minutes * MINUTE);

const cfg = {
  ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, ADMIN_TELEGRAM_ID: 999, gasReserveWei: RESERVE, SWAP_SLIPPAGE_BPS: 100, REFERRAL_SHARE_PERCENT: 30, LP_ENABLED: 'off' as const, HOOK_ENABLED: 'off' as const,
  DIP_ENABLED: 'on' as const, DIP_WALLETS: 'on' as const, DIP_MAX_WALLETS: 3, DIP_PERCENT: 25, DIP_AVERAGE_DAYS: 1, DIP_BUY_PERCENT: 10, dipMaxBuyWei: eth('0.02'), dipMinBuyWei: eth('0.002'), DIP_SELL_AT_PERCENT: 100, DIP_TRADE_EVERY_MINUTES: 60,
  DIP_FEE_PERCENT: 0.5, dipFeePpm: 5000n, dipMaxFundWei: eth('1'), dipMinFundWei: eth('0.01'), DIP_MAX_FUNDS: 1, dipTestTradeWei: eth('0.0005'),
};
const began = realNow();
const ok = (msg: string) => console.log(`OK  ${msg} (${Math.round((realNow() - began) / 1000)}s)`);
const setEth = (who: Address, amount: bigint) => anvil('anvil_setBalance', [who, toHex(amount)]);
const balance = (who: Address) => pub.getBalance({ address: who });
const coins = (who: Address) => pub.readContract({ address: ADDR.INKCOME, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const near = (a: bigint, b: bigint, tolerance: bigint, msg: string) => assert.ok((a > b ? a - b : b - a) <= tolerance, `${msg}: ${formatEther(a)} vs ${formatEther(b)}`);
/** Everything about a wallet that another wallet's work must not change. */
const picture = async (db: Db, u: UserRow) => {
  const now = db.getUser(u.tgId)!;
  return {
    eth: await balance(u.address), coins: await coins(u.address), sent: await pub.getTransactionCount({ address: u.address }), set: db.dipReservedWei(u.tgId), active: now.active, owed: now.feeOwedWei,
    funds: db.openDipFunds(u.tgId).map((f) => [f.id, f.cashWei, db.openDipLots(dipOwner(f.id), f.coin).length]), runs: db.recentRuns(u.tgId, 100).length,
  };
};

async function main() {
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  useInkFees(RPC);
  keepMining(pub);

  const db = new Db(':memory:');
  const farm = new FarmService(cfg, db);
  (farm as unknown as { pub: typeof pub }).pub = pub;
  const keys = new Map<string, PrivateKeyAccount>();
  const sign = (account: PrivateKeyAccount) => createWalletClient({ account, chain: ink, transport: http(RPC) });
  const ctxFor = farm.ctxFor.bind(farm);
  // The key is looked up by the wallet's own Privy ID, as Privy does it: a mix-up of two wallets would fail here too.
  farm.ctxFor = (u) => ({ ...ctxFor(u), wallet: sign(keys.get(u.walletId)!), fetchRewards: async () => ({ usdc: null, points: null }) });
  const ownFund = privateKeyToAccount(generatePrivateKey());
  farm.dipFundWallet = async () => ({ wallet: sign(ownFund), address: ownFund.address });
  const key = (walletId: string) => {
    const a = privateKeyToAccount(generatePrivateKey());
    keys.set(walletId, a);
    return { walletId, address: a.address };
  };
  const person = async (tgId: number, amount: string, referredBy: number | null = null) => {
    const w = key(`w${tgId}`);
    db.insertUser({ tgId, ...w, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy }, 'dip');
    await setEth(w.address, eth(amount));
    await farm.rememberBalances(tgId);
    return db.getUser(tgId)!;
  };
  const friend = await person(5, '0.01');
  const one = await person(1, '0.3', 5);
  assert.equal(farm.nextWalletNo(1), 2);
  const two = db.addWallet(1, { walletNo: 2, ...key('w1-2') });
  await farm.rememberBalances(two.tgId);

  // ---------- A deposit, and a fund for the same coin in each wallet ----------
  assert.deepEqual(await farm.checkDeposits(), []);
  await setEth(two.address, eth('0.2'));
  const deposits = await farm.checkDeposits();
  assert.deepEqual(deposits.map((x) => [x.user.personTg, x.user.walletNo, x.eth]), [[1, 2, eth('0.2')]], 'ETH that arrives in the second wallet is told to its person');
  const found = await findCoin(pub, ADDR.INKCOME, { minBuyWei: cfg.dipMinBuyWei, maxBuyWei: cfg.dipMaxBuyWei });
  let other = await picture(db, two);
  const f1 = (await farm.openDipFund(one, found, eth('0.1'), 'balanced')).fund!;
  assert.deepEqual(await picture(db, two), other);
  other = await picture(db, one);
  assert.equal((await farm.dipOffer(two, ADDR.INKCOME)).freeWei, eth('0.1995'), "what is free in this wallet, whatever the other one's fund has");
  const f2 = (await farm.openDipFund(two, found, eth('0.15'), 'eager')).fund!;
  assert.deepEqual(await picture(db, one), other, 'opening one moved nothing in the other');
  await assert.rejects(farm.dipOffer(two, ADDR.INKCOME), /already have a fund for this coin/, 'still one fund per coin in one wallet');
  assert.deepEqual([db.dipState(dipOwner(f1.id), f1.coin).wallet, db.dipState(dipOwner(f2.id), f2.coin).wallet], [one.address, two.address]);
  ok('a deposit into the second wallet, and a fund for the same coin in both');

  // ---------- Airdrop farming runs in the first wallet only ----------
  other = await picture(db, two);
  const round = await farm.runUser(one, true);
  assert.ok(round.results.some((r) => r.action === 'Tydro: supply ETH'), 'a full round ran in the first wallet');
  assert.deepEqual(await picture(db, two), other, 'and nothing happened in the second');
  other = await picture(db, one);
  await assert.rejects(farm.runUser(two, true), /never farm/);
  assert.ok((await balance(one.address)) >= RESERVE + db.dipReservedWei(1));
  ok('airdrop farming: only ever the first wallet');

  // ---------- A dip: each fund buys in its own wallet ----------
  const pretend = async (coin: Coin, factor: number) => {
    const [p, now] = [(await readPrice(pub, coin))!, Date.now()];
    db.prunePrices(now + 1);
    for (let h = 1; h <= 25; h++) db.savePrice(coin.key, now - h * 60 * MINUTE + 1, p * factor);
    for (const m of [11, 6]) db.savePrice(coin.key, now - m * MINUTE, p);
  };
  await pretend(found.coin, 1.6);
  // While the first wallet is busy, the second goes on.
  const busy = (farm as unknown as { busy: Set<number> }).busy;
  busy.add(1);
  assert.deepEqual([farm.isBusy(1), farm.isBusy(two.tgId)], [true, false]);
  await assert.rejects(farm.dipTakeEth(one, f1.id, 'all'), BusyError);
  let events = await farm.checkDipFunds();
  assert.deepEqual(events.map((e) => [e.kind, e.fund!.id]), [['bought', f2.id]], 'the second wallet buys while the first is busy');
  assert.deepEqual(await picture(db, one), other, 'nothing moved in the first');
  busy.delete(1);
  other = await picture(db, two);
  await pretend(found.coin, 1.6);
  events = await farm.checkDipFunds();
  assert.deepEqual(events.map((e) => [e.kind, e.fund!.id]), [['bought', f1.id]]);
  assert.deepEqual(await picture(db, two), other);
  for (const [u, f] of [[one, f1], [two, f2]] as const) {
    const lots = db.openDipLots(dipOwner(f.id), f.coin);
    assert.deepEqual([lots.length, lots[0].coins], [1, await coins(u.address)], `wallet ${u.walletNo}: its coins are its own purchase`);
    assert.ok((await balance(u.address)) >= RESERVE + db.dipReservedWei(u.tgId), 'and what its fund has left is really there');
  }
  const paid = [f1, f2].reduce((a, f) => a + db.getDipFund(f.id)!.feesPaidWei, 0n);
  assert.ok(paid > 0n && db.referralStats(5).earnedWei > 0n && (await balance(friend.address)) > eth('0.01'), 'fees from both wallets go to INKCOME\'s fund and to the friend who invited them');
  ok('a dip: each fund buys in its own wallet with its own ETH, also while the other wallet is busy');

  // ---------- Emptying the second wallet leaves the first as it is ----------
  later(61);
  other = await picture(db, one);
  const [held, had] = [await coins(two.address), await balance(two.address)];
  const worth = (await farm.dipCloseQuote(db.getDipFund(f2.id)!)).wouldBringWei!;
  const out = privateKeyToAccount(generatePrivateKey()).address;
  // From another wallet of the same person the fund can't be closed: its lock and its signature are the wrong ones.
  await assert.rejects(farm.closeDipFund(one, f2.id, true), /closed already/);
  // Both wallets at the same moment: neither waits for the other.
  const [sentOut, taken] = await Promise.all([farm.send(two, out, 'everything'), farm.dipTakeEth(one, f1.id, eth('0.01'))]);
  assert.ok(held > 0n && sentOut.some((r) => r.action.startsWith('Dip fund: sell')) && taken.takenWei === eth('0.01'));
  near(await balance(out), had + worth, worth / 50n + eth('0.0003'), "the second wallet's ETH and what its coins brought arrived");
  assert.ok((await coins(two.address)) === 0n && (await balance(two.address)) < eth('0.0001') && db.openDipFunds(two.tgId).length === 0);
  const after = await picture(db, one);
  assert.deepEqual({ ...after, set: 0n, funds: [] }, { ...other, set: 0n, funds: [] }, 'nothing was sent from the first wallet, and it keeps its coins and its ETH');
  assert.deepEqual([after.set, db.openDipFunds(1).map((f) => f.id)], [other.set - eth('0.01'), [f1.id]], 'its fund is open, less the ETH that was taken out');
  // The first wallet's fund goes on, and the empty one can be used again.
  await pretend(found.coin, 2);
  assert.deepEqual((await farm.checkDipFunds()).map((e) => [e.kind, e.fund!.id]), [['bought', f1.id]]);
  await setEth(two.address, eth('0.05'));
  const again = (await farm.openDipFund(db.getUser(two.tgId)!, found, eth('0.03'), 'careful')).fund!;
  assert.deepEqual([again.tgId, db.openDipLots(dipOwner(again.id), again.coin)], [two.tgId, []]);
  const closed = await farm.closeDipFund(one, f1.id, true);
  assert.ok(closed.fund.closedHow === 'sold' && (await coins(one.address)) === 0n && db.openDipFunds(two.tgId).length === 1);
  ok('withdrawing everything from the second wallet: its coins are sold and its ETH sent; the first wallet, its coins and its fund stay as they were');

  console.log(`\nSeveral wallets fork test passed (${Math.round((realNow() - began) / 1000)}s)`);
  process.exit(0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
