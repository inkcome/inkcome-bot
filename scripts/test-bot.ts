// The TEST bot: the real bot code on a local copy of Ink with fake ETH. Production is never touched.
// Uses only .env.test (own Telegram bot, own Privy app) and its own database, and refuses to start if any of
// those keys is production's. Every start is a clean one: new copy of Ink, empty database.
// Needs Foundry's anvil (https://getfoundry.sh). Run: npm run test:bot
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrivyClient } from '@privy-io/node';
import { parse } from 'dotenv';
import { createWalletClient, encodeFunctionData, http, parseEther, parseUnits, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { erc20Abi, wethAbi } from '../src/chain/abis.js';
import { ADDR } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { Db } from '../src/db.js';
import { buyCoin, coinOfFund, COINS, readPrice } from '../src/farm/dip.js';
import { readPool } from '../src/farm/lp.js';
import { forkTools, useInkFees } from './lib/fork.js';
import { deployHook, hasForge } from './lib/hook.js';
import { marketTools } from './lib/market.js';
import { createBotKey } from './lib/privy-key.js';
import { installSampleRewards } from './lib/sample-rewards.js';
import { isTestDipBotName, PRODUCTION_BOT, PUBLIC_INK_RPC, testEnvProblems } from './lib/test-env.js';

const ROOT = resolve(import.meta.dirname, '..');
const TEST_ENV = resolve(ROOT, '.env.test');
const TEST_DB = resolve(ROOT, 'test-bot.db');
const PORT = 8555;
const FORK_URL = `http://127.0.0.1:${PORT}`;
const FAUCET: Address = '0x00000000000000000000000000000000Fa0ce700';
const TEST_FEE_ADDRESS = '0x000000000000000000000000000000000000dEaD';
const DAY = 86_400;

const HELP = `Type here while the bot runs (applies to every test wallet):
  eth 0.02    send fake ETH, like a deposit
  usdc 10     send fake USDC, like a deposit
  low         leave only 0.0003 ETH in the wallet, to see the low-balance alert after the next "day"
  day         skip one day ("day 7" skips a week)
  trade       others trade on Aero, so a yield farming position earns something
  price -20   ETH's price falls by 20% ("price 20": rises), so a yield farming range has to move
  hookfee 0.001  send fake WETH to INKCOME's own dip fund, as INKCOME's hook does on the real network: the fund turns it into ETH
              (swaps through the hook itself: 🪝 in the menu; on this copy its 0.2% goes to the real fund's wallet, not to the test fund)
  fund 0.05   send fake ETH to INKCOME's own dip fund (see 📉 in the menu)
  dip         make the bot's price memory say that $INKCOME, and every coin you have a fund for, is a third under its average: the funds start buying
  pump        a whale buys $INKCOME until its price has more than doubled: the funds sell what they bought
              (your own fund: "eth 0.2", then 📉 in the menu, "Open a fund", and send a coin's address,
               for example $INKCOME 0x1cAE066C0da5CB20f6EFE62fD6B36991d5985858 or kBTC 0x73E0C0d45E048D25Fc26Fa3159b0aA04BfA4Db98)
  help        show this list
  Ctrl+C      stop`;

function stop(message: string): never {
  console.error(`\nThe test bot did not start.\n${message}\n`);
  process.exit(1);
}

async function readTestEnv(): Promise<Record<string, string>> {
  if (process.env.RAILWAY_ENVIRONMENT) stop('It only runs on your own computer, never on Railway.');
  if (!existsSync(TEST_ENV)) copyFileSync(resolve(ROOT, '.env.test.example'), TEST_ENV);
  if (!existsSync(resolve(ROOT, '.env'))) stop("There is no .env here, so the test keys can't be compared with production.");
  const test = parse(readFileSync(TEST_ENV));
  const production = parse(readFileSync(resolve(ROOT, '.env')));
  const problems = testEnvProblems(test, production);
  if (problems.length) stop(problems.map((p) => `  • ${p}`).join('\n'));

  const me = (await fetch(`https://api.telegram.org/bot${test.TELEGRAM_BOT_TOKEN}/getMe`)
    .then((r) => r.json())
    .catch(() => stop("Telegram can't be reached. Check your internet connection."))) as { ok: boolean; result?: { username: string } };
  if (!me.ok || !me.result) stop('Telegram does not accept TELEGRAM_BOT_TOKEN in .env.test. Copy it again from @BotFather.');
  if (me.result.username.toLowerCase() === PRODUCTION_BOT) stop(`TELEGRAM_BOT_TOKEN in .env.test belongs to @${PRODUCTION_BOT}, the production bot.`);
  if (test.TELEGRAM_DIP_BOT_TOKEN?.trim()) {
    const dip = (await fetch(`https://api.telegram.org/bot${test.TELEGRAM_DIP_BOT_TOKEN.trim()}/getMe`)
      .then((r) => r.json())
      .catch(() => stop("Telegram can't be reached. Check your internet connection."))) as { ok: boolean; result?: { username: string } };
    if (!dip.ok || !dip.result) stop('Telegram does not accept TELEGRAM_DIP_BOT_TOKEN in .env.test. Copy it again from @BotFather, or leave it empty.');
    if (dip.result.username.toLowerCase() === PRODUCTION_BOT || !isTestDipBotName(dip.result.username)) stop(`TELEGRAM_DIP_BOT_TOKEN in .env.test belongs to @${dip.result.username}. The test dip bot must have "test" in its username, so that the real one is never used by mistake.`);
  }

  if (!test.PRIVY_BOT_KEY_QUORUM_ID) {
    const key = await createBotKey(TEST_ENV, { appId: test.PRIVY_APP_ID, appSecret: test.PRIVY_APP_SECRET }).catch((err) =>
      stop(`Privy did not accept PRIVY_APP_ID and PRIVY_APP_SECRET in .env.test (${err?.status ? `HTTP ${err.status}` : 'no answer'}).`),
    );
    Object.assign(test, key);
    console.log('Created the signing key for the test wallets and saved it in .env.test.');
  }

  // The bot's settings come from here alone. dotenv would fill any gap from .env, so it's pointed at .env.test.
  for (const key of [...Object.keys(production), 'ADMIN_TELEGRAM_ID', 'TELEGRAM_DIP_BOT_TOKEN']) delete process.env[key];
  Object.assign(process.env, {
    DOTENV_PATH: TEST_ENV,
    DOTENV_QUIET: 'true',
    TELEGRAM_BOT_TOKEN: test.TELEGRAM_BOT_TOKEN,
    TELEGRAM_DIP_BOT_TOKEN: test.TELEGRAM_DIP_BOT_TOKEN ?? '',
    PRIVY_APP_ID: test.PRIVY_APP_ID,
    PRIVY_APP_SECRET: test.PRIVY_APP_SECRET,
    PRIVY_BOT_SIGNER_PRIVATE_KEY: test.PRIVY_BOT_SIGNER_PRIVATE_KEY,
    PRIVY_BOT_KEY_QUORUM_ID: test.PRIVY_BOT_KEY_QUORUM_ID,
    INK_RPC_URL: FORK_URL,
    DATABASE_PATH: TEST_DB,
    DRY_RUN: 'false', // real transactions, but only on the local fork
    SCHEDULER_TICK_SECONDS: '15',
    FEE_ADDRESS: TEST_FEE_ADDRESS,
    LP_ENABLED: 'on',
    HOOK_ENABLED: 'on',
    // The dip fund: on for everyone, with a one-day average and a trade every 2 minutes, so it can be watched working.
    DIP_ENABLED: 'on',
    DIP_AVERAGE_DAYS: '1',
    DIP_TRADE_EVERY_MINUTES: '2',
  });
  return test;
}

const rpc = async (method: string): Promise<unknown> => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] });
  const res = await fetch(FORK_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  return ((await res.json()) as { result?: unknown }).result;
};

