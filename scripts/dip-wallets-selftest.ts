// Several wallets per person in the dip bot: the records, who may add one, and both bots' screens. Nothing reaches
// Telegram, Privy or Ink. What the wallets do with real trades is in dip-wallets-fork-test.ts.
// Run: npx tsx scripts/dip-wallets-selftest.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getAddress, parseEther, type Address } from 'viem';
import { createBot } from '../src/bot.js';
import { loadConfig } from '../src/config.js';
import { Db, type UserRow } from '../src/db.js';
import { createDipBot, routeMessages } from '../src/dip-bot.js';
import { COINS } from '../src/farm/dip.js';
import { FarmService, type DipEvent, type DipOffer } from '../src/farm/service.js';
import { DEFAULT_STRATEGY, type FarmState } from '../src/farm/types.js';
import { drive } from './lib/drive.js';

const eth = parseEther;
const ok = (msg: string) => console.log(`OK  ${msg}`);
const address = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const coin = COINS.inkcome;
const idle: FarmState = { lastSwapAt: null, lastTydroAt: null };
const insert = (db: Db, tgId: number, referredBy: number | null = null, face: 'main' | 'dip' = 'dip') =>
  db.insertUser({ tgId, walletId: `w${tgId}`, address: address(tgId), strategy: DEFAULT_STRATEGY, state: idle, active: false, referredBy }, face);
const fundIn = (db: Db, u: Pick<UserRow, 'tgId'>, wei = eth('0.1')) =>
  db.createDipFund({ tgId: u.tgId, coin: coin.key, address: coin.address, symbol: coin.symbol, name: 'INKCOME', decimals: 18, pool: coin.pool, preset: 'balanced', cashWei: wei, putInWei: wei, testCostWei: 0n, openedAt: Date.now() });
const base = { ...loadConfig(), DRY_RUN: false, ADMIN_TELEGRAM_ID: 999, DIP_ENABLED: 'on' as 'on' | 'off' | 'admin', DIP_WALLETS: 'on' as 'on' | 'off' | 'admin', DIP_MAX_WALLETS: 3, LP_ENABLED: 'on' as const };

