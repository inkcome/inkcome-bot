// Checks the test bot's safety guard and its sample rewards. Needs no keys and no network.
// Run: npx tsx scripts/test-bot-selftest.ts
import assert from 'node:assert/strict';
import { concat, encodeAbiParameters, keccak256, type Hex } from 'viem';
import { parseRewards } from '../src/chain/merkl.js';
import { ADDR } from '../src/chain/addresses.js';
import { installSampleRewards, merkleTree, type Leaf } from './lib/sample-rewards.js';
import { isTestDipBotName, PUBLIC_INK_RPC, testEnvProblems } from './lib/test-env.js';

const production = {
  TELEGRAM_BOT_TOKEN: '1001:prod-token', PRIVY_APP_ID: 'prod-app', PRIVY_APP_SECRET: 'prod-secret',
  PRIVY_BOT_SIGNER_PRIVATE_KEY: 'prod-signer', PRIVY_BOT_KEY_QUORUM_ID: 'prod-quorum', INK_RPC_URL: 'https://rpc.example/v2/prod-rpc-key',
};
const good = {
  TELEGRAM_BOT_TOKEN: '2002:test-token', PRIVY_APP_ID: 'test-app', PRIVY_APP_SECRET: 'test-secret',
  PRIVY_BOT_SIGNER_PRIVATE_KEY: 'test-signer', PRIVY_BOT_KEY_QUORUM_ID: 'test-quorum', FORK_RPC_URL: '',
};

function testGuard() {
  assert.deepEqual(testEnvProblems(good, production), []);
  assert.deepEqual(testEnvProblems({ ...good, PRIVY_BOT_SIGNER_PRIVATE_KEY: '', PRIVY_BOT_KEY_QUORUM_ID: '' }, production), [], 'first start, before the key exists');
  assert.deepEqual(testEnvProblems({ ...good, FORK_RPC_URL: PUBLIC_INK_RPC }, { ...production, INK_RPC_URL: PUBLIC_INK_RPC }), [], 'the public RPC is not a key');

  const refused = (test: Record<string, string>, prod: Record<string, string> = production) => {
    const problems = testEnvProblems(test, prod);
    assert.ok(problems.length, `must refuse ${JSON.stringify(test)}`);
    assert.ok(!/prod-|test-(token|app|secret|signer|quorum)/.test(problems.join()), 'messages never show a value');
  };
  for (const key of ['TELEGRAM_BOT_TOKEN', 'PRIVY_APP_ID', 'PRIVY_APP_SECRET', 'PRIVY_BOT_SIGNER_PRIVATE_KEY', 'PRIVY_BOT_KEY_QUORUM_ID'] as const) {
    refused({ ...good, [key]: production[key] });
    refused({ ...good, [key]: ` ${production[key]} ` });
    refused(good, { ...production, [key]: '' }); // nothing to compare with
  }
  refused({ ...good, FORK_RPC_URL: `${production.INK_RPC_URL}/` });
  refused({ ...good, PRIVY_APP_ID: production.PRIVY_APP_SECRET }); // pasted into the wrong line
  refused({ ...good, TELEGRAM_BOT_TOKEN: '1001:new-token-of-the-same-bot' });
  for (const key of ['TELEGRAM_BOT_TOKEN', 'PRIVY_APP_ID', 'PRIVY_APP_SECRET', 'PRIVY_BOT_KEY_QUORUM_ID']) refused({ ...good, [key]: '' });
  refused(good, {});
  // The dip bot's token: its own bot, never a production one, whichever line it was pasted into.
  assert.deepEqual(testEnvProblems({ ...good, TELEGRAM_DIP_BOT_TOKEN: '3003:test-token-dip' }, { ...production, TELEGRAM_DIP_BOT_TOKEN: '4004:prod-dip' }), []);
  assert.deepEqual(testEnvProblems({ ...good, TELEGRAM_DIP_BOT_TOKEN: '' }, production), [], 'without a dip bot');
  refused({ ...good, TELEGRAM_DIP_BOT_TOKEN: '4004:prod-dip' }, { ...production, TELEGRAM_DIP_BOT_TOKEN: '4004:prod-dip' });
  refused({ ...good, TELEGRAM_DIP_BOT_TOKEN: '4004:new' }, { ...production, TELEGRAM_DIP_BOT_TOKEN: '4004:prod-dip' });
  refused({ ...good, TELEGRAM_BOT_TOKEN: '4004:new' }, { ...production, TELEGRAM_DIP_BOT_TOKEN: '4004:prod-dip' });
  refused({ ...good, TELEGRAM_DIP_BOT_TOKEN: '1001:new' });
  refused({ ...good, TELEGRAM_DIP_BOT_TOKEN: '2002:other' });
  assert.ok(isTestDipBotName('my_dip_TEST_bot') && !isTestDipBotName('inkdip_bot'));
  console.log('OK  the test bot refuses every production key, missing keys, and a .env it cannot compare with');
}

/** The check Merkl's contract does. */
function verify(leaf: Leaf, proof: Hex[], root: Hex): boolean {
  const start = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], [leaf.user, leaf.token, leaf.amount]));
  return proof.reduce((h, p) => keccak256(BigInt(h) < BigInt(p) ? concat([h, p]) : concat([p, h])), start) === root;
}

async function testSampleRewards() {
  const wallet = (n: number) => `0x${String(n).padStart(40, '0')}` as const;
  for (let users = 1; users <= 5; users++) {
    const leaves = Array.from({ length: users }, (_, i) => [
      { user: wallet(i + 1), token: ADDR.USDC, amount: BigInt(i + 5) },
      { user: wallet(i + 1), token: ADDR.TYDRO_POINTS, amount: BigInt(i + 9) },
    ]).flat();
    const { root, proofs } = merkleTree(leaves);
    leaves.forEach((l, i) => assert.ok(verify(l, proofs[i], root), `leaf ${i} of ${leaves.length}`));
    assert.ok(!verify({ ...leaves[0], amount: 999n }, proofs[0], root), 'a wrong amount fails');
  }

  const realFetch = globalThis.fetch;
  const passedOn: string[] = [];
  globalThis.fetch = async (input) => {
    passedOn.push(String(input));
    return new Response('real');
  };
  let liveRoot: Hex | undefined;
  installSampleRewards(async (root) => void (liveRoot = root));
  try {
    const look = async (n: number) => parseRewards(await (await fetch(`https://api.merkl.xyz/v4/users/${wallet(n)}/rewards?chainId=57073`)).json());
    const first = await look(1);
    assert.equal(first.usdc!.root, liveRoot);
    assert.ok(first.usdc!.earned >= 250_000n && first.points!.earned > 0n, 'enough to claim right away');
    await Promise.all([look(2), look(3)]);
    const second = await look(1);
    assert.equal(second.usdc!.root, liveRoot);
    assert.equal(second.usdc!.earned, first.usdc!.earned + first.usdc!.pending, 'what was building up is ready now');
    assert.equal(second.points!.earned, first.points!.earned + first.points!.pending);
    await fetch('https://api.merkl.xyz/v4/opportunities?chainId=57073');
    assert.deepEqual(passedOn, ['https://api.merkl.xyz/v4/opportunities?chainId=57073'], 'only wallet rewards are replaced');
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log('OK  sample rewards have valid proofs, grow, and replace nothing else');
}

testGuard();
await testSampleRewards();
