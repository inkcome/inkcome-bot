// Runs every automated check in order and prints a summary. Sends nothing on-chain and spends nothing.
// Needs Foundry's anvil for the fork test (https://getfoundry.sh). Run: npm run test:all
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { makePublicClient } from '../src/chain/client.js';
import { hasForge } from './lib/hook.js';

/**
 * Tests that need a local copy of Ink, each with its own. The "Yield farming" ones create many wallets, so they always
 * copy from Ink's public RPC, never the private one the live bot uses. It can't keep up with both at once, so those
 * two run one after the other, next to the farming one and the short end-to-end one.
 */
const PUBLIC_RPC = 'https://rpc-gel.inkonchain.com';
/** The copy starts at a block that changes about every 6 hours, so anvil can reuse what it already downloaded. */
const BLOCKS_PER_COPY = 20_000;
const FORK_TESTS = [
  { label: 'Farming strategy on an Ink fork', args: ['scripts/fork-test.ts'], port: '8545', source: process.env.INK_RPC_URL || PUBLIC_RPC, pinned: false },
  { label: 'Yield farming on an Ink fork: open, move, close', args: ['scripts/lp-fork-test.ts', 'flows'], port: '8546', source: PUBLIC_RPC, pinned: true },
  { label: 'Yield farming on an Ink fork: interruptions', args: ['scripts/lp-fork-test.ts', 'stops'], port: '8547', source: PUBLIC_RPC, pinned: true },
  { label: "A user's journey through the bot, end to end", args: ['scripts/e2e-test.ts'], port: '8548', source: PUBLIC_RPC, pinned: false },
  { label: "INKCOME's hook on an Ink fork: swaps, fees to the dip fund, screen", args: ['scripts/hook-fork-test.ts'], port: '8549', source: PUBLIC_RPC, pinned: false, needsForge: true },
  { label: 'Dip fund on an Ink fork: buys a dip, sells a rise', args: ['scripts/dip-fork-test.ts'], port: '8550', source: PUBLIC_RPC, pinned: true },
  { label: 'Dip fund on an Ink fork: a day and a half of a market that crashes and pumps', args: ['scripts/dip-soak-test.ts'], port: '8551', source: PUBLIC_RPC, pinned: true },
  // The first of these two runs next to the short tests, the second after the long ones, so both rows of tests take about as long.
  { label: "Users' dip funds on an Ink fork: open, buy a dip, sell a rise, close, withdraw", args: ['scripts/dip-funds-fork-test.ts'], port: '8552', source: PUBLIC_RPC, pinned: false },
  { label: "Users' dip funds on an Ink fork: three funds and INKCOME's own for a day and a half, with airdrop farming", args: ['scripts/dip-funds-soak-test.ts'], port: '8553', source: PUBLIC_RPC, pinned: true },
  { label: 'Price protection on an Ink fork: on, follow, thin cushion, off, interruptions, trouble with Nado', args: ['scripts/hedge-fork-test.ts'], port: '8554', source: PUBLIC_RPC, pinned: false },
  { label: 'Price protection on an Ink fork: three protected users through 16 hours of a moving market', args: ['scripts/hedge-soak-test.ts', 'short'], port: '8555', source: PUBLIC_RPC, pinned: true },
  // Short ones with few wallets: they run in a row of their own next to the other two.
  { label: "Users' dip funds on an Ink fork: their own numbers, the crash stop, a longer average", args: ['scripts/dip-options-fork-test.ts', 'buying'], port: '8556', source: PUBLIC_RPC, pinned: false, row: 'options' },
  { label: "Users' dip funds on an Ink fork: the stop-loss", args: ['scripts/dip-options-fork-test.ts', 'stop'], port: '8557', source: PUBLIC_RPC, pinned: false, row: 'options' },
  { label: "Users' dip funds on an Ink fork: profits back to the wallet", args: ['scripts/dip-options-fork-test.ts', 'profits'], port: '8558', source: PUBLIC_RPC, pinned: false, row: 'options' },
  { label: "Several wallets per person on an Ink fork: the same coin in two wallets, farming, withdrawing one", args: ['scripts/dip-wallets-fork-test.ts'], port: '8559', source: PUBLIC_RPC, pinned: false, row: 'options' },
];
const rowOf = (t: (typeof FORK_TESTS)[number]) => ('row' in t && t.row) || (t.pinned ? 'pinned' : 'latest');

/** Runs one fork test on its own anvil. Its output is shown at the end, so the tests don't talk over each other. */
async function forkTest(t: (typeof FORK_TESTS)[number]): Promise<boolean | 'skipped'> {
  // INKCOME's hook is put on the fork with Foundry's forge. Without it there is nothing to test against.
  if ('needsForge' in t && !hasForge()) {
    console.log(`\n=== ${t.label} ===\nSkipped: forge is not installed (https://getfoundry.sh).`);
    return 'skipped';
  }
  const head = t.pinned ? await makePublicClient(t.source).getBlockNumber().catch(() => null) : null;
  const block = head === null ? [] : ['--fork-block-number', String(Number(head) - (Number(head) % BLOCKS_PER_COPY))];
  const anvil = spawn('anvil', ['--fork-url', t.source, '--chain-id', '57073', '--port', t.port, ...block, '--retries', '10', '--fork-retry-backoff', '800', '--silent'], { stdio: 'ignore' });
  try {
    const url = `http://127.0.0.1:${t.port}`;
    if (!(await forkReady(url))) {
      console.log(`\n=== ${t.label} ===\nThe local copy of Ink did not start.`);
      return false;
    }
    const child = spawn('npx', ['tsx', ...t.args], { env: { ...process.env, FORK_RPC_URL: url } });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const status = await new Promise<number | null>((done) => child.on('close', done));
    console.log(`\n=== ${t.label} ===\n${output}`);
    return status === 0;
  } finally {
    // SIGINT lets anvil save its download; the next copy starts once that is done.
    anvil.kill('SIGINT');
    await Promise.race([new Promise((done) => anvil.once('exit', done)), sleep(10_000)]);
    anvil.kill('SIGKILL');
  }
}