async function main() {
  // ---------- The records ----------
  {
    const db = new Db(':memory:');
    insert(db, 9);
    insert(db, 7, 9);
    insert(db, 8);
    const two = db.addWallet(7, { walletNo: 2, walletId: 'x2', address: address(0x72) });
    const three = db.addWallet(7, { walletNo: 3, walletId: 'x3', address: address(0x73) });
    const others = db.addWallet(8, { walletNo: 2, walletId: 'y2', address: address(0x82) });
    assert.ok(two.tgId < 0 && three.tgId < 0 && new Set([two.tgId, three.tgId, others.tgId]).size === 3, 'numbers of their own that are nobody\'s Telegram ID');
    assert.deepEqual([two.personTg, two.walletNo, two.referredBy, two.active], [7, 2, 9, false]);
    assert.deepEqual([db.getUser(7)!.personTg, db.getUser(7)!.walletNo], [7, 1]);
    assert.deepEqual(db.walletsOf(7).map((w) => [w.walletNo, w.address]), [[1, address(7)], [2, address(0x72)], [3, address(0x73)]]);
    assert.deepEqual([db.personOf(two.tgId), db.personOf(7), db.personOf(12345)], [7, 7, 12345]);
    assert.deepEqual([db.walletOf(7, 2)!.tgId, db.walletOf(7, 4), db.walletOf(two.tgId, 1)], [two.tgId, null, null]);
    assert.throws(() => db.addWallet(7, { walletNo: 2, walletId: 'z', address: address(0x99) }), /UNIQUE/, 'one wallet per number');
    assert.throws(() => db.addWallet(7, { walletNo: 4, walletId: 'z', address: address(0x82) }), /in use already/, 'one record per address, whoever has it');
    assert.throws(() => db.addWallet(two.tgId, { walletNo: 2, walletId: 'z', address: address(0x99) }), /needs a person/);
    assert.throws(() => db.addWallet(555, { walletNo: 2, walletId: 'z', address: address(0x99) }), /needs a person/);

    assert.deepEqual([db.userCount(), db.allUsers().length], [3, 6], 'people are counted once; every wallet is watched for deposits');
    assert.deepEqual(db.referralStats(9).invited, 1, 'an invited friend with three wallets is one friend');
    assert.equal(db.getUserByRefCode(two.refCode), null, 'an extra wallet has no invite link');
    db.setActive(two.tgId, true);
    assert.deepEqual([db.getUser(two.tgId)!.active, db.activeUsers(), db.reportsDue(Date.now() + 1, 10)], [false, [], []], 'an extra wallet can never be set to farm');
    assert.deepEqual([db.isOn(two.tgId, 'dip'), db.isOn(two.tgId, 'main'), db.notAnnounced('x')], [true, false, []]);

    // Each wallet's ETH is set aside for its own funds only, and the same coin can have a fund in each.
    const [f1, f2] = [fundIn(db, { tgId: 7 }), fundIn(db, two, eth('0.2'))];
    assert.throws(() => fundIn(db, two), /UNIQUE/);
    assert.deepEqual([db.dipReservedWei(7), db.dipReservedWei(two.tgId), db.dipReservedWei(three.tgId)], [eth('0.1'), eth('0.2'), 0n]);
    assert.deepEqual([db.walletOfFund(7, f2)!.walletNo, db.walletOfFund(7, f1)!.walletNo, db.walletOfFund(8, f2), db.walletOfFund(7, 999)], [2, 1, null, null]);
    db.recordDipFeePaid(f2, 70n, 9, 30n);
    assert.equal(db.referralStats(9).earnedWei, 30n, "fees of an extra wallet's fund pay the same friend");
    assert.equal(db.pickedWallet(7)!.walletNo, 1);
    db.pickWallet(7, 3);
    assert.deepEqual([db.pickedWallet(7)!.tgId, db.pickedWallet(8)!.tgId, db.pickedWallet(555)], [three.tgId, 8, null]);
    ok('the records: every wallet apart, people counted once, no farming, no second record for an address, referrals as before');
  }

  // A database from the version that is live now, and going back to it.
  {
    const dir = mkdtempSync(join(tmpdir(), 'dip-wallets-'));
    try {
      const path = join(dir, 'live.db');
      const fresh = new Db(path);
      insert(fresh, 7);
      fresh.close();
      const live = new DatabaseSync(path);
      live.exec('DROP INDEX users_extra_wallets; ALTER TABLE users DROP COLUMN person_tg; ALTER TABLE users DROP COLUMN wallet_no; ALTER TABLE users DROP COLUMN dip_wallet_no');
      live.close();
      const up = new Db(path);
      assert.deepEqual([up.getUser(7)!.personTg, up.getUser(7)!.walletNo, up.pickedWallet(7)!.tgId], [7, 1, 7], 'everyone who is there has a first wallet');
      const two = up.addWallet(7, { walletNo: 2, walletId: 'x', address: address(0x72) });
      fundIn(up, two);
      up.close();
      // The live version writes new users with the columns it knows, and has to be able to go on doing that.
      const back = new DatabaseSync(path);
      back.prepare("INSERT INTO users (tg_id, wallet_id, address, strategy, state, active, created_at, ref_code, referred_by, fee_owed_wei, last_report_at, on_main, on_dip) VALUES (70, 'w', ?, '{}', '{}', 0, 1, 'abcdefgh', NULL, '0', 1, 1, 0)").run(address(70));
      back.close();
      const again = new Db(path);
      assert.deepEqual([again.walletsOf(7).length, again.getUser(70)!.walletNo, again.openDipFunds(two.tgId).length], [2, 1, 1]);
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    ok('a database from the live version gains the columns, and survives going back to that version and forward again');
  }

  // ---------- Who may do what ----------
  {
    const db = new Db(':memory:');
    for (const id of [7, 999]) insert(db, id);
    const make = (over: Partial<typeof base>) => new FarmService({ ...base, ...over } as typeof base, db);
    assert.deepEqual([make({}).nextWalletNo(7), make({ DIP_WALLETS: 'admin' }).nextWalletNo(7), make({ DIP_WALLETS: 'admin' }).nextWalletNo(999), make({ DIP_WALLETS: 'off' }).nextWalletNo(999)], [2, null, 2, null]);
    assert.deepEqual([make({ DIP_ENABLED: 'off' }).nextWalletNo(7), make({ DIP_ENABLED: 'admin' }).nextWalletNo(7), make({ DIP_MAX_WALLETS: 1 }).nextWalletNo(7), make({}).nextWalletNo(555)], [null, null, null, null]);
    const two = db.addWallet(999, { walletNo: 2, walletId: 'x', address: address(0x92) });
    const farm = make({ DIP_ENABLED: 'admin' });
    assert.deepEqual([farm.dipAllowed(two.tgId), farm.dipAllowed(7)], [true, false], "the admin's second wallet is the admin's");
    assert.deepEqual([farm.lpAllowed(999), farm.lpAllowed(two.tgId)], [true, false], 'no yield farming in an extra wallet');
    await assert.rejects(farm.runUser(two, true), /never farm/);
    const f = fundIn(db, two);
    assert.throws(() => farm.setDipOptions(db.getUser(999)!, f, { buying: false }), /closed/, "a fund can't be worked on through another wallet, not even one of the same person");
    await assert.rejects(farm.dipTakeEth(db.getUser(999)!, f, 'all'), /closed/);
    assert.deepEqual([farm.reservedWei(two.tgId), farm.reservedWei(999)], [base.gasReserveWei + eth('0.1'), base.gasReserveWei]);
    ok('who may add a wallet, up to how many; extra wallets never farm; a fund answers only to the wallet it is in');
  }

  // ---------- The two bots ----------
  const [ME, OTHER] = [501, 502];
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  let failPrivy = false;
  let made = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes('privy')) throw new Error(`unexpected request to ${new URL(url).host}`);
    if (failPrivy) return new Response('{"error":"down"}', { status: 400, headers: { 'content-type': 'application/json' } });
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'POST') return new Response('{"data":[],"next_cursor":null}', { headers: { 'content-type': 'application/json' } });
    asked.push(JSON.parse(String(init?.body ?? (await (input as Request).text()))).external_id);
    made++;
    return new Response(JSON.stringify({ id: `new-${made}`, address: address(0xa000 + made), chain_type: 'ethereum' }), { headers: { 'content-type': 'application/json' } });
  };
  const cfg = { ...base };
  const db = new Db(':memory:');
  insert(db, ME);
  insert(db, OTHER);
  const farm = new FarmService(cfg, db);
  const offer: DipOffer = { coin, name: 'INKCOME', kind: 'hookit', price: 1.6e-8, impactMinPercent: 0.1, impactMaxPercent: 1.3, oldEnough: true, historyDays: 3, heldCoins: 0n, freeWei: eth('0.4'), minWei: eth('0.01'), maxWei: eth('0.4'), testWei: eth('0.0005'), feePercent: 0.5 };
  const sends: { wallet: number; to: Address; what: unknown }[] = [];
  const added: { wallet: number; fund: number }[] = [];
  Object.assign(farm, {
    portfolio: async () => ({ eth: eth('0.5'), weth: 0n, usdc: 0n, usdcE: 0n, usdt0: 0n, tydroWeth: 0n, tydroUsdc: 0n }),
    prices: async () => ({ eth: 1500, stable: 1 }),
    ethIn: async (ws: UserRow[]) => ws.map((w) => eth(`0.${w.walletNo}`)),
    lpStatus: async () => null,
    rememberBalances: async () => {},
    maxSendableEth: async () => eth('0.49'),
    dipOffer: async () => offer,
    dipAddRoom: async () => eth('0.3'),
    dipAddEth: async (u: UserRow, id: number) => (added.push({ wallet: u.walletNo, fund: id }), db.getDipFund(id)!),
    send: async (u: UserRow, to: Address, what: unknown) => (sends.push({ wallet: u.walletNo, to, what }), []),
    dipFundStatus: async (f: { id: number }) => {
      const fund = db.getDipFund(f.id)!;
      return { coin, rules: farm.dipFundRules(fund.preset, fund.options), wallet: db.getUser(fund.tgId)!.address, ethWei: eth('0.5'), cashWei: fund.cashWei, spendableWei: fund.cashWei, gasReserveWei: 0n, coinsHeld: 0n, market: { price: 1, steady: 1, average: 1, readyAt: null }, decision: { kind: 'wait', why: 'no-dip' }, lots: [], totals: db.dipTotals('x', 'x'), loadingHistory: false, retryAt: 0, fund };
    },
    openDipFund: async (u: UserRow) => ({ fund: db.getDipFund(fundIn(db, u))!, results: [], testCostWei: 0n }),
  });
  const mainBot = createBot(cfg, db, farm, { restart: async () => {} });
  const dipBot = createDipBot(cfg, db, farm, '3003:dip');
  const [m, d] = [await drive(mainBot.bot, 'main_test_bot'), await drive(dipBot.bot, 'dip_test_bot')];
  const OUT = address(0xdead);

  // One wallet: nothing changes but one button.
  let s = await d.type(ME, '/menu');
  assert.ok(s.text.includes('Your wallet on Ink') && !s.text.includes('Wallet 1') && s.buttons.some((b) => b.text === '👛 Wallets'));
  assert.ok(!(await d.press(ME, 'Withdraw')).text.includes('Wallet 1'), 'people with one wallet read nothing about numbers');
  assert.equal(await m.type(ME, '/wallets'), undefined, 'and the main bot says nothing about it');

  // Adding one: said what it means first, made once.
  s = await d.type(ME, '/wallets');
  assert.match(s.text, /Your wallets[\s\S]*✅ Wallet 1: 0\.1 ETH \(\$150\.00\), 0 dip funds/);
  s = await d.press(ME, 'New wallet');
  assert.match(s.text, /Create Wallet 2\?[\s\S]*airdrop farming never uses it[\s\S]*filter out people who farm with several wallets[\s\S]*One wallet is the safer choice/);
  assert.equal(db.walletsOf(ME).length, 1, 'nothing is made before it is confirmed');
  failPrivy = true;
  assert.match((await d.tap(ME, 'w:make:2')).text, /Couldn't create the wallet/);
  failPrivy = false;
  await Promise.all([d.tap(ME, 'w:make:2'), d.tap(ME, 'w:make:2')]);
  await d.tap(ME, 'w:make:2'); // an old button
  assert.deepEqual([db.walletsOf(ME).map((w) => w.walletNo), asked], [[1, 2], [`tg-${ME}-2`]], 'pressing again makes no second one');
  assert.equal(await d.tap(ME, 'w:make:7'), undefined, 'a made-up number makes nothing');
  await d.tap(ME, 'w:make:3');
  assert.deepEqual([db.walletsOf(ME).length, db.pickedWallet(ME)!.walletNo], [3, 3], 'the new wallet is the one they are in');
  assert.match((await d.tap(ME, 'w:new')).text, /can't add another wallet right now\. One person can have at most 3/);
  assert.equal(await d.tap(ME, 'w:make:4'), undefined);
  const [one, two, three] = db.walletsOf(ME);
  ok('adding a wallet: the airdrop warning first, one per press, a failure explained, never more than the limit');

  // Switching: the menu, withdrawing and the funds follow. Someone else's wallets can't be reached.
  s = await d.tap(ME, 'w:use:2');
  assert.ok(s.text.includes('Wallet 2 on Ink') && s.text.includes(two.address));
  assert.equal(await d.tap(ME, 'w:use:9'), undefined);
  assert.equal(await d.tap(OTHER, 'w:use:2'), undefined);
  assert.equal(db.pickedWallet(OTHER)!.tgId, OTHER);
  assert.match((await d.type(ME, '/start')).text, /Wallet 2 on Ink/, 'also after /start');
  await d.press(ME, 'Open a fund');
  await d.type(ME, coin.address);
  s = await d.type(ME, '0.2');
  s = await d.press(ME, 'Balanced');
  assert.match(s.text, /^👛 Wallet 2\n📉 Open this fund\?/);
  s = await d.press(ME, 'Open the fund');
  assert.match(s.text, /^👛 Wallet 2\n✅ Your \$INKCOME dip fund is open/);
  const f2 = db.openDipFunds(two.tgId)[0].id;
  assert.equal(db.openDipFunds(ME).length, 0);
  // Buttons of older messages keep meaning the wallet they were made for.
  await d.tap(ME, 'w:use:1');
  s = await d.tap(ME, `df:show:${f2}`);
  assert.match(s.text, /^👛 Wallet 2\n📉 Your \$INKCOME dip fund/);
  assert.ok(s.text.includes('your own wallet') && s.buttons.some((b) => b.callback_data === 'm:dip:2'));
  await d.press(ME, 'Add ETH');
  await d.type(ME, '0.05');
  assert.deepEqual(added, [{ wallet: 2, fund: f2 }], "a fund's ETH comes from the wallet the fund is in, although the user is in another");
  await d.tap(ME, `do:${f2}`);
  await d.press(ME, 'Dip:');
  await d.press(ME, '35%');
  assert.equal(db.getDipFund(f2)!.options.dipPercent, 35);
  for (const data of [`df:show:${f2}`, `do:${f2}`, `df:close:${f2}`, `df:closekeep:${f2}`, `do:${f2}:buying:off`]) assert.ok(!/Wallet 2|The rule of|Your \$INKCOME/.test((await d.tap(OTHER, data)).text), `${data} is nobody else's`);
  assert.deepEqual([db.getDipFund(f2)!.closedAt, db.getDipFund(f2)!.options.buying], [null, undefined]);
  // An opening that was started in one wallet ends when the user switches.
  await d.tap(ME, 'df:new:2');
  await d.type(ME, coin.address);
  await d.type(ME, '0.2');
  await d.press(ME, 'Balanced');
  await d.tap(ME, 'w:use:3');
  assert.match((await d.tap(ME, 'df:go')).text, /This expired/);
  assert.equal(db.openDipFunds(three.tgId).length, 0);
  ok('switching: the menu and a new fund follow the wallet the user is in; a fund\'s buttons always mean the wallet the fund is in');

  // Withdrawing: the wallet is fixed when it starts, and said each time.
  await d.tap(ME, 'w:use:1');
  s = await d.tap(ME, 'm:withdraw:2');
  assert.match(s.text, /^👛 Wallet 2\n📤 Withdraw/);
  assert.ok(!s.buttons.some((b) => b.text.includes('Tydro')));
  assert.match((await d.press(ME, 'ETH (')).text, /^👛 Wallet 2\nHow much ETH/);
  await d.type(ME, '0.05');
  s = await d.type(ME, OUT);
  assert.match(s.text, /^👛 Wallet 2\nSend 0\.05 ETH/);
  assert.match((await d.press(ME, 'Confirm')).text, /Done/);
  assert.deepEqual(sends.at(-1), { wallet: 2, to: OUT, what: { asset: 'eth', amount: eth('0.05') } }, 'the ETH leaves wallet 2, although the user is in wallet 1');
  // A button without a number is from before there were several wallets: it can only mean the first.
  await d.tap(ME, 'w:use:3');
  await d.tap(ME, 'wd:all');
  s = await d.type(ME, two.address);
  assert.match(s.text, /^👛 Wallet 1\nSend everything[\s\S]*\(your own Wallet 2\)/);
  await d.press(ME, 'Confirm');
  assert.deepEqual(sends.at(-1), { wallet: 1, to: two.address, what: 'everything' });
  // Half a withdrawal, then another wallet: nothing is sent.
  await d.tap(ME, 'wd:eth:3');
  await d.type(ME, 'max');
  await d.type(ME, OUT);
  await d.tap(ME, 'w:use:1');
  const count = sends.length;
  assert.match((await d.tap(ME, 'wd:go')).text, /expired/);
  assert.equal(sends.length, count);
  await d.tap(OTHER, 'wd:all:2');
  assert.equal(await d.type(OTHER, OUT), undefined, "nobody starts a withdrawal from someone else's wallet");
  s = await d.tap(ME, 'm:export:3');
  assert.match(s.text, /^👛 Wallet 3\n🔑/);
  assert.equal(s.buttons[0].callback_data, 'ex:go:3');
  assert.match((await d.type(ME, '/referrals')).text, new RegExp(`straight to your Wallet 1[\\s\\S]*start=r_${one.refCode}`), 'one invite link per person, whatever wallet they are in');
  ok('withdrawing and the private key: the wallet of the button, named in every step; switching ends a half-made withdrawal');

  // ---------- Messages, and the main bot as a way to the money ----------
  const tell = (withDip = true) => routeMessages(db, { deposit: mainBot.alerts.deposit, dipEvent: mainBot.dipEvent }, withDip ? dipBot : null);
  const told = async (fn: () => Promise<void>) => {
    m.said.length = d.said.length = 0;
    await fn();
    return [m.said.map((x) => [x.to, x.text.split('\n')[0]]), d.said.map((x) => [x.to, x.text.split('\n')[0]])];
  };
  const deposit = { user: two, eth: eth('0.05'), usdc: 0n, ethBalance: eth('0.05') };
  const event: DipEvent = { kind: 'crash-stop', coin, spentWei: eth('0.05'), percent: 50, fund: db.getDipFund(f2)! };
  assert.deepEqual(await told(() => tell().deposit(deposit)), [[], [[ME, '👛 Wallet 2']]], 'sent to the person, with the name of the wallet');
  assert.deepEqual(await told(() => tell().dipEvent(event)), [[], [[ME, '👛 Wallet 2']]]);
  s = await m.type(ME, '/menu'); // from here on they use both bots
  assert.ok(s.text.includes(one.address) && !s.text.includes(two.address), 'the main bot works on the first wallet');
  assert.deepEqual(await told(() => tell().deposit(deposit)), [[], [[ME, '👛 Wallet 2']]], 'an extra wallet is still the dip bot\'s business');
  d.refuse(403);
  assert.deepEqual(await told(() => tell().deposit(deposit)), [[[ME, '👛 Wallet 2']], []], 'a blocked dip bot: the main one tells them');
  assert.deepEqual(await told(() => tell().dipEvent(event)), [[[ME, '👛 Wallet 2']], []]);
  d.refuse(null);
  assert.deepEqual(await told(() => tell(false).deposit(deposit)), [[[ME, '👛 Wallet 2']], []], 'and without a dip bot');
  assert.ok(!m.said[0].text.includes('farming') && m.said[0].buttons.every((b) => b.callback_data === 'w:list'), 'without a word about farming');
  s = await m.tap(ME, 'w:list');
  assert.deepEqual(s.buttons.map((b) => b.callback_data), ['m:dip:2', 'm:withdraw:2', 'm:export:2', 'm:dip:3', 'm:withdraw:3', 'm:export:3']);
  assert.match((await m.press(ME, 'Wallet 2')).text, /^👛 Wallet 2\n📉 Dip funds/);
  await m.tap(ME, 'm:withdraw:2');
  await m.press(ME, 'Everything');
  await m.type(ME, OUT);
  s = await m.press(ME, 'Confirm');
  assert.deepEqual([sends.at(-1), /farming/i.test(s.text)], [{ wallet: 2, to: OUT, what: 'everything' }, false]);
  for (const data of ['w:use:2', 'w:new', 'w:make:4']) assert.equal(await m.tap(ME, data), undefined, `${data}: only in the dip bot`);
  // Switched off: nobody adds a wallet, and everyone still gets at theirs.
  cfg.DIP_WALLETS = 'off';
  s = await d.type(ME, '/wallets');
  assert.ok(s.buttons.length === 3 && !s.buttons.some((b) => b.text.includes('New wallet')));
  assert.equal(await d.type(OTHER, '/wallets'), undefined);
  assert.ok(!(await d.type(OTHER, '/menu')).buttons.some((b) => b.text.includes('Wallets')));
  ok('messages name the wallet and reach the person; every wallet\'s money can be reached from the main bot and with the setting off');

  globalThis.fetch = realFetch;
  console.log('\nSeveral wallets self-test passed');
  process.exit(0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
