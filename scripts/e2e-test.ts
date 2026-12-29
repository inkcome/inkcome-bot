// A user's whole journey through the real bot, on a local fork of Ink (no real funds): every step is a message or a
// button that is really on the screen, and the result is checked on-chain. Only two things are stand-ins: Telegram's
// delivery, and a throwaway key instead of a Privy wallet. Add "show" to print the conversation.
// Run: FORK_RPC_URL=http://127.0.0.1:8545 npx tsx scripts/e2e-test.ts (start anvil first, see lp-fork-test.ts)
// scripts/e2e-privy.ts runs the same journey with real Privy wallets from the test bot's Privy app in place of the key.
import assert from 'node:assert/strict';
import { createWalletClient, encodeFunctionData, formatEther, http, parseEther, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { PrivyClient } from '@privy-io/node';
import { createBot } from '../src/bot.js';
import { aeroPositionsAbi, erc20Abi, veloRouterAbi } from '../src/chain/abis.js';
import { ADDR, INKCOME_HOOK } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { FarmService } from '../src/farm/service.js';
import { getOrCreateWallet } from '../src/privy/wallets.js';
import { DEFAULT_STRATEGY } from '../src/farm/types.js';
import { createWatch } from '../src/watcher.js';
import { COINS, readPrice } from '../src/farm/dip.js';
import { readHook } from '../src/farm/hook.js';
import { forkTools, keepMining, useInkFees } from './lib/fork.js';
import { deployHook, hasForge } from './lib/hook.js';
import { marketTools, WHALE } from './lib/market.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

const RPC = process.env.FORK_RPC_URL ?? 'http://127.0.0.1:8545';
const SHOW = process.argv.includes('show');
const ME = 1;
const pub = makePublicClient(RPC);
pub.pollingInterval = 100;
const { anvil, sendAs, fundUsdc } = forkTools(pub);
const market = marketTools(pub);
const FAUCET: Address = '0x00000000000000000000000000000000Fa0ce700';

// The bot's clock can be moved forward, like in the test bot.
let skipped = 0;
const realNow = Date.now;
Date.now = () => realNow() + skipped;
const minutes = (n: number) => void (skipped += n * 60_000);

/** Set by scripts/e2e-privy.ts: sign with real Privy wallets of the TEST Privy app (.env.test), not with throwaway keys. */
const PRIVY = process.env.E2E_PRIVY === 'test';
/** The Telegram user the Privy test wallet belongs to. Nobody has this id, and the wallet is never used on the real Ink. */
const PRIVY_TEST_USER = 990_000_001;
const localKey = privateKeyToAccount(generatePrivateKey());
/** The user's wallet: the throwaway key's address, or the Privy wallet's once main() has fetched it. */
const account: { address: Address } = { address: localKey.address };
const dest = privateKeyToAccount(generatePrivateKey()).address;
const treasury = privateKeyToAccount(generatePrivateKey()).address;
/** Stands in for the dip fund's Privy wallet. */
const dipFundKey = privateKeyToAccount(generatePrivateKey());
const dipFund: { address: Address } = { address: dipFundKey.address };
/** INKCOME's hook is put on the fork with Foundry's forge. Without forge that part is left out, and the hook stays off. */
const HOOK = hasForge();
const cfg = {
  ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, gasReserveWei: parseEther('0.0005'), feeAddress: treasury, ADMIN_TELEGRAM_ID: ME,
  LP_ENABLED: 'admin' as const, LP_FEE_PERCENT: 10, LP_MIN_USD: 50, LP_MAX_USD: 500, LP_TOTAL_USD: 25_000, LP_RANGE_PERCENT: 15,
  HOOK_ENABLED: HOOK ? ('admin' as const) : ('off' as const),
  DIP_ENABLED: 'admin' as const, DIP_PERCENT: 25, DIP_AVERAGE_DAYS: 1, DIP_BUY_PERCENT: 10, dipMaxBuyWei: parseEther('0.02'), dipMinBuyWei: parseEther('0.002'), DIP_SELL_AT_PERCENT: 100, DIP_TRADE_EVERY_MINUTES: 60,
};
const db = new Db(':memory:');
const farm = new FarmService(cfg, db);
(farm as unknown as { pub: typeof pub }).pub = pub;
const ctxFor = farm.ctxFor.bind(farm);
farm.ctxFor = (u) => ({ ...ctxFor(u), ...(PRIVY ? {} : { wallet: createWalletClient({ account: localKey, chain: ink, transport: http(RPC) }) }), fetchRewards: async () => ({ usdc: null, points: null }) });
if (!PRIVY) farm.dipFundWallet = async () => ({ wallet: createWalletClient({ account: dipFundKey, chain: ink, transport: http(RPC) }), address: dipFundKey.address });
const { bot, alerts, lpEvent, dipEvent, finished } = createBot(cfg, db, farm, { restart: async () => {} });
const checkDeposits = createWatch({ db, farm, onDeposit: alerts.deposit, onReport: alerts.report });
const checkPositions = async () => {
  for (const e of await farm.checkLps()) await lpEvent(e);
};
const checkDip = async () => {
  const e = await farm.checkDip();
  if (e) await dipEvent(e);
};
const checkDipFunds = async () => {
  for (const e of await farm.checkDipFunds()) await dipEvent(e);
};

// ---------- A person looking at the chat ----------

interface Message { text: string; buttons: { text: string; data?: string }[] }
const chatLog: Message[] = [];
const plain = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
bot.api.config.use(async (_prev, method, payload) => {
  const p = payload as { text?: string; reply_markup?: { inline_keyboard?: { text: string; callback_data?: string }[][] } };
  if (method === 'sendMessage' || method === 'editMessageText') {
    assertValidTelegramHtml(p.text!);
    const m = { text: plain(p.text!), buttons: (p.reply_markup?.inline_keyboard ?? []).flat().map((b) => ({ text: b.text, data: b.callback_data })) };
    chatLog.push(m);
    if (SHOW) console.log(`\nBOT: ${m.text}${m.buttons.length ? `\n     [${m.buttons.map((b) => b.text).join('] [')}]` : ''}`);
  }
  if (method === 'getMe') return { ok: true, result: { id: 9, is_bot: true, first_name: 'T', username: 'test_bot' } } as never;
  return { ok: true, result: { message_id: 1, date: 0, chat: { id: 0, type: 'private' } } } as never;
});

let n = 1;
const from = { id: ME, is_bot: false, first_name: 'U' };
const chat = { id: ME, type: 'private' as const, first_name: 'U' };
/** Runs one step and returns the bot's messages about it, also those that come after its transactions. */
async function step(what: string, fn: () => Promise<unknown>): Promise<string> {
  if (SHOW) console.log(`\n>>>> ${what}`);
  const start = chatLog.length;
  await fn();
  await finished();
  return chatLog.slice(start).map((m) => m.text).join('\n---\n');
}
const type = (text: string) => step(`types: ${text}`, () => bot.handleUpdate({ update_id: n++, message: { message_id: n, date: 1, chat, from, text, ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.length }] } : {}) } } as never));
/** Presses the newest button with this label. Fails if there is no such button on the screen. */
const press = (label: string | RegExp) => {
  const button = [...chatLog].reverse().flatMap((m) => m.buttons).find((b) => (typeof label === 'string' ? b.text === label : label.test(b.text)));
  assert.ok(button?.data, `no button "${label}" on the screen`);
  return step(`presses: ${button.text}`, () => bot.handleUpdate({ update_id: n++, callback_query: { id: String(n), from, chat_instance: 'c', data: button.data, message: { message_id: n, date: 1, chat, text: 'x' } } } as never));
};

