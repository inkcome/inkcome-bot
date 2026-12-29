// Users' own dip funds (stage 2) on a local fork of Ink (no real funds): real coins, real pools, real trades. A fund is
// opened with its test trade, buys a staged dip and sells a real rise in its owner's own wallet, next to airdrop
// farming, and is closed again. The price history is written into the test's own database, so a dip can be staged
// without moving the market; the rise is a real one, made by a whale on the fork.
// 1) In another terminal: anvil --fork-url https://rpc-gel.inkonchain.com --chain-id 57073
// 2) npx tsx scripts/dip-funds-fork-test.ts
import assert from 'node:assert/strict';
import { createWalletClient, encodeFunctionData, formatEther, http, parseEther, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { erc20Abi } from '../src/chain/abis.js';
import { ADDR, INKCOME_POOL } from '../src/chain/addresses.js';
import { MULTICALL3 } from '../src/chain/balances.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db, dipOwner, type DipFundRow } from '../src/db.js';
import { dipFundText } from '../src/dip-fund-screens.js';
import { dipEventText } from '../src/dip-screens.js';
import { buyCoin, coinKey, CoinProblem, CoinRefused, findCoin, readPrice, type Coin } from '../src/farm/dip.js';
import { DIP_FUND, FarmService, UNSEEN_TX, type DipEvent } from '../src/farm/service.js';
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
/** A long-lived coin with a plain Uniswap v4 pool against ETH (fee 0.3%, tick spacing 60), and 8 decimals. */
const KBTC: Address = '0x73E0C0d45E048D25Fc26Fa3159b0aA04BfA4Db98';
/** A real token that has no pool against plain ETH the bot can use. */
const GHO: Address = '0xfc421aD3C883Bf9E7C4f42dE845C4e4405799e73';
/** The smallest contract that refuses every call. */
const BROKEN = '0x5f5ffd';
const prices = { eth: 1570, stable: 1 };

// The bot's clock can be moved forward; the fund looks at "now".
let skipped = 0;
const realNow = Date.now;
Date.now = () => realNow() + skipped;
const later = (minutes: number) => void (skipped += minutes * MINUTE);

const settings = {
  ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, ADMIN_TELEGRAM_ID: 1, gasReserveWei: RESERVE, SWAP_SLIPPAGE_BPS: 100, REFERRAL_SHARE_PERCENT: 30,
  LP_ENABLED: 'off' as 'off' | 'admin' | 'on', HOOK_ENABLED: 'off' as const,
  DIP_ENABLED: 'on' as 'off' | 'admin' | 'on', DIP_PERCENT: 25, DIP_AVERAGE_DAYS: 1, DIP_BUY_PERCENT: 10, dipMaxBuyWei: eth('0.02'), dipMinBuyWei: eth('0.002'), DIP_SELL_AT_PERCENT: 100, DIP_TRADE_EVERY_MINUTES: 60,
  DIP_FEE_PERCENT: 0.5, dipFeePpm: 5000n, dipMaxFundWei: eth('1'), dipMinFundWei: eth('0.01'), DIP_MAX_FUNDS: 3, dipTestTradeWei: eth('0.0005'),
};

/** A bot with its own records. Users sign with throwaway keys in place of their Privy wallets, and so does INKCOME's own fund. */
function world(over: Partial<typeof settings> = {}, db = new Db(':memory:'), keys = new Map<number, PrivateKeyAccount>(), ownFund = privateKeyToAccount(generatePrivateKey())) {
  const farm = new FarmService({ ...settings, ...over }, db);
  (farm as unknown as { pub: typeof pub }).pub = pub;
  const ctxFor = farm.ctxFor.bind(farm);
  farm.ctxFor = (u) => ({ ...ctxFor(u), wallet: createWalletClient({ account: keys.get(u.tgId)!, chain: ink, transport: http(RPC) }), fetchRewards: async () => ({ usdc: null, points: null }) });
  farm.dipFundWallet = async () => ({ wallet: createWalletClient({ account: ownFund, chain: ink, transport: http(RPC) }), address: ownFund.address });
  const user = async (tgId: number, ethAmount: string, referredBy: number | null = null) => {
    const account = privateKeyToAccount(generatePrivateKey());
    keys.set(tgId, account);
    db.insertUser({ tgId, walletId: `w${tgId}`, address: account.address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy });
    await setEth(account.address, ethAmount);
    await farm.rememberBalances(tgId);
    return db.getUser(tgId)!;
  };
  /** The same records and wallets under another bot: a restart, or other settings. */
  const again = (other: Partial<typeof settings> = {}) => world({ ...over, ...other }, db, keys, ownFund);
  return { farm, db, keys, ownFund: ownFund.address, user, again };
}
const ctxOf = (account: PrivateKeyAccount): FarmCtx => ({ pub, wallet: createWalletClient({ account, chain: ink, transport: http(RPC) }), address: account.address, dryRun: false, gasReserveWei: RESERVE, slippageBps: 100 });
const setEth = (who: Address, amount: string) => anvil('anvil_setBalance', [who, toHex(parseEther(amount))]);
const balance = (who: Address) => pub.getBalance({ address: who });
const coins = (coin: Address, who: Address) => pub.readContract({ address: coin, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const sent = (who: Address) => pub.getTransactionCount({ address: who });
const price = async (coin: Coin) => (await readPrice(pub, coin))!;
/**
 * Writes a price history into `db`: the last day at `factor` times today's price, and the last minutes at today's.
 * With `fresh` every older note (of all coins) is thrown away first, so that an earlier staging doesn't blur this one.
 */
async function pretend(db: Db, coin: Coin, factor: number, fresh = false) {
  const [p, now] = [await price(coin), Date.now()];
  if (fresh) db.prunePrices(now + 1);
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
const sizes = { minBuyWei: settings.dipMinBuyWei, maxBuyWei: settings.dipMaxBuyWei };
const began = realNow();
const ok = (msg: string) => console.log(`OK  ${msg} (${Math.round((realNow() - began) / 1000)}s)`);
/**
 * What a transaction's receipt says it cost and what really leaves the wallet differ by a few billionths of an ETH on
 * the local copy. So "exactly" here means: to within a millionth of an ETH.
 */
const DRIFT = parseEther('0.000001');
const same = (a: bigint, b: bigint, msg: string) => near(a, b, DRIFT, msg);
const near = (a: bigint, b: bigint, tolerance: bigint, msg: string) => assert.ok((a > b ? a - b : b - a) <= tolerance, `${msg}: ${formatEther(a)} vs ${formatEther(b)}`);
const fundOf = (e: DipEvent | undefined) => e!.fund!;
const valid = (e: DipEvent) => assertValidTelegramHtml(dipEventText(e, prices, 0.5));

async function main() {
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  useInkFees(RPC);
  keepMining(pub);

  // ---------- 1. Finding a coin's pool ----------
  const inkcome = await findCoin(pub, ADDR.INKCOME, sizes);
  assert.deepEqual([inkcome.kind, inkcome.coin.key, inkcome.coin.decimals, inkcome.coin.pool], ['hookit', 'inkcome', 18, { ...INKCOME_POOL }], "$INKCOME: its hookit pool, under the name stage 1 gave it");
  assert.ok(inkcome.coin.symbol.length > 0 && inkcome.name.length > 0);
  near(BigInt(Math.round(inkcome.price * 1e24)), BigInt(Math.round((await price(inkcome.coin)) * 1e24)), BigInt(Math.round(inkcome.price * 1e21)), 'the price it shows is the price the fund reads');
  assert.ok(inkcome.impactMinPercent >= 0 && inkcome.impactMaxPercent > inkcome.impactMinPercent && inkcome.impactMaxPercent < 20, `a bigger purchase moves the price more: ${inkcome.impactMinPercent.toFixed(2)}% and ${inkcome.impactMaxPercent.toFixed(2)}%`);
  const kbtc = await findCoin(pub, KBTC.toLowerCase() as Address, sizes);
  assert.deepEqual([kbtc.kind, kbtc.coin.symbol, kbtc.coin.decimals, kbtc.coin.key, kbtc.coin.address], ['Uniswap v4', 'kBTC', 8, coinKey(KBTC, kbtc.coin.pool), KBTC], 'kBTC: a plain Uniswap v4 pool, 8 decimals, found from an address typed in lower case');
  assert.deepEqual([kbtc.coin.pool.hooks, kbtc.coin.pool.currency0], ['0x0000000000000000000000000000000000000000', '0x0000000000000000000000000000000000000000']);
  assert.ok(kbtc.price > 1 && kbtc.price < 1000, `one kBTC costs ${kbtc.price.toFixed(1)} ETH`);
  console.log(`    $INKCOME (${inkcome.coin.symbol}): hookit, 0.02 ETH moves it ${inkcome.impactMaxPercent.toFixed(2)}%. kBTC: Uniswap v4 fee ${kbtc.coin.pool.fee / 10_000}%, tick spacing ${kbtc.coin.pool.tickSpacing}, 0.02 ETH moves it ${kbtc.impactMaxPercent.toFixed(2)}%`);
  for (const [address, why] of [
    [ADDR.USDC, /uses this token for airdrop farming/], [ADDR.WETH, /uses this token for airdrop farming/], [privateKeyToAccount(generatePrivateKey()).address, /no coin at this address/],
    [MULTICALL3, /doesn't answer like a coin/], [GHO, /found no pool the bot can trade this coin in|can't both buy and sell/],
  ] as const) {
    await assert.rejects(findCoin(pub, address, sizes), (err) => err instanceof CoinProblem && why.test(err.message), `${address} must be refused with ${why}`);
  }
  ok('finding a coin: $INKCOME on hookit, kBTC on a plain Uniswap v4 pool; the bot\'s own tokens, an address without a coin, a contract that is no coin and a coin without a usable pool are refused in plain words');

  // ---------- 2. What a user is offered, and who may open a fund ----------
  const w = world({ DIP_MAX_FUNDS: 2 });
  const { farm, db } = w;
  const referrer = await w.user(5, '0.01');
  const u1 = await w.user(1, '0.3', 5);
  const u2 = await w.user(2, '0.0305');
  const u3 = await w.user(3, '0.06');
  const [a1, a2, a3] = [u1.address, u2.address, u3.address];
  const offer = await farm.dipOffer(u1, ADDR.INKCOME);
  assert.deepEqual([offer.freeWei, offer.minWei, offer.maxWei, offer.testWei, offer.feePercent, offer.oldEnough, offer.heldCoins], [eth('0.2995'), eth('0.01'), eth('0.2995'), eth('0.0005'), 0.5, true, 0n]);
  await setEth(a1, '5');
  assert.equal((await farm.dipOffer(u1, ADDR.INKCOME)).maxWei, eth('1'), 'never more than the most a fund may have');
  await setEth(a1, '0.3');
  assert.equal((await w.again({ DIP_AVERAGE_DAYS: 60 }).farm.dipOffer(u1, ADDR.INKCOME)).oldEnough, false, 'a coin younger than the average needs is said to be');
  const adminOnly = w.again({ DIP_ENABLED: 'admin' }).farm;
  assert.equal((await adminOnly.dipOffer(u1, ADDR.INKCOME)).coin.key, 'inkcome', 'with "admin" the admin can');
  await assert.rejects(adminOnly.dipOffer(u2, ADDR.INKCOME), (err) => err instanceof CoinProblem && /closed right now/.test(err.message), 'and nobody else');
  await assert.rejects(adminOnly.openDipFund(u2, inkcome, eth('0.02'), 'balanced'), /closed right now/);
  await assert.rejects(w.again({ DIP_ENABLED: 'off' }).farm.openDipFund(u1, inkcome, eth('0.02'), 'balanced'), /closed right now/);
  assert.equal(await sent(a2), 0);
  ok('what a user is offered: the free ETH in their wallet, the least and the most, whether the coin is old enough; "admin" lets only the admin open a fund');

  // ---------- 3. Opening: the test trade first ----------
  await assert.rejects(farm.openDipFund(u1, inkcome, eth('0.005'), 'balanced'), /opened with 0\.01 to 1 ETH/);
  await assert.rejects(farm.openDipFund(u1, inkcome, eth('2'), 'balanced'), /opened with 0\.01 to 1 ETH/);
  await assert.rejects(farm.openDipFund(u1, inkcome, eth('0.2996'), 'balanced'), /not that much free ETH/);
  assert.equal(await sent(a1), 0, 'none of these sent anything');
  let opened = await farm.openDipFund(u1, inkcome, eth('0.1'), 'balanced');
  const f1 = opened.fund!;
  assert.deepEqual(opened.results.map((r) => r.action), [`Dip fund: test purchase of ${inkcome.coin.symbol}`, `Approve ${inkcome.coin.symbol} for Permit2`, `Permit2: approve ${inkcome.coin.symbol} for Uniswap`, `Dip fund: test sale of ${inkcome.coin.symbol}`]);
  assert.ok(opened.results.every((r) => r.hash) && (await sent(a1)) === 4, 'four real transactions: buy, two approvals, sell');
  assert.equal(await coins(ADDR.INKCOME, a1), 0n, 'the test trade leaves no coins behind');
  assert.ok(opened.testCostWei > eth('0.000005') && opened.testCostWei < eth('0.0002'), `the test trade cost ${formatEther(opened.testCostWei)} ETH: the pool's 1% each way, and gas`);
  same(await balance(a1), eth('0.3') - opened.testCostWei, 'and that is what left the wallet');
  assert.deepEqual([f1.tgId, f1.coin, f1.symbol, f1.preset, f1.cashWei, f1.putInWei, f1.testCostWei, f1.closedAt], [1, 'inkcome', inkcome.coin.symbol, 'balanced', eth('0.1') - opened.testCostWei, eth('0.1'), opened.testCostWei, null]);
  assert.equal(db.dipState(dipOwner(f1.id), 'inkcome').wallet, a1);
  assert.deepEqual(db.recentRuns(1, 4).map((r) => r.status), ['ok', 'ok', 'ok', 'ok'], "the test trade is in the user's history");
  await assert.rejects(farm.openDipFund(u1, inkcome, eth('0.05'), 'balanced'), /already have a fund for this coin/);
  await assert.rejects(farm.dipOffer(u1, ADDR.INKCOME), (err) => err instanceof CoinProblem && /already have a fund for this coin/.test(err.message));
  // A second fund, for a coin on a plain Uniswap v4 pool, in the eager style.
  opened = await farm.openDipFund(u1, kbtc, eth('0.05'), 'eager');
  const f1k = opened.fund!;
  assert.deepEqual([f1k.coin, f1k.decimals, f1k.preset, await coins(KBTC, a1)], [kbtc.coin.key, 8, 'eager', 0n]);
  assert.ok(opened.testCostWei < eth('0.0002'), `kBTC's test trade cost ${formatEther(opened.testCostWei)} ETH`);
  await assert.rejects(farm.dipOffer(u1, GHO), (err) => err instanceof CoinProblem && /already have 2 funds, which is the most/.test(err.message), 'two funds are the most here');
  assert.equal(db.dipReservedWei(1), f1.cashWei + f1k.cashWei);
  assert.equal(await farm.dipFreeWei(u1), (await balance(a1)) - RESERVE - f1.cashWei - f1k.cashWei, 'what is free for another fund: not the gas reserve, and not what the two funds have');
  /** ETH in a wallet that belongs to no fund. A fund's trades must never change it. */
  const outside = async (tgId: number, address: Address) => (await balance(address)) - db.dipReservedWei(tgId);
  same(await outside(1, a1), eth('0.3') - eth('0.15'), 'opening two funds moved nothing but their own ETH');

  // A coin that can't be sold again gets no fund. (Permit2, which every sale goes through, refuses for a moment.)
  const sentBefore = await sent(a2);
  await assert.rejects(broken(ADDR.PERMIT2, () => farm.openDipFund(u2, inkcome, eth('0.02'), 'balanced')), (err) => err instanceof CoinRefused && /could not sell it again/.test(err.message) && /stay in your wallet/.test(err.message));
  assert.equal(db.openDipFunds(2).length, 0, 'no fund');
  assert.equal((await farm.dipOffer(u2, ADDR.INKCOME)).heldCoins, await coins(ADDR.INKCOME, a2), 'coins that are in the wallet already are told before a fund opens: they will be the fund\'s');
  assert.ok((await coins(ADDR.INKCOME, a2)) > 0n && (await sent(a2)) - sentBefore === 2, 'the test purchase and one approval went through, the sale did not');
  assert.ok(eth('0.0305') - (await balance(a2)) < eth('0.0007'), 'and no more than the test amount is gone');
  assert.ok(db.recentRuns(2, 3).some((r) => r.status === 'error' && /could not sell/.test(r.error ?? '')), "it is in the user's history as an error");
  // Test mode: the purchase is simulated, nothing is sent, and no fund is opened.
  const dryWorld = w.again({ DRY_RUN: true });
  const simulated = await dryWorld.farm.openDipFund(u3, inkcome, eth('0.02'), 'balanced');
  assert.deepEqual([simulated.fund, simulated.results.map((r) => r.dryRun), await sent(a3), db.openDipFunds(3).length], [null, [true], 0, 0]);
  ok('opening: limits first, then a real test trade (bought and sold straight back) that costs a few cents; a coin that can\'t be sold is refused; test mode opens nothing');

  // ---------- 4. Airdrop farming and a fund share one wallet ----------
  const second = (await farm.openDipFund(u2, inkcome, eth('0.02'), 'balanced')).fund!;
  const third = (await farm.openDipFund(u3, inkcome, eth('0.0595'), 'careful')).fund!; // everything this wallet has above the gas reserve
  assert.equal(farm.ctxFor(u1).gasReserveWei, RESERVE + db.dipReservedWei(1), 'farming sees the funds\' ETH as part of its reserve');
  const before4 = await balance(a1);
  const round = await farm.runUser(u1, true);
  const p = await farm.portfolio(u1);
  assert.ok(round.results.some((r) => r.action === 'Tydro: supply ETH') && round.results.some((r) => r.action.includes('swap ETH')), `a full round ran: ${round.results.map((r) => r.action).join(', ')}`);
  const farmable = before4 - RESERVE - db.dipReservedWei(1);
  near(p.tydroWeth, (farmable * 75n) / 100n, farmable / 50n, 'it supplied 75% of the ETH that is free for farming, not of the whole wallet');
  assert.ok(p.eth >= RESERVE + db.dipReservedWei(1), `and the funds' ETH is still in the wallet: ${formatEther(p.eth)} ETH there, ${formatEther(db.dipReservedWei(1))} belong to the funds`);
  assert.deepEqual([db.getDipFund(f1.id)!.cashWei, db.getDipFund(f1k.id)!.cashWei], [f1.cashWei, f1k.cashWei], 'the round changed nothing in the funds');
  // A wallet whose ETH is all in a fund has nothing to farm with, and is told why.
  const empty = await farm.runUser(u3, true);
  assert.equal(empty.lowBalance, true);
  assert.match(empty.notes.join(' '), /ETH of it belongs to your dip funds and 0\.0005 ETH is kept for gas, so nothing is left for airdrop farming/);
  assert.equal(await sent(a3), 4, 'nothing but the test trade was ever sent from it');
  assert.equal((await farm.lpOffer(u1)).freeWei, (await balance(a1)) - RESERVE - db.dipReservedWei(1), "yield farming is offered only what isn't a fund's either");
  ok('airdrop farming next to two funds: a full round uses only the ETH that is free, and a wallet with everything in a fund farms nothing');

  // ---------- 5. A dip: every fund buys, in its owner's wallet, and pays our fee ----------
  await setEth(w.ownFund, '0.0505'); // INKCOME's own fund has ETH too
  const pInk = await pretend(db, inkcome.coin, 1.5); // a third under the last day's average: a dip for every style but the careful one
  await pretend(db, kbtc.coin, 1.5);
  const out1 = await outside(1, a1);
  const [ownBefore, refBefore, refEarned] = [await balance(w.ownFund), await balance(referrer.address), db.referralStats(5).earnedWei]; // (the farming round's swap fee paid the referrer too)
  const own = await farm.checkDip();
  assert.ok(own?.kind === 'bought' && own.fund === undefined && own.wei === eth('0.005'), "INKCOME's own fund buys as before, and pays no fee");
  let events = await farm.checkDipFunds();
  events.forEach(valid);
  assert.deepEqual(events.map((e) => [e.kind, fundOf(e).id]), [['bought', f1.id], ['bought', f1k.id], ['bought', second.id]], 'the balanced and the eager funds buy, each once; the careful one waits for 35% under');
  assert.equal((await farm.dipFundStatus(third)).decision?.kind, 'wait');
  const bought = (id: number) => events.find((e) => e.fund?.id === id) as Extract<DipEvent, { kind: 'bought' }>;
  // The balanced fund: a tenth of its waiting ETH, our fee out of that, the rest swapped.
  let e = bought(f1.id);
  const wei1 = (f1.cashWei * 10n) / 100n;
  const fee1 = (wei1 * 5n) / 1000n;
  assert.equal(e.wei, wei1, 'a tenth of its waiting ETH');
  let lots = db.openDipLots(dipOwner(f1.id), 'inkcome');
  assert.deepEqual([lots.length, lots[0].costWei, lots[0].coins, lots[0].buyTx], [1, wei1, e.coins, e.result.hash], 'the purchase is recorded at what the fund paid, fee included');
  assert.equal(await coins(ADDR.INKCOME, a1), e.coins, 'the coins are in the user\'s own wallet');
  assert.ok(lots[0].buyPrice > pInk * 1.004 && lots[0].buyPrice < pInk * 1.04, 'its price includes the fee');
  let now1 = db.getDipFund(f1.id)!;
  assert.deepEqual([now1.feesPaidWei, now1.feeOwedWei], [fee1, 0n], 'our fee of 0.5% is paid at once when it is big enough');
  assert.ok(f1.cashWei - now1.cashWei > wei1 && f1.cashWei - now1.cashWei < wei1 + eth('0.0002'), 'the fund\'s ETH went down by the purchase and its gas');
  // The eager fund buys kBTC on a plain pool.
  const ek = bought(f1k.id);
  assert.equal(await coins(KBTC, a1), ek.coins);
  assert.ok(ek.coins > 0n && ek.wei === (f1k.cashWei * 10n) / 100n);
  same(await outside(1, a1), out1, 'nothing outside the two funds moved: trades, gas and fees all came out of the funds');
  // Where the fees went: 70% into INKCOME's own fund, 30% to the user's referrer.
  const feeK = (ek.wei * 5n) / 1000n;
  const toReferrer = (fee1 * 30n) / 100n + (feeK * 30n) / 100n;
  assert.equal((await balance(referrer.address)) - refBefore, toReferrer, "the referrer's 30%");
  assert.equal(db.referralStats(5).earnedWei - refEarned, toReferrer, 'and it is in their referral earnings');
  same((await balance(w.ownFund)) - (ownBefore - eth('0.005') - own.result.costWei), fee1 + feeK - toReferrer, "the rest is in INKCOME's own fund");
  assert.ok(db.recentRuns(1, 12).some((r) => r.action === 'Dip fund fee') && db.recentRuns(1, 12).some((r) => r.action === 'Referral reward') && db.recentRuns(1, 12).some((r) => r.action === `Dip fund: buy ${inkcome.coin.symbol}`));
  // The smallest purchase: its fee is too small to send by itself, so it stays owed, and stays in the wallet.
  const e2 = bought(second.id);
  const now2 = db.getDipFund(second.id)!;
  assert.deepEqual([e2.wei, now2.feeOwedWei, now2.feesPaidWei], [eth('0.002'), eth('0.00001'), 0n]);
  assert.ok(e2.underPercent < e.underPercent, 'it was shown the price again after the first fund\'s purchase had moved it, not the price from before');
  assert.equal(db.dipReservedWei(2), now2.cashWei + eth('0.00001'));
  assert.ok(e.underPercent > 25 && e.underPercent < 40, `what the owner is told: it bought ${e.underPercent.toFixed(1)}% under the average`);
  // One trade an hour, each fund for itself.
  later(1);
  assert.deepEqual(await farm.checkDipFunds(), [], 'a minute later nothing');
  // The screen of a fund, with real numbers.
  const screen = dipFundText(await farm.dipFundStatus(db.getDipFund(f1.id)!), prices, settings).replace(/<[^>]+>/g, '');
  assertValidTelegramHtml(dipFundText(await farm.dipFundStatus(db.getDipFund(f1.id)!), prices, settings));
  assert.match(screen, /traded less than an hour ago[\s\S]*In 1 purchase, which cost 0\.0099\d* ETH[\s\S]*You gave it 0\.1 ETH\. The test trade at the start cost 0\.000\d+ ETH\.\nBought once for 0\.0099\d* ETH\.\nOur fee so far: 0\.00004\d* ETH\./);
  later(60);
  await pretend(db, inkcome.coin, 2.2, true); // the dip is deeper now
  await pretend(db, kbtc.coin, 1.5);
  const ownBefore3 = await balance(w.ownFund);
  events = await farm.checkDipFunds();
  assert.deepEqual(events.map((x) => [x.kind, fundOf(x).id]), [['bought', f1.id], ['bought', f1k.id], ['bought', second.id], ['bought', third.id]], 'an hour later each buys again, and now the careful one too');
  same(await outside(1, a1), out1, 'still nothing outside the funds moved');
  const e3 = events[3] as Extract<DipEvent, { kind: 'bought' }>;
  assert.ok(e3.underPercent > 35, `the careful fund bought ${e3.underPercent.toFixed(1)}% under`);
  assert.ok((await balance(w.ownFund)) - ownBefore3 >= (e3.wei * 5n) / 1000n, "the whole fee of a user nobody referred is in INKCOME's own fund");
  assert.equal(db.getDipFund(second.id)!.feeOwedWei, 0n, 'two small fees together were enough to pay');
  for (const [tgId, address, id] of [[1, a1, f1.id], [2, a2, second.id], [3, a3, third.id]] as const) {
    assert.equal(await coins(ADDR.INKCOME, address), db.openDipLots(dipOwner(id), 'inkcome').reduce((x, l) => x + l.coins, 0n), `user ${tgId}: the records match the wallet`);
  }
  // User 2 still held the coins of the refused test purchase. Against the deeper dip's average they are worth recording:
  // they joined the fund as found coins, as its screen says coins of this kind in the wallet do.
  assert.deepEqual(db.openDipLots(dipOwner(second.id), 'inkcome').map((l) => l.buyTx === null), [false, true, false]);
  assert.equal(db.openDipLots(DIP_FUND, 'inkcome').length, 1, "INKCOME's own records are its own");
  ok('a dip: four funds of three users buy in their own wallets, hookit and plain Uniswap v4, one purchase an hour each; our 0.5% goes to INKCOME\'s fund and 30% of it to the referrer; nothing outside a fund is touched');

  // ---------- 6. Adding ETH and taking it out ----------
  now1 = db.getDipFund(f1.id)!;
  const atWork = now1.cashWei + db.openDipLots(dipOwner(f1.id), 'inkcome').reduce((x, l) => x + l.costWei, 0n);
  const free = await farm.dipFreeWei(u1);
  assert.equal(await farm.dipAddRoom(u1, now1), free, 'what can be added: the free ETH in the wallet');
  await assert.rejects(farm.dipAddEth(u1, f1.id, free + 1n), /more than the fund can take/);
  await assert.rejects(farm.dipAddEth(u2, f1.id, 1n), /closed/, "nobody adds to someone else's fund");
  let after = await farm.dipAddEth(u1, f1.id, eth('0.01'));
  assert.deepEqual([after.cashWei, after.putInWei], [now1.cashWei + eth('0.01'), eth('0.11')]);
  same(await outside(1, a1), out1 - eth('0.01'), 'the ETH was in the wallet already: it only changed sides');
  const had = await balance(a1);
  await setEth(a1, '3');
  assert.equal(await farm.dipAddRoom(u1, after), eth('1') - atWork - eth('0.01'), 'with plenty in the wallet: up to 1 ETH at work in one fund, its unsold purchases included');
  await setEth(a1, formatEther(had));
  const sentAt6 = [await sent(a1), await sent(a2)];
  await assert.rejects(farm.dipTakeEth(u1, f1.id, after.cashWei + 1n), /has only/);
  const taken = await farm.dipTakeEth(u1, f1.id, eth('0.02'));
  assert.deepEqual([taken.takenWei, taken.fund.cashWei, taken.fund.takenOutWei], [eth('0.02'), after.cashWei - eth('0.02'), eth('0.02')]);
  await assert.rejects(farm.dipAddEth(u3, third.id, eth('0.001')), /more than the fund can take/, 'a wallet with nothing free can add nothing');
  const all = await farm.dipTakeEth(u2, second.id, 'all');
  assert.equal(all.fund.cashWei, 0n);
  after = await farm.dipAddEth(u2, second.id, all.takenWei);
  assert.equal(after.cashWei, all.takenWei);
  assert.deepEqual([await sent(a1), await sent(a2)], sentAt6, 'adding and taking out send nothing');
  ok('adding ETH (only what is free, up to the limit) and taking ETH out: the records change, the ETH never leaves the wallet');

  // ---------- 7. Withdrawing ETH while funds are open ----------
  const dest = privateKeyToAccount(generatePrivateKey()).address;
  const keep = farm.lpGasWei(u1);
  assert.equal(keep, RESERVE + db.dipReservedWei(1));
  await assert.rejects(farm.send(u1, dest, { asset: 'eth', amount: (await balance(a1)) - keep + 1n }), /keeps [\d.]+ ETH that belongs to your dip funds, and 0\.0005 ETH as gas for your dip funds\. Send less, or take ETH out of the fund first/);
  await farm.send(u1, dest, { asset: 'eth', amount: 'max' });
  assert.ok((await balance(dest)) > 0n, 'the free ETH went out');
  near(await balance(a1), keep, eth('0.00005'), 'and what belongs to the funds, with the gas reserve, stayed');
  ok('withdrawing ETH with funds open: "max" sends only what is free, and asking for more is refused with the reason');

  // ---------- 8. A real rise: the funds sell ----------
  const whale = privateKeyToAccount(generatePrivateKey());
  await setEth(whale.address, '1000');
  const highest = Math.max(...[f1.id, second.id, third.id].flatMap((id) => db.openDipLots(dipOwner(id), 'inkcome').map((l) => l.buyPrice)));
  let pumped = 0;
  while ((await price(inkcome.coin)) < highest * 2.6) {
    assert.ok(pumped < 300, 'the whale could not double the price with 300 ETH');
    await buyCoin(ctxOf(whale), inkcome.coin, eth('5'), []);
    pumped += 5;
  }
  console.log(`    a whale bought for ${pumped} ETH: $INKCOME is now ${((await price(inkcome.coin)) / pInk).toFixed(2)} times what the funds paid`);
  later(61);
  const outBefore = [await outside(1, a1), await outside(2, a2), await outside(3, a3)];
  const kbtcLots = db.openDipLots(dipOwner(f1k.id), kbtc.coin.key).length;
  events = await farm.checkDipFunds();
  assert.deepEqual(events.filter((x) => x.coin.key === 'inkcome'), [], 'the first look after the jump sells nothing: it could be a spike');
  later(6);
  const before8 = db.getDipFund(f1.id)!;
  events = await farm.checkDipFunds();
  events.forEach(valid);
  const sold = events.filter((x) => x.kind === 'sold') as Extract<DipEvent, { kind: 'sold' }>[];
  assert.deepEqual(sold.map((x) => fundOf(x).id), [f1.id, second.id, third.id], 'six minutes later it is still up: each $INKCOME fund sells one purchase');
  for (const s of sold) {
    assert.ok(s.receivedWei * 10n > s.costWei * 22n, `fund ${fundOf(s).id}: ${formatEther(s.costWei)} ETH became ${formatEther(s.receivedWei)}`);
    const cheapest = db.dipTotals(dipOwner(fundOf(s).id), 'inkcome');
    assert.deepEqual([cheapest.sells, cheapest.receivedWei, cheapest.soldCostWei], [1, s.receivedWei, s.costWei]);
  }
  const s1 = sold[0];
  now1 = db.getDipFund(f1.id)!;
  const feeSale = (s1.receivedWei * 5n) / 1000n;
  assert.ok(now1.cashWei > before8.cashWei + s1.receivedWei - feeSale - eth('0.0002') && now1.cashWei < before8.cashWei + s1.receivedWei - feeSale, 'the ETH of the sale, less our fee and gas, waits in the fund for the next dip');
  assert.deepEqual([now1.feesPaidWei, now1.feeOwedWei], [before8.feesPaidWei + feeSale, 0n], 'our fee on the sale is paid too');
  for (const [i, now] of [await outside(1, a1), await outside(2, a2), await outside(3, a3)].entries()) same(now, outBefore[i], 'and again nothing outside the funds moved');
  assert.equal(db.openDipLots(dipOwner(f1k.id), kbtc.coin.key).length >= kbtcLots, true, 'kBTC did not rise: that fund sold nothing');
  ok('a rise: the jump is watched first, then each fund sells its cheapest purchase at more than double, pays our fee on the sale, and keeps the ETH for the next dip');

  // ---------- 9. Closing: sell the coins, or keep them ----------
  // Sell: everything of that kind in the wallet goes in one sale, at the price of the moment.
  const q = await farm.dipCloseQuote(db.getDipFund(f1.id)!);
  assert.ok(q.coins === (await coins(ADDR.INKCOME, a1)) && q.wouldBringWei! > 0n && q.costWei > 0n);
  const [ethBefore, ownBefore9, cash9] = [await balance(a1), await balance(w.ownFund), db.getDipFund(f1.id)!.cashWei];
  await assert.rejects(farm.closeDipFund(u2, f1.id, true), /closed already/, "nobody closes someone else's fund");
  const closed = await farm.closeDipFund(u1, f1.id, true);
  near(closed.receivedWei, q.wouldBringWei!, q.wouldBringWei! / 100n, 'it brought what the screen said it would');
  assert.deepEqual([closed.fund.closedHow, closed.fund.cashWei, closed.fund.feeOwedWei, closed.coinsKept, await coins(ADDR.INKCOME, a1)], ['sold', 0n, 0n, 0n, 0n]);
  assert.equal(closed.feeWei, (closed.receivedWei * 5n) / 1000n);
  assert.ok((await balance(w.ownFund)) - ownBefore9 >= (closed.feeWei * 70n) / 100n, "our fee on the closing sale reached INKCOME's fund");
  assert.ok(closed.freedWei > cash9 + closed.receivedWei - closed.feeWei - eth('0.0002'), 'the fund\'s ETH and the sale\'s ETH are free again');
  near((await balance(a1)) - ethBefore, closed.receivedWei - closed.feeWei, eth('0.0002'), 'and really in the wallet');
  assert.deepEqual([db.openDipLots(dipOwner(f1.id), 'inkcome').length, farm.dipFunds(1).map((f) => f.id), farm.dipFundOf(1, f1.id)], [0, [f1k.id], null]);
  assert.equal(db.dipReservedWei(1), db.getDipFund(f1k.id)!.cashWei, 'only the other fund still sets ETH aside');
  // The kBTC fund sells on its plain Uniswap v4 pool.
  const kHeld = await coins(KBTC, a1);
  const closedK = await farm.closeDipFund(u1, f1k.id, true);
  assert.deepEqual([closedK.fund.closedHow, await coins(KBTC, a1), db.dipReservedWei(1), farm.lpGasWei(u1)], ['sold', 0n, 0n, 0n]);
  assert.ok(kHeld > 0n && closedK.receivedWei > 0n, `${kHeld} units of kBTC were sold for ${formatEther(closedK.receivedWei)} ETH`);
  assert.equal((await farm.dipOffer(u1, ADDR.INKCOME)).coin.key, 'inkcome', 'a new fund for the same coin can be opened afterwards');
  // Keep: nothing is sold; the coins stay where they are and the bot stops trading them.
  later(61);
  await pretend(db, inkcome.coin, 2.2, true); // another dip, so that the careful fund holds coins again
  assert.ok((await farm.checkDipFunds()).some((x) => x.kind === 'bought' && x.fund?.id === third.id));
  const held3 = await coins(ADDR.INKCOME, a3);
  const sent3 = await sent(a3);
  const kept = await farm.closeDipFund(u3, third.id, false);
  assert.deepEqual([kept.fund.closedHow, kept.coinsKept, await coins(ADDR.INKCOME, a3), kept.receivedWei, db.dipReservedWei(3)], ['kept', held3, held3, 0n, 0n]);
  assert.ok(held3 > 0n && (await sent(a3)) - sent3 <= 1, 'at most the owed fee was sent');
  assert.equal(db.dipTotals(dipOwner(third.id), 'inkcome').sells, 1, 'coins that were kept are not counted as sold');
  later(61);
  assert.deepEqual((await farm.checkDipFunds()).map((x) => fundOf(x).id).filter((id) => id !== second.id), [], 'a closed fund never trades again');
  ok('closing: "sell" turns all the coins into ETH in one sale (hookit and plain Uniswap v4) and pays our fee; "keep" leaves them in the wallet; either way the ETH is free again');

  // ---------- 10. "Withdraw everything" closes the funds first ----------
  const dest2 = privateKeyToAccount(generatePrivateKey()).address;
  for (let i = 0; i < 4 && db.openDipLots(dipOwner(second.id), 'inkcome').length === 0; i++) {
    later(61);
    await pretend(db, inkcome.coin, 1.5, true); // a dip again, so that the fund holds coins when its owner leaves
    await farm.checkDipFunds();
  }
  const [held2, eth2] = [await coins(ADDR.INKCOME, a2), await balance(a2)];
  assert.ok(held2 > 0n && db.openDipLots(dipOwner(second.id), 'inkcome').length > 0, 'user 2 has a fund that holds coins');
  const worth2 = (await farm.dipCloseQuote(db.getDipFund(second.id)!)).wouldBringWei!;
  const res = await farm.send(u2, dest2, 'everything');
  assert.ok(res.some((r) => r.action === `Dip fund: sell ${inkcome.coin.symbol}`) && res.some((r) => r.action === 'Send ETH'));
  assert.deepEqual([await coins(ADDR.INKCOME, a2), db.getDipFund(second.id)!.closedHow, db.openDipFunds(2).length, db.getUser(2)!.active], [0n, 'sold', 0, false]);
  near(await balance(dest2), eth2 + worth2, worth2 / 50n + eth('0.0003'), "the wallet's ETH and what the coins brought arrived at the other address");
  assert.ok((await balance(a2)) < eth('0.0001'), 'and nothing is left behind');
  // If a fund's coins can't be sold, nothing is sent; "the rest" then closes the fund and leaves its coins in the wallet.
  const u4 = await w.user(4, '0.05');
  const a4 = u4.address;
  const fourth = (await farm.openDipFund(u4, inkcome, eth('0.03'), 'balanced')).fund!;
  await pretend(db, inkcome.coin, 1.5, true);
  assert.deepEqual((await farm.checkDipFunds()).map((x) => [x.kind, fundOf(x).id]), [['bought', fourth.id]]);
  const dest4 = privateKeyToAccount(generatePrivateKey()).address;
  const held4 = await coins(ADDR.INKCOME, a4);
  await assert.rejects(broken(ADDR.UNIVERSAL_ROUTER, () => farm.send(u4, dest4, 'everything')));
  assert.deepEqual([await balance(dest4), db.getDipFund(fourth.id)!.closedAt, await coins(ADDR.INKCOME, a4)], [0n, null, held4], 'nothing was sent, and the fund is still open with its coins');
  await farm.send(u4, dest4, 'rest');
  assert.deepEqual([db.getDipFund(fourth.id)!.closedHow, await coins(ADDR.INKCOME, a4), db.dipReservedWei(4)], ['kept', held4, 0n]);
  assert.ok((await balance(dest4)) > eth('0.045') && (await balance(a4)) < eth('0.0001'), 'all the ETH went out, the coins stayed');
  ok('"withdraw everything": the fund\'s coins are sold first and everything arrives; if they can\'t be sold nothing is sent, and "the rest" sends the ETH and leaves the coins');

  // ---------- 11. The worst moments: a trade goes through and the bot can't write it down ----------
  const c = world();
  const cu = await c.user(1, '0.2');
  const ca = cu.address;
  const cf = (await c.farm.openDipFund(cu, inkcome, eth('0.1'), 'balanced')).fund!;
  const owner = dipOwner(cf.id);
  await pretend(c.db, inkcome.coin, 1.5);
  const outC = (await balance(ca)) - c.db.dipReservedWei(1);
  const add = c.db.addDipLot.bind(c.db);
  c.db.addDipLot = () => {
    c.db.addDipLot = add;
    throw new Error('disk full');
  };
  assert.deepEqual(await c.farm.checkDipFunds(), [], 'the bot takes it for a failure');
  const landed = await coins(ADDR.INKCOME, ca);
  const weiC = (cf.cashWei * 10n) / 100n;
  assert.ok(landed > 0n && c.db.openDipLots(owner, 'inkcome').length === 0, 'although the coins did arrive');
  assert.equal(c.db.dipState(owner, 'inkcome').pendingBuyWei, weiC, 'it has noted what it was about to spend');
  await assert.rejects(c.farm.dipTakeEth(cu, cf.id, cf.cashWei - eth('0.001')), /can be taken out right now/, 'and that much can\'t be taken out of the fund meanwhile');
  const sentC = await sent(ca);
  later(5);
  assert.deepEqual(await c.farm.checkDipFunds(), []);
  let rec = c.db.openDipLots(owner, 'inkcome');
  assert.deepEqual([rec.length, rec[0].coins, rec[0].costWei, rec[0].buyTx], [1, landed, weiC, UNSEEN_TX], 'five minutes later the coins are recorded as that purchase, at what it cost');
  let fc = c.db.getDipFund(cf.id)!;
  assert.ok(cf.cashWei - fc.cashWei > weiC && cf.cashWei - fc.cashWei < weiC + eth('0.0002') && fc.feeOwedWei + fc.feesPaidWei === (weiC * 5n) / 1000n, 'the fund\'s ETH and our fee are put right too');
  assert.equal(c.db.dipState(owner, 'inkcome').pendingBuyWei, 0n);
  assert.equal((await sent(ca)) - sentC, fc.feesPaidWei > 0n ? 1 : 0, 'and nothing was bought a second time');
  same((await balance(ca)) - c.db.dipReservedWei(1), outC, 'so the fund never spent more than its own ETH');
  assert.equal(c.db.dipTotals(owner, 'inkcome').buys, 1);
  // Coins that arrive long after a purchase was sent are not that purchase: they are found coins, at a careful price.
  c.db.setDipState(owner, 'inkcome', { pendingBuyWei: eth('0.004'), lastAttemptAt: Date.now() - 20 * MINUTE });
  const gift = (await buyCoin(ctxOf(whale), inkcome.coin, eth('0.004'), []))!.coins;
  await createWalletClient({ account: whale, chain: ink, transport: http(RPC) }).sendTransaction({ to: ADDR.INKCOME, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [ca, gift] }) }).then((hash) => pub.waitForTransactionReceipt({ hash }));
  later(5);
  await c.farm.checkDipFunds();
  rec = c.db.openDipLots(owner, 'inkcome');
  assert.deepEqual([rec.length, rec[1].coins, rec[1].buyTx, c.db.getDipFund(cf.id)!.cashWei], [2, gift, null, fc.cashWei], 'a gift is recorded as found, and costs the fund nothing');

  // A sale lands and the record fails: the purchase is written off at the next look, and never sold twice.
  while ((await price(inkcome.coin)) < Math.max(...rec.map((l) => l.buyPrice)) * 2.4) await buyCoin(ctxOf(whale), inkcome.coin, eth('5'), []);
  later(61);
  await c.farm.checkDipFunds(); // watched first
  const close = c.db.closeDipLot.bind(c.db);
  c.db.closeDipLot = () => {
    c.db.closeDipLot = close;
    throw new Error('disk full');
  };
  later(6);
  const [ethC, cashC] = [await balance(ca), c.db.getDipFund(cf.id)!.cashWei];
  assert.deepEqual(await c.farm.checkDipFunds(), [], 'the bot takes it for a failure');
  assert.ok((await balance(ca)) > ethC && c.db.openDipLots(owner, 'inkcome').length === 2, 'the ETH from the sale did arrive, and the records still show both purchases');
  // A server that is behind the wallet's last transaction answers "all the coins are still there": not believed.
  const realPub = (c.farm as unknown as { pub: typeof pub }).pub;
  const stale = Object.assign(Object.create(realPub), { multicall: async () => [1n, await balance(ca), rec[0].coins + rec[1].coins] });
  const reborn = c.again().farm; // a bot that was restarted in between
  (reborn as unknown as { pub: typeof pub }).pub = stale;
  later(5);
  assert.deepEqual(await reborn.checkDipFunds(), []);
  assert.equal(c.db.openDipLots(owner, 'inkcome').length, 2, 'an out-of-date answer changes nothing, also after a restart');
  later(5);
  assert.deepEqual(await c.farm.checkDipFunds(), []);
  rec = c.db.openDipLots(owner, 'inkcome');
  assert.equal(rec.length, 1, 'with a current answer the sold purchase is written off');
  assert.equal(await coins(ADDR.INKCOME, ca), rec[0].coins, 'the records match the wallet again');
  fc = c.db.getDipFund(cf.id)!;
  assert.ok(fc.cashWei <= cashC, 'what that sale brought is not known, so it is not added to the fund: it is free ETH in the wallet');
  assert.ok((await balance(ca)) - c.db.dipReservedWei(1) > outC - DRIFT, 'the fund never claims more ETH than it knows it has');
  assert.equal(c.db.dipTotals(owner, 'inkcome').sells, 0);
  later(61);
  events = await c.farm.checkDipFunds();
  assert.ok(events.length === 1 && events[0].kind === 'sold' && events[0].coins === rec[0].coins, 'the other purchase is sold normally afterwards');
  assert.deepEqual([await coins(ADDR.INKCOME, ca), c.db.openDipLots(owner, 'inkcome').length], [0n, 0]);
  ok('a trade that goes through but can\'t be written down: an unseen purchase is recorded at what it cost, an unseen sale is written off, nothing is traded twice, the fund never overspends, and a lagging server is not believed');

  // ---------- 12. Trades that fail, a busy wallet, the wrong wallet, off, test mode ----------
  const k = world();
  const ku = await k.user(1, '0.1');
  const kf = (await k.farm.openDipFund(ku, inkcome, eth('0.05'), 'balanced')).fund!;
  await pretend(k.db, inkcome.coin, 1.5);
  const sentK = await sent(ku.address);
  const routerCode = await pub.getCode({ address: ADDR.UNIVERSAL_ROUTER });
  await anvil('anvil_setCode', [ADDR.UNIVERSAL_ROUTER, BROKEN]);
  assert.deepEqual(await k.farm.checkDipFunds(), [], 'the first failure is not reported: it is usually the network');
  later(4);
  assert.deepEqual(await k.farm.checkDipFunds(), [], 'and not retried at once');
  later(1);
  assert.deepEqual(await k.farm.checkDipFunds(), [], 'five minutes later: the second failure');
  assert.ok((await k.farm.dipFundStatus(kf)).retryAt > Date.now(), 'the screen says when it tries again');
  later(5);
  events = await k.farm.checkDipFunds();
  assert.ok(events.length === 1 && events[0].kind === 'failed' && events[0].what === 'buy' && events[0].fund?.id === kf.id, "the third failure in a row is told to the fund's owner");
  valid(events[0]);
  assert.deepEqual([await sent(ku.address), k.db.getDipFund(kf.id)!.cashWei, k.db.openDipLots(dipOwner(kf.id), 'inkcome').length, k.db.dipState(dipOwner(kf.id), 'inkcome').pendingBuyWei], [sentK, kf.cashWei, 0, 0n], 'nothing was sent, nothing was spent, nothing is expected to arrive');
  later(30);
  assert.deepEqual(await k.farm.checkDipFunds(), [], 'then hourly');
  await anvil('anvil_setCode', [ADDR.UNIVERSAL_ROUTER, routerCode]);
  // While the bot is working on the owner's wallet (a farming round, a withdrawal), the fund waits its turn.
  later(40);
  const busy = (k.farm as unknown as { busy: Set<number> }).busy;
  busy.add(1);
  assert.deepEqual(await k.farm.checkDipFunds(), [], 'a busy wallet is looked at next time');
  busy.delete(1);
  // Off: no fund trades, and no price is noted. Its owner can still close it.
  const off = k.again({ DIP_ENABLED: 'off' }).farm;
  const notes = k.db.pricesSince('inkcome', 0).length;
  later(6);
  assert.deepEqual([await off.checkDipFunds(), k.db.pricesSince('inkcome', 0).length, await sent(ku.address)], [[], notes, sentK]);
  // Test mode: the purchase is simulated, nothing is sent, nothing is recorded.
  const dry = k.again({ DRY_RUN: true }).farm;
  assert.deepEqual([await dry.checkDipFunds(), await sent(ku.address), k.db.getDipFund(kf.id)!.cashWei, k.db.openDipLots(dipOwner(kf.id), 'inkcome').length], [[], sentK, kf.cashWei, 0]);
  assert.deepEqual((await dry.dipFundStatus(kf)).decision, { kind: 'buy', wei: (kf.cashWei * 10n) / 100n }, 'it would have bought');
  // The records are for one wallet. Under another wallet the fund does nothing.
  k.db.setDipState(dipOwner(kf.id), 'inkcome', { wallet: whale.address });
  assert.deepEqual([await k.farm.checkDipFunds(), await sent(ku.address)], [[], sentK], 'a fund whose records are for another wallet does nothing');
  k.db.setDipState(dipOwner(kf.id), 'inkcome', { wallet: ku.address });
  events = await k.farm.checkDipFunds();
  assert.ok(events.length === 1 && events[0].kind === 'bought', 'with everything in order again, it buys');
  // Test mode never sells a fund's coins; "keep" still closes it, also when the dip tool is off.
  await assert.rejects(dry.closeDipFund(ku, kf.id, true), /Test mode/);
  const closedOff = await off.closeDipFund(ku, kf.id, false);
  assert.deepEqual([closedOff.fund.closedHow, k.db.openDipFunds().length], ['kept', 0]);
  ok('a purchase that keeps failing: two quiet tries, one message to the owner, then hourly, and nothing is spent; a busy wallet waits; off and test mode trade nothing; the wrong wallet is refused; a fund can always be closed');

  console.log(`\nUsers' dip funds fork test passed (${Math.round((realNow() - began) / 1000)}s)`);
  process.exit(0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
