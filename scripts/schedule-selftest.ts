// Test mode must follow the normal schedule: after a simulated round, the next scheduler check finds nothing due.
// Only simulates (eth_call) against live Ink from a public address; nothing is signed or sent.
// Run: npx tsx scripts/schedule-selftest.ts
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { FarmService } from '../src/farm/service.js';
import { DEFAULT_STRATEGY } from '../src/farm/types.js';

const STAND_IN_WALLET = '0x4200000000000000000000000000000000000019';

async function main() {
  const cfg = { ...loadConfig(), DRY_RUN: true };
  const db = new Db(':memory:');
  // Stand-in wallet for simulations: Ink's base-fee vault (an OP Stack system contract) holds ETH and isn't a
  // token, so every swap path can pay out to it.
  db.insertUser({ tgId: 1, walletId: 'not-used-in-test-mode', address: STAND_IN_WALLET, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: true, referredBy: null });
  const farm = new FarmService(cfg, db);

  assert.equal(farm.isDue(db.getUser(1)!), true, 'new user is due');
  const first = await farm.runUser(db.getUser(1)!, false);
  assert.ok(first.results.length > 0, 'first simulated round does something');
  assert.ok(first.results.every((r) => r.dryRun && !r.hash), 'nothing sent');
  assert.equal(farm.isDue(db.getUser(1)!), false, 'not due again right after a round');
  assert.deepEqual(db.getUser(1)!.state, { lastSwapAt: null, lastTydroAt: null }, 'saved schedule for real farming untouched');
  const forced = await farm.runUser(db.getUser(1)!, true);
  assert.ok(!forced.results.some((r) => r.action === 'Ink: daily GM'), 'simulated GM is remembered for 24h');
  assert.ok(forced.notes.some((n) => n.includes('GM already said')), 'Run now explains the GM cooldown');
  console.log(`OK  test-mode round simulated ${first.results.length} action(s), then nothing due; Run now respects the GM cooldown; saved schedule untouched`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