// ---------- What really happened on-chain ----------

const eth = (who: Address) => pub.getBalance({ address: who });
const token = (t: Address, who: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const positions = () => pub.readContract({ address: ADDR.AERO_POSITIONS, abi: aeroPositionsAbi, functionName: 'balanceOf', args: [account.address] });
const near = (a: bigint, b: bigint, tolerance: bigint, msg: string) => assert.ok((a > b ? a - b : b - a) <= tolerance, `${msg}: ${formatEther(a)} vs ${formatEther(b)}`);
const depositEth = async (amount: string) => {
  await anvil('anvil_setBalance', [FAUCET, toHex(parseEther(amount) + parseEther('1'))]);
  await sendAs(FAUCET, { to: account.address, value: toHex(parseEther(amount)) });
};
const setPrice = async (usd: number) => {
  await market.movePrice(usd);
  await market.setOraclePrice(usd);
  minutes(2); // the bot remembers a price for a minute
};
const began = realNow();
const ok = (msg: string) => console.log(`OK  ${msg} (${Math.round((realNow() - began) / 1000)}s)`);

async function main() {
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073');
  useInkFees(RPC);
  keepMining(pub);
  await market.setUpWhale();
  if (HOOK) await deployHook(pub, RPC);
  await bot.init();
  const start = await market.price();
  await market.setOraclePrice(start);
  let walletId = 'w';
  if (PRIVY) {
    // Privy checks that a request is recent: it must see the real time, not this test's skipped-ahead clock.
    PrivyClient.prototype.getRequestExpiry = (ms = 15 * 60_000) => realNow() + ms;
    const wallet = await getOrCreateWallet(cfg, PRIVY_TEST_USER);
    walletId = wallet.walletId;
    account.address = wallet.address;
    dipFund.address = (await farm.dipFundCtx()).address;
    assert.equal(await eth(account.address), 0n, 'the Privy test wallet starts empty on this copy of Ink');
    console.log(`Signing with Privy's test app: user wallet ${account.address}, dip fund wallet ${dipFund.address}`);
  }
  db.insertUser({ tgId: ME, walletId, address: account.address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  await farm.rememberBalances(ME);

  // 1. Start and deposit
  assert.match(await type('/start'), /Your Ink wallet[\s\S]*Total: \$0[\s\S]*Airdrop farming: ⏸ off/);
  assert.match(await press('💧 Yield farming'), /You need at least \$50/, 'an empty wallet is told what is missing');
  await depositEth('0.25');
  await fundUsdc(account.address, 20_000_000n);
  assert.match(await step('a deposit arrives', checkDeposits), /Received 0\.25 ETH .* and 20 USDC/);
  ok('start, the menu, an empty wallet, and the deposit message');

  // 2. Open, earn, read the result
  await type('/menu');
  assert.match(await press('💧 Yield farming'), /You can lose money[\s\S]*How much do you want to put in/);
  assert.match(await press('$250'), /to work\?[\s\S]*You can end up with less/);
  const before = await eth(account.address);
  assert.match(await press('✅ Yes, start'), /Opening your position[\s\S]*Done, you're earning fees/);
  assert.equal(await positions(), 1n);
  near(before - (await eth(account.address)), db.currentLp(ME)!.depositWei, parseEther('0.0005'), 'only the chosen amount left the wallet');
  assert.match(await press('💧 Show position'), /🟢 Earning[\s\S]*Since you started: (about the same|\$0\.\d\d (more|less))/);
  for (const x of [1.05, 0.95, 1]) await market.movePrice(start * x);
  minutes(2);
  assert.match(await press('🔄 Refresh'), /Fees earned: \$\d+\.\d\d, of which/);
  assert.match(await type('/menu'), /Earning|Yield farming: 0\.\d+ ETH/);
  ok('open a $250 position, trading earns fees, and the wallet shows it');

  // 3. Airdrop farming runs next to it
  const nft = db.currentLp(ME)!.tokenId;
  assert.match(await press('▶️ Start airdrop farming'), /Airdrop farming is on/);
  assert.match(await press('⚡ Run now'), /Farming round[\s\S]*Tydro: supply/);
  await type('/menu');
  assert.match(await press('⏸ Pause airdrop farming'), /Airdrop farming paused[\s\S]*yield farming position is separate and keeps running/);
  assert.equal(db.currentLp(ME)!.tokenId, nft, 'the round left the position alone');
  ok('airdrop farming next to it, and pausing it says yield farming goes on');

  // 4. ETH falls 20%: the range moves by itself
  await setPrice(start * 0.8);
  await type('/yield');
  assert.match(chatLog.at(-1)!.text, /🟡 Not earning right now[\s\S]*Since you started: \$\d+\.\d\d less \(ETH fell 20%\)/);
  assert.equal(await step('two minutes later', checkPositions), '', 'not moved right away');
  minutes(31);
  assert.match(await step('half an hour later', checkPositions), /Your range was moved/);
  assert.match(await press('💧 Yield farming'), /🟢 Earning[\s\S]*Range moved once/);
  assert.notEqual(db.currentLp(ME)!.tokenId, nft);
  assert.equal(await positions(), 1n);
  assert.ok((await eth(treasury)) > 0n && db.getUser(ME)!.feeOwedWei === 0n, 'our share was paid');
  ok('ETH falls 20%: "not earning", then the range moves by itself');

  // 5. Withdrawing all ETH keeps gas for the position
  await type('/withdraw');
  await press(/^ETH/);
  await type('max');
  assert.match(await type(dest), /keeping 0\.0005 ETH as gas for your yield farming position/);
  assert.match(await press('Cancel'), /cancelled/);
  ok('withdrawing all ETH keeps the gas the position needs');

  // 6. Close
  await press('💧 Yield farming').catch(() => type('/yield'));
  await type('/yield');
  const worth = (await farm.lpStatus(db.getUser(ME)!))!.valueWei;
  assert.match(await press('📤 Close position'), /Close your position\?/);
  const [eth0, nothing] = [await eth(account.address), 10n ** 13n];
  assert.match(await press('✅ Close it'), /Closed\. The money is back in your wallet/);
  near((await eth(account.address)) - eth0, worth, worth / 100n, 'its full value came back as ETH');
  assert.ok((await positions()) === 0n && db.currentLp(ME) === null);
  assert.ok((await token(ADDR.WETH, account.address)) < nothing, 'no WETH left behind');
  ok('close: the full value is back in the wallet as ETH');

  // 7. A new position, then withdraw everything
  await type('/yield');
  assert.match(await press('$100'), /to work\?/);
  assert.match(await press('✅ Yes, start'), /Done, you're earning fees/);
  const p = await farm.portfolio(db.getUser(ME)!);
  const open = (await farm.lpStatus(db.getUser(ME)!))!.valueWei;
  await type('/withdraw');
  assert.match(chatLog.at(-1)!.text, /You also have a yield farming position\. Everything closes it too/);
  await press(/^💯 Everything/);
  assert.match(await type(dest), /what's on Tydro and in Yield farming/);
  assert.match(await press('✅ Confirm'), /Done[\s\S]*Aero: take out position[\s\S]*Send ETH[\s\S]*Airdrop farming is paused/);
  near(await eth(dest), p.eth + p.weth + p.tydroWeth + open, open / 50n, 'ETH from the wallet, Tydro and the position arrived');
  assert.ok((await token(ADDR.USDC, dest)) >= 19_990_000n, 'and the USDC');
  assert.ok((await positions()) === 0n && db.currentLp(ME) === null && (await eth(account.address)) < parseEther('0.0001'), 'nothing left behind');
  assert.match(await type('/menu'), /Airdrop farming: ⏸ off/);
  ok('"Withdraw everything" closes the position first, and everything arrives at the other address');

  // 8. INKCOME's hook, switched on for the admin only
  if (HOOK) {
    // The reference price is the real one again (step 4 lowered it together with Aero's price; the hook swaps elsewhere).
    await market.setOraclePrice(start);
    minutes(2);
    await depositEth('0.1');
    await step('a deposit arrives', checkDeposits);
    assert.match(await type('/strategy'), /INKCOME hook: a swap that would go to Velodrome goes through INKCOME's hook when that gives at least as good a rate[\s\S]*Swaps through INKCOME's hook pay 0\.2% to INKCOME's dip fund/);
    // This test bot's dip fund has a wallet of its own, and the hook pays the real fund's wallet: the admin is told.
    assert.match(await type('/hook'), /INKCOME hook[\s\S]*Paid to the dip fund so far: <?[\d.]+ ETH[\s\S]*Only you see this \(admin\)[\s\S]*on for you only[\s\S]*The fees don't reach this bot's fund/);
    const messages = chatLog.length;
    await bot.handleUpdate({ update_id: n++, message: { message_id: n, date: 1, chat: { ...chat, id: 2 }, from: { ...from, id: 2 }, text: '/hook', entities: [{ type: 'bot_command', offset: 0, length: 5 }] } } as never);
    assert.equal(chatLog.length, messages, 'nobody else sees the screen while it is on for the admin only');
    // Others have just sold ETH on Velodrome's small pool, so it pays less there: the hook is the cheaper route.
    await sendAs(WHALE, { to: ADDR.VELO_ROUTER, value: toHex(parseEther('0.02')), data: encodeFunctionData({ abi: veloRouterAbi, functionName: 'swapExactETHForTokens', args: [0n, [{ from: ADDR.WETH, to: ADDR.USDT0, stable: false }], WHALE, 2n ** 64n] }) });
    await type('/menu');
    const treasuryBefore = await eth(treasury);
    const [paidBefore, fundWethBefore] = [(await readHook(pub))!.totalFeesWei, await token(ADDR.WETH, INKCOME_HOOK.FUND)];
    const round = await press('⚡ Run now');
    assert.match(round, /Farming round[\s\S]*INKCOME hook: swap ETH -> USDT0[\s\S]*A swap went through INKCOME's hook[\s\S]*0\.2% of it goes to INKCOME's dip fund/);
    assert.ok((await token(ADDR.USDT0, account.address)) > 0n, 'USDT0 arrived');
    const fee = (await readHook(pub))!.totalFeesWei - paidBefore;
    assert.ok(fee > 0n, 'the hook paid 0.2%');
    assert.equal((await token(ADDR.WETH, INKCOME_HOOK.FUND)) - fundWethBefore, fee, "into the dip fund's wallet, as WETH");
    assert.ok(!round.includes('Platform fee') && (await eth(treasury)) === treasuryBefore && db.getUser(ME)!.feeOwedWei === 0n, 'and no platform fee was charged for that swap');
    await type('/menu');
    const shown = /Paid to the dip fund so far: ([\d.]+) ETH/.exec(await press('🪝 INKCOME hook'))?.[1];
    assert.ok(shown !== undefined && Math.abs(Number(shown) - Number(formatEther(paidBefore + fee))) < 0.000001, `the screen shows what the hook has paid: ${shown}`);
    ok("with the hook on, a round swaps through it, tells the user, 0.2% arrives in the dip fund's wallet, and the 🪝 screen shows it");
  } else {
    console.log("SKIP the part about INKCOME's hook: forge is not installed (https://getfoundry.sh)");
  }

  // 9. The dip fund (switched on for the admin only)
  await farm.checkDip(); // what the bot does by itself right after a start: read the coin's price history
  assert.match(await type('/dip'), /Dip funds[\s\S]*Your funds\nYou have none yet\./);
  assert.match(await press("INKCOME's own fund"), /INKCOME dip fund[\s\S]*25% or more under its 1-day average[\s\S]*1-day average: 0\.0\d+, so the price is [\d.]+% (under|over) it[\s\S]*ETH waiting for a dip: 0 ETH[\s\S]*No purchase yet[\s\S]*Only you see this \(admin\)/);
  const before9 = chatLog.length;
  await bot.handleUpdate({ update_id: n++, message: { message_id: n, date: 1, chat: { ...chat, id: 2 }, from: { ...from, id: 2 }, text: '/dip', entities: [{ type: 'bot_command', offset: 0, length: 4 }] } } as never);
  assert.equal(chatLog.length, before9, 'nobody else sees the fund while it is on for the admin only');
  // The owner sends the fund ETH. The bot's price memory says the coin is a third under its average of the last day.
  await sendAs(FAUCET, { to: dipFund.address, value: toHex(parseEther('0.0505')) });
  const coinPrice = (await readPrice(pub, COINS.inkcome))!;
  db.prunePrices(Date.now() + 1); // the real history, which the screen just loaded, makes way for the staged one
  for (let h = 1; h <= 25; h++) db.savePrice('inkcome', Date.now() - h * 3_600_000 + 1, coinPrice * 1.5);
  for (const minutesAgo of [11, 6]) db.savePrice('inkcome', Date.now() - minutesAgo * 60_000, coinPrice);
  assert.match(await step('the bot looks at the fund', checkDip), /The dip fund bought [\d,]+ \$INKCOME\nBought for 0\.005 ETH[\s\S]*under its average/);
  assert.ok((await token(ADDR.INKCOME, dipFund.address)) > 0n, 'the coins are in the fund');
  assert.match(await press('📉 Dip fund'), /traded less than an hour ago[\s\S]*\$INKCOME: [\d,]+, worth about 0\.00\d+ ETH[\s\S]*In 1 purchase[\s\S]*Bought once for 0\.005 ETH\./);
  assert.equal(await step('a minute later', checkDip), '', 'one purchase an hour');
  ok('the dip fund: the owner adds ETH, the fund buys in a dip, tells the owner, and its screen shows the purchase');

  // 10. A dip fund of the user's own, for a coin they name (the admin may open one while it is on for the admin only)
  await depositEth('0.2');
  await step('a deposit arrives', checkDeposits);
  const coinsHeld = () => token(ADDR.INKCOME, account.address);
  assert.match(await press('⬅️ Dip funds'), /Dip funds[\s\S]*any Ink coin with a pool the bot can trade in[\s\S]*You have none yet/);
  assert.match(await press('➕ Open a fund'), /Send me the coin's contract address on Ink[\s\S]*You can lose money[\s\S]*tiny test trade[\s\S]*Our fee is 0\.5% of each purchase and sale/);
  assert.match(await type('the coin of my friend'), /isn't a coin's address/);
  assert.match(await type(ADDR.USDC), /uses this token for airdrop farming[\s\S]*You can send another address/);
  assert.match(await type(dest), /There is no coin at this address on Ink/);
  const found = await type(ADDR.INKCOME);
  assert.match(found, /Looking for the coin[\s\S]*Pool: hookit, against ETH\nPrice: 0\.0\d+ ETH per million[\s\S]*moves the price by[\s\S]*How much ETH may the fund use\?\nYou have 0\.\d+ ETH free in your wallet/);
  assert.match(await type('5'), /Please choose between 0\.01 and 0\.\d+ ETH/);
  assert.match(await type('0.1'), /How should the \S+ fund trade with its 0\.1 ETH\?[\s\S]*Careful: buys when the price is 35% or more[\s\S]*Eager: buys when the price is 15% or more/);
  assert.match(await press('⚖️ Balanced'), /Open this fund\?[\s\S]*ETH for the fund: 0\.1 ETH[\s\S]*airdrop farming and withdrawals leave it alone[\s\S]*First, a test trade: the bot buys \S+ for 0\.0005 ETH and sells it straight back[\s\S]*Our fee: 0\.5%[\s\S]*You can lose money/);
  const [ethAt10, sentAt10] = [await eth(account.address), await pub.getTransactionCount({ address: account.address })];
  assert.match(await press('✅ Open the fund'), /Making the test trade[\s\S]*dip fund is open\nThe test trade worked: the coin could be bought and sold again\. It cost 0\.000\d+ ETH\.[\s\S]*test purchase[\s\S]*test sale[\s\S]*The fund has 0\.099\d+ ETH waiting/);
  const myFund = db.openDipFunds(ME)[0];
  assert.ok(myFund && (await coinsHeld()) === 0n && (await pub.getTransactionCount({ address: account.address })) - sentAt10 === 4, 'a real test trade: four transactions, and no coins left over');
  // (To within a millionth of an ETH: a receipt's cost and what really leaves the wallet differ by billionths on the local copy.)
  near(ethAt10 - (await eth(account.address)), myFund.testCostWei, parseEther('0.000001'), 'only what the test trade cost left the wallet');
  assert.match(await press('📉 Show the fund'), /Your \S+ dip fund[\s\S]*Style: ⚖️ Balanced[\s\S]*ETH waiting for a dip: 0\.099\d+ ETH[\s\S]*none yet[\s\S]*You gave it 0\.1 ETH\. The test trade at the start cost[\s\S]*No purchase yet[\s\S]*your own wallet/);
  assert.match(await type('/menu'), /📉 Dip fund: 0\.099\d+ of the ETH above waits for a dip/);
  assert.ok(chatLog.at(-1)!.buttons.some((b) => b.text === '📉 Dip funds'));
  // The dip from step 9 is still there: the user's fund buys it too, in the user's own wallet, and pays our fee into INKCOME's fund.
  const fundBefore = await eth(dipFund.address);
  assert.match(await step("the bot looks at the users' funds", checkDipFunds), /Your dip fund bought [\d,]+ \S+\nBought for 0\.0099\d* ETH[\s\S]*Our fee of 0\.5% is in that\. The price is [\d.]+% under its average/);
  assert.ok((await coinsHeld()) > 0n, 'the coins are in the user\'s wallet');
  assert.ok((await eth(dipFund.address)) - fundBefore > parseEther('0.00004'), "and our fee arrived in INKCOME's own fund");
  assert.match(await press('📉 Show the fund'), /traded less than an hour ago[\s\S]*In 1 purchase, which cost 0\.0099\d* ETH[\s\S]*Bought once for 0\.0099\d* ETH\.\nOur fee so far: 0\.00004\d* ETH/);
  assert.equal(await step('a minute later', checkDipFunds), '', 'one purchase an hour');
  // Adding ETH, taking some out, another style
  assert.match(await press('➕ Add ETH'), /How much ETH do you want to add[\s\S]*nothing is sent anywhere/);
  assert.match(await type('lots'), /Please reply with a number/);
  assert.match(await type('0.02'), /Added 0\.02 ETH\. Your \S+ fund now has 0\.10\d+ ETH waiting/);
  await press('📉 Show the fund');
  assert.match(await press('➖ Take ETH out'), /How much ETH do you want to take out[\s\S]*stays in your wallet and is free again/);
  assert.match(await type('0.05'), /Took 0\.05 ETH out\. It is free in your wallet again, and your \S+ fund has 0\.05\d+ ETH waiting/);
  await press('📉 Show the fund');
  assert.match(await press('⚙️ Style'), /Style of your \S+ fund[\s\S]*Careful[\s\S]*Balanced[\s\S]*Eager/);
  assert.match(await press('⚡ Eager'), /Your \S+ dip fund[\s\S]*Style: ⚡ Eager\. It buys when the price is 15% or more/);
  // Nobody else can open a fund while it is on for the admin only, and nobody gets at this one
  const before10 = chatLog.length;
  for (const text of ['/dip']) await bot.handleUpdate({ update_id: n++, message: { message_id: n, date: 1, chat: { ...chat, id: 2 }, from: { ...from, id: 2 }, text, entities: [{ type: 'bot_command', offset: 0, length: text.length }] } } as never);
  for (const data of ['m:dip', 'df:new', `df:show:${myFund.id}`, `df:closesell:${myFund.id}`]) await bot.handleUpdate({ update_id: n++, callback_query: { id: String(n), from: { ...from, id: 2 }, chat_instance: 'c', data, message: { message_id: n, date: 1, chat: { ...chat, id: 2 }, text: 'x' } } } as never);
  await finished();
  assert.ok(chatLog.length === before10 && db.openDipFunds(ME).length === 1, 'another user sees none of it and can do nothing to it');
  // Airdrop farming runs next to the fund and leaves its ETH alone
  await type('/menu');
  assert.match(await press('▶️ Start airdrop farming'), /Airdrop farming is on/);
  assert.match(await press('⚡ Run now'), /Farming round[\s\S]*Tydro: supply ETH/);
  assert.ok((await eth(account.address)) >= cfg.gasReserveWei + db.dipReservedWei(ME), "the round left the fund's ETH in the wallet");
  assert.equal(db.getDipFund(myFund.id)!.cashWei, db.openDipFunds(ME)[0].cashWei);
  // Withdrawing: "max" keeps what is the fund's; closing asks first; "everything" sells the fund's coins and closes it
  await type('/withdraw');
  assert.match(chatLog.at(-1)!.text, /You have a dip fund\. 0\.06\d+ ETH stays in the wallet for it unless you choose Everything, which sells the fund's coins and closes it first/);
  await press(/^ETH/);
  await type('max');
  assert.match(await type(dest), /keeping 0\.05\d+ ETH that belongs to your dip funds, and 0\.0005 ETH as gas for your dip funds/);
  assert.match(await press('Cancel'), /cancelled/);
  await type('/dip');
  assert.match(await press(/^📉 /), /Your \S+ dip fund/);
  assert.match(await press('🛑 Close the fund'), /Close your \S+ dip fund\?[\s\S]*It holds [\d,]+ \S+, which cost 0\.0099\d* ETH\. Selling them all now would bring about 0\.00\d+ ETH[\s\S]*Sell the coins[\s\S]*Keep the coins/);
  assert.match(await press('Cancel'), /Your \S+ dip fund/);
  const [destBefore, walletBefore] = [await eth(dest), await farm.portfolio(db.getUser(ME)!)];
  await type('/withdraw');
  await press(/^💯 Everything/);
  assert.match(await type(dest), /everything: all ETH and stablecoins[\s\S]*Your dip fund's coins are sold first, at the price of the moment/);
  assert.match(await press('✅ Confirm'), /Done[\s\S]*Dip fund: sell[\s\S]*Send ETH[\s\S]*Airdrop farming is paused/);
  assert.ok((await coinsHeld()) === 0n && db.openDipFunds(ME).length === 0 && db.getDipFund(myFund.id)!.closedHow === 'sold', 'the fund is closed and its coins are sold');
  near((await eth(dest)) - destBefore, walletBefore.eth + walletBefore.tydroWeth, parseEther('0.012'), 'the ETH of the wallet, of Tydro and of the sold coins arrived');
  assert.ok((await eth(account.address)) < parseEther('0.0001'), 'nothing left behind');
  assert.match(await type('/dip'), /Your funds\nYou have none yet/);
  ok("a fund of the user's own: found by its address, opened after a real test trade, buys the dip and pays our fee, ETH added and taken out, farming next to it, and \"withdraw everything\" sells and closes it");

  console.log(`\nEnd-to-end test passed (${chatLog.length} bot messages, all valid for Telegram)`);
  process.exit(0);
}
main().catch((err) => {
  console.error(err);
  console.error(`\nLast bot message: ${chatLog.at(-1)?.text}`);
  process.exit(1);
});
