// A long run of the dip fund on a local fork of Ink (no real funds), against a market that really moves: a whale sells
// $INKCOME until the price has crashed, holds it down, lets it recover and pumps it, again and again. The fund looks
// every 5 minutes of pretended time, exactly as the bot does, and the bot is "restarted" now and then. After every look
// the test checks that the records match the wallet and that each trade obeyed the rule.
//
//   npx tsx scripts/dip-soak-test.ts          a day and a half of pretended time (about 2 minutes)
//   DIP_SOAK_DAYS=10 npx tsx scripts/dip-soak-test.ts
//   npx tsx scripts/dip-soak-test.ts chaos    the same with an RPC that loses requests and answers at random
// DIP_SOAK_SEED picks another course of the market. Needs anvil: see scripts/dip-fork-test.ts.
import assert from 'node:assert/strict';
import { createWalletClient, encodeFunctionData, formatEther, http, keccak256, encodeAbiParameters, parseAbiParameters, parseEther, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { erc20Abi, permit2Abi } from '../src/chain/abis.js';
import { ADDR } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { COINS, readPrice } from '../src/farm/dip.js';
import { DIP_FUND, FarmService, type DipEvent } from '../src/farm/service.js';
import { swapRequest, v4Quote } from '../src/farm/v4.js';
import { forkTools, keepMining, useInkFees } from './lib/fork.js';

const RPC = process.env.FORK_RPC_URL ?? 'http://127.0.0.1:8545';
const DAYS = Number(process.env.DIP_SOAK_DAYS ?? 1.5);
const CHAOS = process.argv.includes('chaos');
const pub = makePublicClient(RPC);
pub.pollingInterval = 100;
const { anvil } = forkTools(pub);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const coin = COINS.inkcome;
const RESERVE = parseEther('0.0005');

// The same numbers every time, so a failure can be repeated.
let seed = Number(process.env.DIP_SOAK_SEED ?? 1);
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const settings = {
  ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, ADMIN_TELEGRAM_ID: 1, gasReserveWei: RESERVE, SWAP_SLIPPAGE_BPS: 100,
  DIP_ENABLED: 'admin' as const, DIP_PERCENT: 25, DIP_AVERAGE_DAYS: 1, DIP_BUY_PERCENT: 10, dipMaxBuyWei: parseEther('0.02'), dipMinBuyWei: parseEther('0.002'), DIP_SELL_AT_PERCENT: 100, DIP_TRADE_EVERY_MINUTES: 60, DIP_CRASH_STOP_PERCENT: 50,
};
const fundKey = privateKeyToAccount(generatePrivateKey());
const db = new Db(':memory:');
/** A bot that has just started: nothing in its memory but the database. */
function start(): FarmService {
  const farm = new FarmService(settings, db);
  (farm as unknown as { pub: typeof pub }).pub = pub;
  farm.dipFundWallet = async () => ({ wallet: createWalletClient({ account: fundKey, chain: ink, transport: http(RPC) }), address: fundKey.address });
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

// ---------- The whale ----------
const whaleKey = privateKeyToAccount(generatePrivateKey());
const whale = createWalletClient({ account: whaleKey, chain: ink, transport: http(RPC) });
const price = async () => (await readPrice(pub, coin))!;
const coins = (who: Address) => pub.readContract({ address: coin.address, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
async function whaleSend(tx: { to: Address; data: `0x${string}`; value?: bigint }) {
  const hash = await whale.sendTransaction({ ...tx, gas: 2_000_000n });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, 'success', 'a whale trade failed');
}
async function whaleSetup() {
  await anvil('anvil_setBalance', [whaleKey.address, toHex(parseEther('5000'))]);
  // Coins straight into the whale's balance (the coin keeps balances in its storage slot 3), so it can sell without having bought.
  const slot = keccak256(encodeAbiParameters(parseAbiParameters('address, uint256'), [whaleKey.address, 3n]));
  await anvil('anvil_setStorageAt', [coin.address, slot, toHex(parseEther('300000000'), { size: 32 })]);
  assert.equal(await coins(whaleKey.address), parseEther('300000000'), 'the whale has its coins');
  await whaleSend({ to: coin.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ADDR.PERMIT2, 2n ** 255n] }) });
  await whaleSend({ to: ADDR.PERMIT2, data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [coin.address, ADDR.UNIVERSAL_ROUTER, 2n ** 159n, 2 ** 47] }) });
}
/** Trades until the coin costs `target` (ETH per coin), within 2%. */
async function moveTo(target: number) {
  for (let i = 0; i < 16; i++) {
    const now = await price();
    const gap = Math.log(target / now);
    if (Math.abs(gap) < 0.02) return;
    const until = (await pub.getBlock()).timestamp + 600n;
    // Roughly 3 ETH of trading moves the price by a factor of e. Undershooting is fine: the loop comes round again.
    const value = Math.min(1.5, Math.max(0.004, Math.abs(gap) * 3));
    if (gap > 0) {
      const wei = parseEther(value.toFixed(6));
      const quote = await v4Quote({ pub }, coin.pool, true, wei);
      await whaleSend(swapRequest(coin.pool, true, wei, (quote! * 9n) / 10n, until) as { to: Address; data: `0x${string}`; value: bigint });
    } else {
      const amount = BigInt(Math.floor(value / now)) * 10n ** 18n;
      const quote = await v4Quote({ pub }, coin.pool, false, amount);
      await whaleSend(swapRequest(coin.pool, false, amount, (quote! * 9n) / 10n, until) as { to: Address; data: `0x${string}` });
    }
  }
}