async function startFork(source: string): Promise<void> {
  const taken = await rpc('eth_chainId').then(() => true, () => false);
  if (taken) stop(`Port ${PORT} is already in use. Is another test bot running? If not, a local chain was left behind: "lsof -ti tcp:${PORT} -sTCP:LISTEN" shows its process number, and "kill <number>" stops it.`);
  // Detached, so Ctrl+C reaches only the bot: it finishes a running round first, and then the fork is stopped.
  const anvil = spawn('anvil', ['--fork-url', source, '--chain-id', '57073', '--port', String(PORT), '--block-time', '2', '--silent'], { stdio: 'ignore', detached: true });
  let ended = false;
  let ready = false;
  anvil.on('error', () => stop('anvil is not installed. Get Foundry from https://getfoundry.sh'));
  anvil.on('exit', () => {
    ended = true;
    if (!ready) return;
    console.error('\nThe local copy of Ink stopped, so the test bot stops too.');
    process.exit(1);
  });
  process.on('exit', () => anvil.kill());
  // A signal without a handler ends the bot without the 'exit' event, which would leave the fork running and its port taken.
  process.on('SIGHUP', () => process.exit(1)); // the terminal was closed
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    // src/index.ts adds its own one-time handler, which finishes a running round before stopping. When that one is not
    // there yet (still starting up) or is used up (a second Ctrl+C), stop at once.
    process.on(signal, () => {
      if (process.listenerCount(signal) === 1) process.exit(1);
    });
  }
  for (let i = 0; i < 60 && !ended; i++) {
    // anvil_nodeInfo only exists on anvil: proof that the bot is about to talk to the fork and not to real Ink.
    if (await rpc('anvil_nodeInfo').catch(() => null)) {
      ready = true;
      return;
    }
    await sleep(500);
  }
  stop('The local copy of Ink did not start. Check your internet connection, or FORK_RPC_URL in .env.test.');
}

