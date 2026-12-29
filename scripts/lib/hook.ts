// Puts INKCOME's hook on a local anvil fork of Ink, with the same script the owner will use on the real network
// (hook/script/Deploy.s.sol). So every test that uses this also tests the deployment itself.
// It can't deploy anywhere real: it refuses any chain that isn't anvil, and it has no key (anvil signs for its own account).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PublicClient } from 'viem';
import { INKCOME_HOOK } from '../../src/chain/addresses.js';

const HOOK_DIR = resolve(import.meta.dirname, '../../hook');
/** The first of the accounts every anvil starts with. It only exists there with ETH and without a password. */
const ANVIL_ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

export const hasForge = () => spawnSync('forge', ['--version'], { stdio: 'ignore' }).status === 0;

export async function deployHook(pub: PublicClient, rpcUrl: string): Promise<void> {
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(rpcUrl)) throw new Error(`${rpcUrl} is not a local fork`);
  // Only anvil knows this method: proof that this is a local copy and not the real Ink.
  await pub.request({ method: 'anvil_nodeInfo' as never });

  if (!existsSync(resolve(HOOK_DIR, 'lib/v4-core/src'))) {
    const setup = spawnSync('sh', ['setup.sh'], { cwd: HOOK_DIR, encoding: 'utf8', timeout: 180_000 });
    if (setup.status !== 0) throw new Error(`hook/setup.sh could not download the contract libraries:\n${setup.stdout}${setup.stderr}`);
  }
  // Its record of what it sent goes to a folder of its own, so it never overwrites the record of the real deployment.
  const run = spawnSync('forge', ['script', 'script/Deploy.s.sol:Deploy', '--rpc-url', rpcUrl, '--broadcast', '--unlocked', '--sender', ANVIL_ACCOUNT], {
    cwd: HOOK_DIR, encoding: 'utf8', timeout: 300_000, env: { ...process.env, FOUNDRY_BROADCAST: 'broadcast/local-fork' },
  });
  if (run.status !== 0) throw new Error(`The deployment script failed:\n${run.stdout}${run.stderr}`);

  const deployed = await pub.getCode({ address: INKCOME_HOOK.HOOK });
  if (!deployed || deployed === '0x') {
    const found = /Hook: (0x[0-9a-fA-F]{40})/.exec(run.stdout)?.[1];
    throw new Error(`The script put the hook at ${found}, but src/chain/addresses.ts says ${INKCOME_HOOK.HOOK}. The contract's code changed: update INKCOME_HOOK there.`);
  }
}
