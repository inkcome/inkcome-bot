// A long run of several dip funds at once on a local fork of Ink (no real funds): three users' funds for $INKCOME in
// the three styles, and INKCOME's own fund, all against one market that really crashes and pumps. One of the users
// farms the airdrop in the same wallet all the while. The funds look every 5 minutes of pretended time, exactly as the
// bot does, and the bot is "restarted" now and then. After every look the test checks that each fund's records match
// its owner's wallet, that each trade obeyed its fund's rule, and that no fund touched ETH that isn't its own.
//
//   npx tsx scripts/dip-funds-soak-test.ts          a day and a half of pretended time
//   DIP_SOAK_DAYS=5 npx tsx scripts/dip-funds-soak-test.ts
//   npx tsx scripts/dip-funds-soak-test.ts chaos    the same with an RPC that loses requests and answers at random
// DIP_SOAK_SEED picks another course of the market. Needs anvil: see scripts/dip-fork-test.ts.
import assert from 'node:assert/strict';
import { createWalletClient, formatEther, http, parseEther, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { erc20Abi } from '../src/chain/abis.js';
import { ADDR } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db, dipOwner, type DipFundRow } from '../src/db.js';
import { COINS, findCoin, presetRules, type DipPreset } from '../src/farm/dip.js';
import { DIP_FUND, FarmService, type DipEvent } from '../src/farm/service.js';
import { DEFAULT_STRATEGY } from '../src/farm/types.js';
import { inkcomeMarket, seeded } from './lib/dip-market.js';
import { forkTools, keepMining, useInkFees } from './lib/fork.js';

const RPC = process.env.FORK_RPC_URL ?? 'http://127.0.0.1:8545';
const DAYS = Number(process.env.DIP_SOAK_DAYS ?? 1.5);
const CHAOS = process.argv.includes('chaos');
const pub = makePublicClient(RPC);
pub.pollingInterval = 100;
const { anvil } = forkTools(pub);
const MINUTE = 60_000;
const coin = COINS.inkcome;
const RESERVE = parseEther('0.0005');
const eth = parseEther;
const random = seeded(Number(process.env.DIP_SOAK_SEED ?? 1));
const market = inkcomeMarket(pub, RPC, random);

const settings = {
  ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, ADMIN_TELEGRAM_ID: 1, gasReserveWei: RESERVE, SWAP_SLIPPAGE_BPS: 100, REFERRAL_SHARE_PERCENT: 30, LP_ENABLED: 'off' as const, HOOK_ENABLED: 'off' as const,
  DIP_ENABLED: 'on' as const, DIP_PERCENT: 25, DIP_AVERAGE_DAYS: 1, DIP_BUY_PERCENT: 10, dipMaxBuyWei: eth('0.02'), dipMinBuyWei: eth('0.002'), DIP_SELL_AT_PERCENT: 100, DIP_TRADE_EVERY_MINUTES: 60, DIP_CRASH_STOP_PERCENT: 50,
  DIP_FEE_PERCENT: 0.5, dipFeePpm: 5000n, dipMaxFundWei: eth('1'), dipMinFundWei: eth('0.01'), DIP_MAX_FUNDS: 3, dipTestTradeWei: eth('0.0005'),
};
const baseRules = { dipPercent: 25, averageDays: 1, buyPercent: 10, maxBuyWei: eth('0.02'), minBuyWei: eth('0.002'), sellAtPercent: 100, tradeEveryMs: 60 * MINUTE };

const db = new Db(':memory:');
const keys = new Map<number, PrivateKeyAccount>();
const ownKey = privateKeyToAccount(generatePrivateKey());
/** A bot that has just started: nothing in its memory but the database. */
function start(): FarmService {
  const farm = new FarmService(settings, db);
  (farm as unknown as { pub: typeof pub }).pub = pub;
  const ctxFor = farm.ctxFor.bind(farm);
  farm.ctxFor = (u) => ({ ...ctxFor(u), wallet: createWalletClient({ account: keys.get(u.tgId)!, chain: ink, transport: http(RPC) }), fetchRewards: async () => ({ usdc: null, points: null }) });
  farm.dipFundWallet = async () => ({ wallet: createWalletClient({ account: ownKey, chain: ink, transport: http(RPC) }), address: ownKey.address });
  return farm;
}