function run(label: string, args: string[], env: NodeJS.ProcessEnv = {}): boolean {
  console.log(`\n=== ${label} ===`);
  const r = spawnSync('npx', ['tsx', ...args], { stdio: 'inherit', env: { ...process.env, ...env } });
  return r.status === 0;
}

async function forkReady(url: string): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' });
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await sleep(1000);
  }
  return false;
}

/**
 * The hook contract's own tests (hook/test/Hook.t.sol). forge runs them against the real contracts on a copy of Ink it
 * makes itself, a few blocks back so that every test sees the same chain. Without forge they are skipped, like the
 * hook's fork test.
 */
async function hookContractTests(): Promise<boolean | 'skipped'> {
  console.log("\n=== INKCOME's hook: the contract's own tests ===");
  if (!hasForge()) {
    console.log('Skipped: forge is not installed (https://getfoundry.sh).');
    return 'skipped';
  }
  const dir = resolve(import.meta.dirname, '../hook');
  if (!existsSync(resolve(dir, 'lib/v4-core/src')) && spawnSync('sh', ['setup.sh'], { cwd: dir, stdio: 'inherit', timeout: 180_000 }).status !== 0) return false;
  const head = await makePublicClient(PUBLIC_RPC).getBlockNumber().catch(() => null);
  if (head === null) {
    console.log("Ink's public RPC did not answer.");
    return false;
  }
  const r = spawnSync('forge', ['test', '--isolate'], { cwd: dir, stdio: 'inherit', timeout: 600_000, env: { ...process.env, INK_RPC: PUBLIC_RPC, INK_BLOCK: String(head - 20n) } });
  return r.status === 0;
}

async function main() {
  const results: [string, boolean | 'skipped'][] = [];
  results.push(['Type check', spawnSync('npx', ['tsc', '-p', '.'], { stdio: 'inherit' }).status === 0]);
  results.push(['Contracts on live Ink', run('Contracts on live Ink', ['scripts/verify-contracts.ts'])]);
  results.push(['Database and referrals', run('Database and referrals', ['scripts/db-selftest.ts'])]);
  results.push(['Privy wallets (create, sign, export)', run('Privy wallets', ['scripts/privy-smoke.ts'])]);
  results.push(['Test-mode scheduling', run('Test-mode scheduling', ['scripts/schedule-selftest.ts'])]);
  results.push(['USD prices and wallet card', run('USD prices and wallet card', ['scripts/usd-selftest.ts'])]);

  results.push(['Points, alerts, reports and presets', run('Points, alerts, reports and presets', ['scripts/alerts-selftest.ts'])]);

  results.push(['Yield farming: math, records and screens', run('Yield farming: math, records and screens', ['scripts/lp-selftest.ts'])]);

  results.push(['Price protection: rule, signing, requests to Nado, records and messages', run('Price protection: rule, signing, requests to Nado, records and messages', ['scripts/hedge-selftest.ts'])]);

  results.push(['Dip fund: rule, price memory, records and screen', run('Dip fund: rule, price memory, records and screen', ['scripts/dip-selftest.ts'])]);

  results.push(["Users' dip funds: styles, pools, settings, records and screens", run("Users' dip funds: styles, pools, settings, records and screens", ['scripts/dip-funds-selftest.ts'])]);

  results.push(['Dip bot: menus, options, messages, next to the main bot', run('Dip bot: menus, options, messages, next to the main bot', ['scripts/dip-bot-selftest.ts'])]);

  results.push(['Several wallets per person: records, menus, withdrawing, messages', run('Several wallets per person: records, menus, withdrawing, messages', ['scripts/dip-wallets-selftest.ts'])]);

  results.push(["INKCOME's hook: the contract's own tests", await hookContractTests()]);

  const hasAnvil = spawnSync('anvil', ['--version'], { stdio: 'ignore' }).status === 0;
  if (!hasAnvil) {
    console.log('\n=== Ink fork test ===\nSkipped: anvil is not installed (https://getfoundry.sh).');
    for (const t of FORK_TESTS) results.push([t.label, 'skipped']);
  } else {
    console.log(`\n=== Ink fork tests ===\nRunning ${FORK_TESTS.length} tests on local forks of Ink mainnet; results follow…`);
    const passed = new Map<string, boolean | 'skipped'>();
    await Promise.all(['pinned', 'latest', 'options'].map(async (row) => {
      for (const t of FORK_TESTS.filter((x) => rowOf(x) === row)) passed.set(t.label, await forkTest(t));
    }));
    for (const t of FORK_TESTS) results.push([t.label, passed.get(t.label)!]);
  }

  console.log('\n=== Summary ===');
  for (const [name, ok] of results) console.log(`${ok === 'skipped' ? 'SKIP' : ok ? 'PASS' : 'FAIL'}  ${name}`);
  const failed = results.some(([, ok]) => ok === false);
  console.log(failed ? '\nSomething failed. Scroll up for details.' : '\nAll automated checks passed.');
  process.exit(failed ? 1 : 0);
}
main();