async function main() {
  const test = await readTestEnv();
  console.log('Making a local copy of Ink…');
  await startFork(test.FORK_RPC_URL?.trim() || PUBLIC_INK_RPC);

  // Last check on what the bot will really use.
  const { loadConfig } = await import('../src/config.js');
  const cfg = loadConfig();
  if (cfg.INK_RPC_URL !== FORK_URL || cfg.DATABASE_PATH !== TEST_DB || cfg.TELEGRAM_BOT_TOKEN !== test.TELEGRAM_BOT_TOKEN || cfg.TELEGRAM_DIP_BOT_TOKEN !== (test.TELEGRAM_DIP_BOT_TOKEN?.trim() || undefined) || cfg.PRIVY_APP_ID !== test.PRIVY_APP_ID || cfg.ADMIN_TELEGRAM_ID !== undefined) {
    stop('The bot picked up settings that are not from .env.test.');
  }

  for (const suffix of ['', '-wal', '-shm']) rmSync(TEST_DB + suffix, { force: true });
  const db = new Db(TEST_DB);
  const pub = makePublicClient(FORK_URL);
  const { anvil, warp, sendAs, fundUsdc, setMerklRoot } = forkTools(pub);
  useInkFees(FORK_URL);
  installSampleRewards(setMerklRoot);

  // INKCOME's hook: on this copy of Ink through the real deployment script, and switched on for every test wallet.
  const hookReady = hasForge();
  if (hookReady) {
    await deployHook(pub, FORK_URL);
    console.log("INKCOME's hook is on this copy of Ink.");
  } else {
    console.log("forge is not installed (https://getfoundry.sh), so INKCOME's hook is not on this copy of Ink: swaps go the usual way.");
  }

  // The dip fund's wallet, made by Privy's test app like the others.
  const { getOrCreateDipFund } = await import('../src/privy/wallets.js');
  const dipFund = (await getOrCreateDipFund(cfg)).address;
  const coin = COINS.inkcome;
  /** Writes two recent notes at today's price, so the bot takes it as steady and not as a spike. */
  const steadyAt = (price: number) => {
    for (const minutesAgo of [6, 1]) db.savePrice(coin.key, Date.now() - minutesAgo * 60_000, price);
  };

  // "day" moves the bot's clock and the fork's together. Requests to Privy keep the real time.
  const realNow = Date.now;
  let skippedMs = 0;
  Date.now = () => realNow() + skippedMs;
  PrivyClient.prototype.getRequestExpiry = (ms = 15 * 60_000) => realNow() + ms;

  const skip = async (days: number) => {
    await warp(days * DAY);
    skippedMs += days * DAY * 1000;
  };

  const wallets = () => db.allUsers().map((u) => u.address);
  const sendEth = async (to: Address, wei: bigint) => {
    await anvil('anvil_setBalance', [FAUCET, toHex(wei + parseEther('1'))]);
    await sendAs(FAUCET, { to, value: toHex(wei) });
  };

  // New wallets get a first deposit by themselves, once the bot has noted the empty starting balance.
  const funded = new Set<number>();
  const fundNewUsers = async () => {
    for (const u of db.allUsers()) {
      if (funded.has(u.tgId) || !db.getBalances(u.tgId)) continue;
      await sendEth(u.address, parseEther('0.05'));
      await fundUsdc(u.address, parseUnits('20', 6));
      funded.add(u.tgId);
      console.log(`[test] sent 0.05 fake ETH and 20 fake USDC to ${u.address}. The deposit message follows within 2 minutes.`);
    }
  };
  const keepFunding = async () => {
    for (;;) {
      await fundNewUsers().catch((err) => console.error('[test] could not send the fake deposit, trying again:', err.shortMessage ?? err));
      await sleep(3_000);
    }
  };
  void keepFunding();

  // Made on first use: it takes a while, and only Yield farming needs it.
  const market = marketTools(pub);
  let marketReady: Promise<void> | undefined;
  const openMarket = () => {
    marketReady ??= market.setUpWhale().catch((err) => {
      marketReady = undefined;
      throw err;
    });
    return marketReady;
  };
  const changePrice = async (percent: number) => {
    console.log('[test] moving the price, this can take a minute or two…');
    await openMarket();
    const usd = (await market.price()) * (1 + percent / 100);
    await market.movePrice(usd);
    await market.setOraclePrice(usd);
    const { tick } = await readPool({ pub });
    const outside = () => db.currentLps().filter((p) => p.step === 'open' && (tick < p.tickLower! || tick >= p.tickUpper!));
    if (!outside().length) return console.log(`[test] ETH is now $${usd.toFixed(0)}. No yield farming range was left, so nothing has to move.`);
    console.log(`[test] ETH is now $${usd.toFixed(0)}, outside the range. Waiting for the bot to notice (up to 2 minutes)…`);
    for (let i = 0; i < 150 && outside().some((p) => p.outSince === null); i++) await sleep(1000);
    await skip(1 / 24);
    console.log('[test] skipped an hour. The bot moves the range within 2 minutes and sends a message.');
  };

  const run = async (line: string) => {
    const [command = '', arg] = line.trim().toLowerCase().split(/\s+/);
    const amount = arg === undefined ? null : Number(arg);
    if (!command) return;
    if (command === 'price') {
      if (amount === null || !(Math.abs(amount) >= 1 && amount >= -60 && amount <= 100)) return console.log('[test] type for example "price -20" or "price 20" (from -60 to 100).');
      return changePrice(amount);
    }
    if (amount !== null && !(amount > 0 && amount <= 1_000)) return console.log('[test] the number must be between 0 and 1000.');
    if (command === 'hookfee') {
      const wei = parseEther(String(amount ?? 0.001));
      await anvil('anvil_setBalance', [FAUCET, toHex(wei + parseEther('1'))]);
      await sendAs(FAUCET, { to: ADDR.WETH, value: toHex(wei), data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }) });
      await sendAs(FAUCET, { to: ADDR.WETH, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [dipFund, wei] }) });
      return console.log("[test] fake WETH sent to INKCOME's own dip fund. From 0.0001 WETH the fund turns it into ETH within 15 seconds: press 📉 in the menu, then \"INKCOME's own fund\".");
    }
    if (command === 'fund') {
      await sendEth(dipFund, parseEther(String(amount ?? 0.05)));
      return console.log('[test] fake ETH sent to the dip fund. It only buys in a dip: type "dip". Press 📉 in the menu.');
    }
    if (command === 'dip') {
      const now = (await readPrice(pub, coin))!;
      db.prunePrices(Date.now() + 1); // the real history makes way for the staged one
      for (let h = 1; h <= 25; h++) db.savePrice(coin.key, Date.now() - h * 3_600_000 + 1, now * 1.5);
      steadyAt(now);
      // The same for every other coin a user has a fund for.
      const others = [...new Map(db.openDipFunds().filter((f) => f.coin !== coin.key).map((f) => [f.coin, coinOfFund(f)])).values()];
      for (const other of others) {
        const price = await readPrice(pub, other);
        if (price === null) continue;
        for (let h = 1; h <= 25; h++) db.savePrice(other.key, Date.now() - h * 3_600_000 + 1, price * 1.5);
        for (const minutesAgo of [11, 6]) db.savePrice(other.key, Date.now() - minutesAgo * 60_000, price);
      }
      return console.log(`[test] the bot's price memory now says $INKCOME${others.length ? ` and ${others.map((o) => o.symbol).join(', ')}` : ''} is a third under its average of the last day. A fund with ETH buys within 15 seconds, and again every 2 minutes (a "careful" fund waits for a deeper dip). Press 📉 in the menu.`);
    }
    if (command === 'pump') {
      const whale = privateKeyToAccount(generatePrivateKey());
      await anvil('anvil_setBalance', [whale.address, toHex(parseEther('100'))]);
      const before = (await readPrice(pub, coin))!;
      const ctx = { pub, wallet: createWalletClient({ account: whale, chain: ink, transport: http(FORK_URL) }), address: whale.address, dryRun: false, gasReserveWei: 0n, slippageBps: 100 };
      for (let spent = 0; spent < 60 && (await readPrice(pub, coin))! < before * 2.6; spent += 5) await buyCoin(ctx, coin, parseEther('5'), []);
      const after = (await readPrice(pub, coin))!;
      steadyAt(after);
      return console.log(`[test] a whale bought $INKCOME: its price is now ${(after / before).toFixed(1)} times what it was. The fund sells one purchase every 2 minutes. Press 📉 in the menu.`);
    }
    if (!['eth', 'usdc', 'low', 'day', 'trade'].includes(command)) return console.log(HELP);
    if (!wallets().length) return console.log('[test] no wallet yet: send /start to the test bot first.');
    if (command === 'eth') {
      for (const w of wallets()) await sendEth(w, parseEther(String(amount ?? 0.02)));
      console.log('[test] fake ETH sent. The deposit message follows within 2 minutes.');
    } else if (command === 'usdc') {
      for (const w of wallets()) await fundUsdc(w, parseUnits(String(amount ?? 10), 6));
      console.log('[test] fake USDC sent. The deposit message follows within 2 minutes.');
    } else if (command === 'trade') {
      console.log('[test] trading on Aero, this can take a minute or two…');
      await openMarket();
      const usd = await market.price();
      for (const target of [1.05, 0.95, 1.05, 0.95, 1]) await market.movePrice(usd * target);
      console.log('[test] done. Press 🔄 Refresh under 💧 Yield farming to see the fees.');
    } else if (command === 'low') {
      for (const w of wallets()) await anvil('anvil_setBalance', [w, toHex(parseEther('0.0003'))]);
      console.log('[test] only 0.0003 ETH left. If farming is on, type "day": the alert comes with the next round.');
    } else {
      const days = Math.max(1, Math.round(amount ?? 1));
      if (days > 1) {
        // Farm once before the last day. Otherwise the week before a weekly report is empty, and none is sent.
        const from = Date.now();
        await skip(days - 1);
        console.log(`[test] skipped ${days - 1} day(s), letting a farming round run before the last one…`);
        const farmed = () => db.activeUsers().every((u) => db.activitySince(u.tgId, from + DAY * 1000).txCount > 0);
        for (let i = 0; i < 60 && !farmed(); i++) await sleep(1000);
      }
      await skip(1);
      console.log(`[test] skipped ${days} day(s): it is now ${new Date(Date.now()).toUTCString()}. Due rounds start within 15 seconds.`);
    }
  };
  let commands = Promise.resolve();
  createInterface({ input: process.stdin }).on('line', (line) => {
    commands = commands.then(() => run(line)).catch((err) => console.error('[test]', err.shortMessage ?? err));
  });

  console.log(`\nTEST BOT: fake money on a local copy of Ink. Never send real ETH to a test wallet.\n\n${HELP}\n`);
  await import('../src/index.js');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