/** The course of the market: for every half hour, what the coin should cost, as a multiple of today's price. */
function course(hours: number): number[] {
  const out: number[] = [];
  const glide = (from: number, to: number, h: number, noise: number) => {
    for (let i = 1; i <= h * 2; i++) out.push((from + ((to - from) * i) / (h * 2)) * (1 + (random() - 0.5) * 2 * noise));
  };
  while (out.length < hours * 2) {
    const low = 0.5 + random() * 0.15;
    const high = 1.5 + random();
    glide(1, 1, 5, 0.03); // calm
    glide(1, low, 2, 0.02); // a crash
    glide(low, low, 8, 0.04); // it stays down: the fund buys
    glide(low, 1, 3, 0.02); // back
    glide(1, high, 2, 0.02); // a pump
    glide(high, high, 10, 0.03); // it stays up: the fund sells
    glide(high, 1, 3, 0.02);
  }
  return out.slice(0, hours * 2);
}

async function main() {
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  assert.ok(DAYS >= 1.5, 'DIP_SOAK_DAYS must be at least 1.5: a shorter run has no crash and no pump in it');
  useInkFees(RPC);
  keepMining(pub);
  await whaleSetup();
  await anvil('anvil_setBalance', [fundKey.address, toHex(parseEther('0.2005'))]);
  const p0 = await price();
  const plan = course(Math.ceil(DAYS * 24));
  const steps = plan.length * 6;
  console.log(`${DAYS} days of pretended time: ${steps} looks, the market follows ${plan.length} half-hour targets from ${Math.min(...plan).toFixed(2)} to ${Math.max(...plan).toFixed(2)} times today's price${CHAOS ? ', and the RPC loses about one request in eight' : ''}`);

  // The bot only reports the third failure in a row, so the test listens for every single one.
  let failures = 0;
  const report = console.error;
  console.error = (...args: unknown[]) => {
    if (String(args[0]).startsWith('[dip]') && String(args[0]).includes('failed')) failures++;
    report(...args);
  };

  let farm = start();
  let now = Date.now();
  let lastTrade = 0;
  let cashBefore = 0n;
  const tally = { bought: 0, sold: 0, failed: 0, threw: 0, restarts: 0, spent: 0n, received: 0n, soldCost: 0n };
  const began = Date.now();

  for (let step = 0; step < steps; step++) {
    now += 5 * MINUTE;
    if (step % 6 === 0) await moveTo(p0 * plan[step / 6]);
    if (step > 0 && step % 61 === 0) {
      farm = start(); // the bot was restarted: only the database is left
      tally.restarts++;
    }
    const ethBefore = await pub.getBalance({ address: fundKey.address });
    cashBefore = ethBefore > RESERVE ? ethBefore - RESERVE : 0n;

    let e: DipEvent | null = null;
    const lookBegan = Date.now();
    chaosOn = CHAOS;
    try {
      // A look that hangs is a failure of its own: the bot would stand still.
      let alarm: NodeJS.Timeout | undefined;
      const hung = new Promise<never>((_, reject) => (alarm = setTimeout(() => reject(new Error(`look ${step} did not finish within 5 minutes`)), 300_000)));
      e = await Promise.race([farm.checkDip(now), hung]).finally(() => clearTimeout(alarm));
    } catch (err) {
      if (err instanceof Error && err.message.includes('did not finish')) throw err;
      // With a failing RPC a look can fail as a whole. It must only ever fail cleanly: the next look carries on.
      if (!CHAOS) throw err;
      tally.threw++;
    } finally {
      chaosOn = false;
    }
    if (Date.now() - lookBegan > 15_000) console.log(`    look ${step} took ${Math.round((Date.now() - lookBegan) / 1000)}s${e ? ` (${e.kind})` : ''}`);

    if (e?.kind === 'failed') {
      // Only reported at the third failure in a row.
      assert.ok(CHAOS, `trades kept failing at look ${step}: ${e.error}`);
      tally.failed++;
    }
    if (e?.kind === 'bought') {
      tally.bought++;
      tally.spent += e.wei;
      assert.ok(e.underPercent >= settings.DIP_PERCENT - 1e-9, `look ${step}: bought only ${e.underPercent.toFixed(1)}% under the average`);
      assert.ok(e.wei >= settings.dipMinBuyWei && e.wei <= settings.dipMaxBuyWei && e.wei <= cashBefore, `look ${step}: bought for ${formatEther(e.wei)} ETH with ${formatEther(cashBefore)} waiting`);
      const { since } = db.dipFallMarks(DIP_FUND, coin.key);
      const spent = db.openDipLots(DIP_FUND, coin.key).filter((l) => l.buyTx !== null && l.boughtAt > since).reduce((a, l) => a + l.costWei, 0n);
      if (!CHAOS) assert.ok(spent * 100n <= (cashBefore + spent - e.wei) * BigInt(settings.DIP_CRASH_STOP_PERCENT) + 100n, `look ${step}: the crash stop let ${formatEther(spent)} ETH go into one fall`);
    }
    if (e?.kind === 'sold') {
      tally.sold++;
      tally.received += e.receivedWei;
      tally.soldCost += e.costWei;
      // Double, less the pool's 1% and what the sale itself moves the price.
      assert.ok(e.receivedWei * 100n >= e.costWei * 185n, `look ${step}: sold for ${formatEther(e.receivedWei)} ETH what had cost ${formatEther(e.costWei)}`);
    }
    if (e?.kind === 'bought' || e?.kind === 'sold') {
      assert.ok(now - lastTrade >= settings.DIP_TRADE_EVERY_MINUTES * MINUTE, `look ${step}: two trades within the hour`);
      lastTrade = now;
    }
    if (!CHAOS) {
      assert.equal(failures, 0, `look ${step}: a purchase or sale failed`);
      // After every look: every coin in the wallet belongs to exactly one recorded purchase, and the gas reserve is there.
      const [held, lots, ethNow] = [await coins(fundKey.address), db.openDipLots(DIP_FUND, coin.key), await pub.getBalance({ address: fundKey.address })];
      assert.equal(held, lots.reduce((a, l) => a + l.coins, 0n), `look ${step}: the records and the wallet differ`);
      assert.ok(ethNow >= RESERVE / 2n, `look ${step}: the gas reserve is used up (${formatEther(ethNow)} ETH left)`);
    }
    if (step % 144 === 143) console.log(`    after ${((step + 1) / 288).toFixed(1)} days: ${tally.bought} purchases, ${tally.sold} sales, ${db.openDipLots(DIP_FUND, coin.key).length} open, ${formatEther(await pub.getBalance({ address: fundKey.address }))} ETH in the fund (${Math.round((Date.now() - began) / 1000)}s)`);
  }

  // A few quiet looks at the end (no chaos, no trading rule in the way), so that whatever a lost answer left behind
  // is put right. Then the records must match the wallet again.
  let quiet = 0;
  for (; quiet < 30; quiet++) {
    now += 5 * MINUTE;
    await farm.checkDip(now);
    const [held, lots] = [await coins(fundKey.address), db.openDipLots(DIP_FUND, coin.key)];
    if (held === lots.reduce((a, l) => a + l.coins, 0n)) break;
  }
  const [held, lots, ethEnd] = [await coins(fundKey.address), db.openDipLots(DIP_FUND, coin.key), await pub.getBalance({ address: fundKey.address })];
  assert.equal(held, lots.reduce((a, l) => a + l.coins, 0n), 'at the end the records match the wallet');
  const totals = db.dipTotals(DIP_FUND, coin.key);
  const worth = BigInt(Math.floor((Number(held) / 1e18) * (await price()) * 1e18));
  console.log(`    trades the bot saw: ${tally.bought} purchases for ${formatEther(tally.spent)} ETH, ${tally.sold} sales for ${formatEther(tally.received)} ETH (cost ${formatEther(tally.soldCost)})`);
  console.log(`    the fund started with 0.2005 ETH and ends with ${formatEther(ethEnd)} ETH and ${lots.length} unsold purchases worth about ${formatEther(worth)} ETH`);
  if (CHAOS) {
    console.log(`    ${lost} requests or answers were lost; ${tally.threw} looks failed as a whole; ${failures} purchases or sales failed in the bot's eyes, ${tally.failed} times three in a row; ${tally.restarts} restarts; the records were right again after ${quiet} quiet looks`);
    assert.ok(lost > steps / 20, 'the chaos did happen');
    assert.ok(ethEnd >= RESERVE / 2n, 'the gas reserve is still there');
    // Whatever was lost on the way: the fund can't have spent more than it had, and never bought outside the limits.
    assert.ok(tally.bought + tally.sold > 0, 'and the fund did trade through it');
  } else {
    assert.ok(tally.bought >= 3 && tally.sold >= 2, `the fund traded: ${tally.bought} purchases, ${tally.sold} sales`);
    assert.deepEqual([totals.buys, totals.sells, totals.spentWei, totals.receivedWei], [tally.bought, tally.sold, tally.spent, tally.received], 'the records hold exactly the trades that were made');
    // All ETH is accounted for: what it started with, less purchases, plus sales, less gas (well under 0.002 ETH here).
    const expected = parseEther('0.2005') - tally.spent + tally.received;
    assert.ok(ethEnd <= expected && expected - ethEnd < parseEther('0.002'), `ETH unaccounted for: has ${formatEther(ethEnd)}, expected about ${formatEther(expected)}`);
    assert.ok(tally.received > tally.soldCost * 2n * 93n / 100n, 'what was sold brought about double');
  }
  console.log(`\nDip fund soak test passed (${Math.round((Date.now() - began) / 1000)}s)`);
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