// ---------- An RPC that fails at random (chaos only) ----------
let chaosOn = false;
let lost = 0;
if (CHAOS) {
  const fetchNow = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (!chaosOn || !String(input).startsWith(RPC) || random() > 0.12) return fetchNow(input, init);
    lost++;
    // Half of them never arrive. The other half arrive and are carried out, but the answer is lost: the nasty case.
    if (random() < 0.5) await fetchNow(input, init).catch(() => {});
    throw new TypeError('fetch failed (chaos)');
  };
}

const balance = (who: Address) => pub.getBalance({ address: who });
const coins = (who: Address) => pub.readContract({ address: coin.address, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const recorded = (owner: string) => db.openDipLots(owner, coin.key).reduce((a, l) => a + l.coins, 0n);
/** What a receipt says a transaction cost and what really leaves the wallet differ by billionths of an ETH on the local copy. */
const DRIFT = eth('0.00002');

interface Player {
  tgId: number;
  address: Address;
  preset: DipPreset;
  fund: DipFundRow;
  /** ETH in the wallet that is not the fund's, at the start. Only farming may change it. */
  outside: bigint;
  farms: boolean;
  lastTrade: number;
  tally: { bought: number; sold: number; spent: bigint; received: bigint; failed: number };
}

async function main() {
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  assert.ok(DAYS >= 1.5, 'DIP_SOAK_DAYS must be at least 1.5: a shorter run has no crash and no pump in it');
  useInkFees(RPC);
  keepMining(pub);
  await market.setUp();
  await anvil('anvil_setBalance', [ownKey.address, toHex(eth('0.2005'))]);
  const p0 = await market.price();
  const plan = market.course(Math.ceil(DAYS * 24));
  const steps = plan.length * 6;
  let farm = start();

  // Three users, one fund each, in the three styles. The first also farms the airdrop; the second was invited by the first.
  const found = await findCoin(pub, ADDR.INKCOME, { minBuyWei: settings.dipMinBuyWei, maxBuyWei: settings.dipMaxBuyWei });
  const players: Player[] = [];
  for (const [tgId, wallet, budget, preset, referredBy] of [[1, '0.5', '0.2', 'balanced', null], [2, '0.1505', '0.15', 'eager', 1], [3, '0.3', '0.15', 'careful', null]] as const) {
    const account = privateKeyToAccount(generatePrivateKey());
    keys.set(tgId, account);
    db.insertUser({ tgId, walletId: `w${tgId}`, address: account.address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy });
    await anvil('anvil_setBalance', [account.address, toHex(eth(wallet))]);
    await farm.rememberBalances(tgId);
    const fund = (await farm.openDipFund(db.getUser(tgId)!, found, eth(budget), preset)).fund!;
    players.push({ tgId, address: account.address, preset, fund, outside: (await balance(account.address)) - db.dipReservedWei(tgId), farms: tgId === 1 && !CHAOS, lastTrade: 0, tally: { bought: 0, sold: 0, spent: 0n, received: 0n, failed: 0 } });
  }
  const byFund = new Map(players.map((p) => [p.fund.id, p]));
  console.log(`${DAYS} days of pretended time: ${steps} looks at ${players.length} users' funds (${players.map((p) => p.preset).join(', ')}) and INKCOME's own; the market follows ${plan.length} half-hour targets from ${Math.min(...plan).toFixed(2)} to ${Math.max(...plan).toFixed(2)} times today's price${CHAOS ? ', and the RPC loses about one request in eight' : '; the first user farms the airdrop in the same wallet'}`);

  // The bot only reports the third failure in a row, so the test listens for every single one.
  let failures = 0;
  const report = console.error;
  console.error = (...args: unknown[]) => {
    if (String(args[0]).startsWith('[dip]') && String(args[0]).includes('failed')) failures++;
    report(...args);
  };

  let now = Date.now();
  let ownLastTrade = 0;
  const own = { bought: 0, sold: 0, spent: 0n, received: 0n };
  let farmed = 0;
  let held = 0;
  let threw = 0;
  let restarts = 0;
  const began = Date.now();

  for (let step = 0; step < steps; step++) {
    now += 5 * MINUTE;
    if (step % 6 === 0) await market.moveTo(p0 * plan[step / 6]);
    if (step > 0 && step % 61 === 0) {
      farm = start(); // the bot was restarted: only the database is left
      restarts++;
    }
    // Airdrop farming in the first user's wallet, every six hours: it must find its own ETH and leave the fund's.
    if (step % 72 === 30) {
      for (const p of players.filter((x) => x.farms)) {
        const before = await balance(p.address);
        const round = await farm.runUser(db.getUser(p.tgId)!, true);
        farmed++;
        const after = await balance(p.address);
        assert.ok(after >= RESERVE + db.dipReservedWei(p.tgId) - DRIFT, `look ${step}: farming took ETH that belongs to the fund (${formatEther(after)} ETH left, ${formatEther(db.dipReservedWei(p.tgId))} are the fund's)`);
        assert.ok(round.results.length > 0 || round.lowBalance, `look ${step}: the farming round did nothing and said nothing`);
        p.outside -= before - after; // what farming spent or got back is its own business
      }
    }

    const cashBefore = new Map(players.map((p) => [p.fund.id, db.getDipFund(p.fund.id)!.cashWei]));
    const ownEthBefore = await balance(ownKey.address);
    const events: DipEvent[] = [];
    const lookBegan = Date.now();
    chaosOn = CHAOS;
    try {
      // A look that hangs is a failure of its own: the bot would stand still.
      let alarm: NodeJS.Timeout | undefined;
      const hung = new Promise<never>((_, reject) => (alarm = setTimeout(() => reject(new Error(`look ${step} did not finish within 8 minutes`)), 480_000)));
      await Promise.race([(async () => {
        const e = await farm.checkDip(now);
        if (e) events.push(e);
        events.push(...(await farm.checkDipFunds(now)));
      })(), hung]).finally(() => clearTimeout(alarm));
    } catch (err) {
      if (err instanceof Error && err.message.includes('did not finish')) throw err;
      // With a failing RPC a look can fail as a whole. It must only ever fail cleanly: the next look carries on.
      if (!CHAOS) throw err;
      threw++;
    } finally {
      chaosOn = false;
    }
    if (Date.now() - lookBegan > 30_000) console.log(`    look ${step} took ${Math.round((Date.now() - lookBegan) / 1000)}s (${events.map((e) => e.kind).join(', ')})`);

    for (const e of events) {
      const p = e.fund ? byFund.get(e.fund.id)! : null;
      const rules = p ? presetRules(baseRules, p.preset) : baseRules;
      const who = p ? `user ${p.tgId}'s ${p.preset} fund` : "INKCOME's own fund";
      if (e.kind === 'failed') {
        assert.ok(CHAOS, `look ${step}: trades of ${who} kept failing: ${e.error}`);
        if (p) p.tally.failed++;
        continue;
      }
      if (e.kind === 'crash-stop') {
        held++;
        continue;
      }
      const t = p ? p.tally : own;
      if (e.kind === 'bought') {
        t.bought++;
        t.spent += e.wei;
        const cash = p ? cashBefore.get(p.fund.id)! : ownEthBefore - RESERVE;
        assert.ok(e.underPercent >= rules.dipPercent - 1e-9, `look ${step}: ${who} bought only ${e.underPercent.toFixed(1)}% under the average, its rule says ${rules.dipPercent}%`);
        assert.ok(e.wei >= rules.minBuyWei && e.wei <= rules.maxBuyWei && e.wei <= cash, `look ${step}: ${who} bought for ${formatEther(e.wei)} ETH with ${formatEther(cash)} waiting`);
        // The crash stop: what this fall has taken, this purchase included, is at most half of what the fund had when it began.
        const owner = p ? dipOwner(p.fund.id) : DIP_FUND;
        const { since } = db.dipFallMarks(owner, coin.key);
        const spent = db.openDipLots(owner, coin.key).filter((l) => l.buyTx !== null && l.boughtAt > since).reduce((a, l) => a + l.costWei, 0n);
        if (!CHAOS) assert.ok(spent * 100n <= (cash + spent - e.wei) * BigInt(settings.DIP_CRASH_STOP_PERCENT) + 100n, `look ${step}: ${who} has spent ${formatEther(spent)} ETH in this fall, with ${formatEther(cash)} waiting before its last purchase`);
      } else {
        t.sold++;
        t.received += e.receivedWei;
        // The rise its rule asks for, less the pool's 1%, our fee and what the sale itself moves the price.
        const least = BigInt(Math.round((1 + rules.sellAtPercent / 100) * 925));
        assert.ok(e.receivedWei * 1000n >= e.costWei * least, `look ${step}: ${who} sold for ${formatEther(e.receivedWei)} ETH what had cost ${formatEther(e.costWei)}`);
      }
      const last = p ? p.lastTrade : ownLastTrade;
      assert.ok(now - last >= rules.tradeEveryMs, `look ${step}: ${who} traded twice within the hour`);
      if (p) p.lastTrade = now;
      else ownLastTrade = now;
    }

    // Whatever happens, also with a failing RPC: a fund never uses ETH that isn't its own.
    for (const p of players) {
      // (What a user earns as the referrer of another arrives in the same wallet, and is not the fund's.)
      const [outside, start] = [(await balance(p.address)) - db.dipReservedWei(p.tgId), p.outside + db.referralStats(p.tgId).earnedWei];
      // With a failing RPC a purchase can go through unseen. Until the next look books it, the fund has noted what it
      // sent (and that much can't be taken out of it): that is the fund's own ETH on its way, not someone else's.
      const onItsWay = CHAOS ? db.dipState(dipOwner(p.fund.id), coin.key).pendingBuyWei + eth('0.002') : DRIFT;
      assert.ok(outside >= start - onItsWay, `look ${step}: user ${p.tgId}'s fund used ${formatEther(start - outside)} ETH that is not its own`);
      if (CHAOS) continue;
      assert.ok(outside <= start + DRIFT, `look ${step}: ${formatEther(outside - start)} ETH of user ${p.tgId}'s fund went missing from its records`);
      assert.equal(await coins(p.address), recorded(dipOwner(p.fund.id)), `look ${step}: user ${p.tgId}: the records and the wallet differ`);
    }
    if (!CHAOS) {
      assert.equal(failures, 0, `look ${step}: a purchase or sale failed`);
      assert.equal(await coins(ownKey.address), recorded(DIP_FUND), `look ${step}: INKCOME's own fund: the records and the wallet differ`);
    }
    if (step % 144 === 143) {
      console.log(`    after ${((step + 1) / 288).toFixed(1)} days: ${players.map((p) => `user ${p.tgId} ${p.tally.bought} bought, ${p.tally.sold} sold`).join('; ')}; own fund ${own.bought} bought, ${own.sold} sold (${Math.round((Date.now() - began) / 1000)}s)`);
    }
  }

  // A few quiet looks at the end (no chaos), so that whatever a lost answer left behind is put right.
  let quiet = 0;
  const matches = async () => (await Promise.all(players.map(async (p) => (await coins(p.address)) === recorded(dipOwner(p.fund.id))))).every(Boolean) && (await coins(ownKey.address)) === recorded(DIP_FUND);
  for (; quiet < 30 && !(await matches()); quiet++) {
    now += 5 * MINUTE;
    await farm.checkDip(now);
    await farm.checkDipFunds(now);
  }
  assert.ok(await matches(), 'at the end every fund\'s records match its wallet');

  const feesPaid = players.reduce((a, p) => a + db.getDipFund(p.fund.id)!.feesPaidWei, 0n);
  const toReferrer = db.referralStats(1).earnedWei;
  for (const p of players) {
    const [f, totals, open] = [db.getDipFund(p.fund.id)!, db.dipTotals(dipOwner(p.fund.id), coin.key), db.openDipLots(dipOwner(p.fund.id), coin.key)];
    console.log(`    user ${p.tgId} (${p.preset}): ${p.tally.bought} purchases for ${formatEther(p.tally.spent)} ETH, ${p.tally.sold} sales for ${formatEther(p.tally.received)} ETH; ${formatEther(f.cashWei)} ETH waiting (started with ${formatEther(p.fund.cashWei)}), ${open.length} unsold; fee paid ${formatEther(f.feesPaidWei)} ETH`);
    if (CHAOS) continue;
    assert.deepEqual([totals.buys, totals.sells, totals.spentWei, totals.receivedWei], [p.tally.bought, p.tally.sold, p.tally.spent, p.tally.received], `user ${p.tgId}: the records hold exactly the trades that were made`);
    // Every wei of the fund is accounted for: what it started with, less purchases, plus sales, less our fee and gas.
    const fee = ((p.tally.spent + p.tally.received) * 5n) / 1000n;
    const expected = p.fund.cashWei - p.tally.spent + p.tally.received - (p.tally.received * 5n) / 1000n;
    assert.ok(f.cashWei <= expected && expected - f.cashWei < eth('0.003'), `user ${p.tgId}: the fund has ${formatEther(f.cashWei)} ETH, expected about ${formatEther(expected)}`);
    assert.ok(f.feesPaidWei + f.feeOwedWei >= fee - BigInt(p.tally.bought + p.tally.sold) && f.feesPaidWei + f.feeOwedWei <= fee, `user ${p.tgId}: our fee is 0.5% of every purchase and sale (${formatEther(f.feesPaidWei + f.feeOwedWei)} of ${formatEther(fee)})`);
  }
  console.log(`    INKCOME's own fund: ${own.bought} purchases, ${own.sold} sales; it received ${formatEther(feesPaid - toReferrer)} ETH in fees from the users' funds, and user 1 got ${formatEther(toReferrer)} ETH as the referrer of user 2; ${farmed} farming rounds ran in user 1's wallet; ${restarts} restarts; the crash stop held a fund back ${held} times`);

  if (CHAOS) {
    console.log(`    ${lost} requests or answers were lost; ${threw} looks failed as a whole; ${failures} purchases or sales failed in the bot's eyes; the records were right again after ${quiet} quiet looks`);
    assert.ok(lost > steps / 20, 'the chaos did happen');
    assert.ok(players.some((p) => p.tally.bought + p.tally.sold > 0), 'and the funds did trade through it');
  } else {
    for (const p of players) assert.ok(p.tally.bought >= 2, `user ${p.tgId}'s ${p.preset} fund bought`);
    assert.ok(players.some((p) => p.tally.sold >= 2) && own.bought >= 3, 'funds sold, and INKCOME\'s own fund traded next to them');
    assert.ok(players[1].tally.bought >= players[2].tally.bought, 'the eager fund bought at least as often as the careful one');
    assert.ok(farmed >= 2, 'farming ran');
    // What INKCOME's own fund holds: what it started with, its own trades, and the fees that came in (gas is well under 0.002 ETH).
    const ownExpected = eth('0.2005') - own.spent + own.received + feesPaid - toReferrer;
    const ownEnd = await balance(ownKey.address);
    assert.ok(ownEnd <= ownExpected + DRIFT && ownExpected - ownEnd < eth('0.002'), `INKCOME's own fund: has ${formatEther(ownEnd)} ETH, expected about ${formatEther(ownExpected)}`);
    assert.ok(feesPaid > 0n && toReferrer > 0n, 'fees were paid, and the referrer got a share');
  }

  // At the end every owner closes their fund and sells: nothing is left behind, and nothing is set aside any more.
  for (const p of players) {
    const closed = await farm.closeDipFund(db.getUser(p.tgId)!, p.fund.id, true);
    assert.deepEqual([await coins(p.address), db.dipReservedWei(p.tgId), closed.fund.closedHow], [0n, 0n, (await coins(p.address)) === 0n ? closed.fund.closedHow : 'sold']);
  }
  assert.equal(db.openDipFunds().length, 0);
  console.log(`\nUsers' dip funds soak test passed (${Math.round((Date.now() - began) / 1000)}s)`);
  finished = true;
  process.exit(0);
}
// If something never answers and nothing else is waiting, Node just ends, quietly and with "success". Never let that pass.
let finished = false;
process.on('beforeExit', () => {
  if (finished) return;
  console.error('\nThe run ended before it was finished: something the test was waiting for never answered.');
  process.exit(1);
});
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
