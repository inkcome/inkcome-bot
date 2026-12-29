// Checks the database layer: upgrades an existing database (pass its path) and the referral/fee bookkeeping.
// Run: npx tsx scripts/db-selftest.ts [path-to-a-COPY-of-farm-bot.db]
import assert from 'node:assert/strict';
import { Db } from '../src/db.js';
import { DEFAULT_STRATEGY } from '../src/farm/types.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPendingRestore, checkBackupFile, stageRestore } from '../src/backup.js';

const copyPath = process.argv[2];
if (copyPath) {
  const old = new Db(copyPath);
  const any = (old as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db.prepare('SELECT tg_id FROM users').all() as { tg_id: number }[];
  for (const r of any) {
    const u = old.getUser(r.tg_id)!;
    assert.match(u.refCode, /^[a-z0-9]{8}$/, 'existing user got a referral code');
    assert.equal(u.feeOwedWei, 0n);
    assert.equal(u.referredBy, null);
  }
  console.log(`OK  upgraded existing database: ${any.length} user(s) kept, each with a referral code`);
}

const db = new Db(':memory:');
const base = { strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false } as const;
db.insertUser({ ...base, tgId: 1, walletId: 'w1', address: '0x0000000000000000000000000000000000000001', referredBy: null });
const alice = db.getUser(1)!;
db.insertUser({ ...base, tgId: 2, walletId: 'w2', address: '0x0000000000000000000000000000000000000002', referredBy: db.getUserByRefCode(alice.refCode)!.tgId });
db.insertUser({ ...base, tgId: 3, walletId: 'w3', address: '0x0000000000000000000000000000000000000003', referredBy: 1 });
assert.equal(db.getUser(2)!.referredBy, 1);
assert.equal(db.getUserByRefCode(alice.refCode.toUpperCase())?.tgId, 1, 'codes are case-insensitive');
assert.equal(db.getUserByRefCode('zzzzzzzz'), null);

db.addFeeOwed(2, 1000n);
db.addFeeOwed(2, 500n);
assert.equal(db.getUser(2)!.feeOwedWei, 1500n);
db.recordFeePaid(2, 1050n, 1, 450n);
assert.equal(db.getUser(2)!.feeOwedWei, 0n, 'owed cleared after payment');
db.addFeeOwed(3, 100n);
db.recordFeePaid(3, 70n, 1, 30n);
assert.deepEqual(db.referralStats(1), { invited: 2, earnedWei: 480n });
assert.deepEqual(db.referralStats(2), { invited: 0, earnedWei: 0n });
console.log('OK  referral codes, invites, owed fees and referral earnings');

// Backup -> restore round trip, as /backup and /restore do it.
const dir = mkdtempSync(join(tmpdir(), 'farm-db-test-'));
try {
  const livePath = join(dir, 'live.db');
  const live = new Db(livePath);
  live.insertUser({ ...base, tgId: 42, walletId: 'w42', address: '0x0000000000000000000000000000000000000042', referredBy: null });
  live.addFeeOwed(42, 7n);
  const backupPath = join(dir, 'backup.db');
  live.snapshotTo(backupPath);
  live.close();
  const bytes = readFileSync(backupPath);
  assert.equal(checkBackupFile(bytes), 1, 'backup file is recognised, with 1 user');
  assert.throws(() => checkBackupFile(new TextEncoder().encode('not a database')), /not a valid database backup/);

  const freshPath = join(dir, 'fresh.db');
  new Db(freshPath).close(); // an empty database, like a new Railway volume
  stageRestore(freshPath, bytes);
  assert.equal(applyPendingRestore(freshPath), true, 'staged restore applied on start');
  const restored = new Db(freshPath);
  assert.equal(restored.userCount(), 1);
  assert.equal(restored.getUser(42)?.feeOwedWei, 7n, 'restored data intact');
  restored.close();
  assert.equal(applyPendingRestore(freshPath), false, 'nothing to apply the second time');
  console.log('OK  backup -> restore round trip keeps every user and their data');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
