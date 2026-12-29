import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InputFile, type Bot } from 'grammy';
import type { Db } from './db.js';

/**
 * Database backups and restores.
 *
 * Backups: a consistent copy of the SQLite database, sent to the admin's Telegram chat as a file. It holds users'
 * Telegram IDs, wallet addresses, strategies, referrals and history. It holds no keys: wallets live in Privy.
 *
 * Restore: the admin sends a backup file to the bot with the caption /restore. The file is checked, saved next to
 * the database as `<db>.restore`, and the bot exits; on the next start it replaces the (empty) database with it.
 */

const restorePath = (dbPath: string) => `${dbPath}.restore`;

/** Run before opening the database: swaps in a restore file saved by /restore, keeping the old file aside. */
export function applyPendingRestore(dbPath: string): boolean {
  const pending = restorePath(dbPath);
  if (!existsSync(pending)) return false;
  if (existsSync(dbPath)) renameSync(dbPath, `${dbPath}.before-restore-${Date.now()}`);
  for (const suffix of ['-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
  renameSync(pending, dbPath);
  console.log(`[backup] restored the database from ${pending}`);
  return true;
}

/** Throws unless `bytes` is a SQLite file with this bot's users table. Returns how many users it holds. */
export function checkBackupFile(bytes: Uint8Array): number {
  const dir = mkdtempSync(join(tmpdir(), 'farm-restore-'));
  const file = join(dir, 'check.db');
  try {
    writeFileSync(file, bytes);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'users'").get() as { n: number };
      if (Number(row.n) !== 1) throw new Error('This file is not a farming bot database (no users table).');
      return Number((db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n);
    } finally {
      db.close();
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('not a farming bot database')) throw err;
    throw new Error('This file is not a valid database backup.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Saves a checked backup so it replaces the database on the next start. */
export function stageRestore(dbPath: string, bytes: Uint8Array): void {
  writeFileSync(restorePath(dbPath), bytes);
}

/** Sends the admin a backup of the database now. */
export async function sendBackup(db: Db, bot: Bot, adminId: number, reason: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'farm-backup-'));
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const file = join(dir, `farm-bot-${stamp}.db`);
  try {
    db.snapshotTo(file);
    await bot.api.sendDocument(adminId, new InputFile(readFileSync(file), `farm-bot-${stamp}.db`), {
      caption: `🗄 Database backup (${reason}), ${db.userCount()} users.\nKeep it: to restore, send this file back to the bot with the caption /restore`,
      disable_notification: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Sends a backup every `hours` hours. Returns a function that stops it. */
export function startBackups(db: Db, bot: Bot, adminId: number, hours: number): () => void {
  if (hours <= 0) return () => {};
  const timer = setInterval(() => {
    sendBackup(db, bot, adminId, 'scheduled').catch((err) => console.error('[backup] failed:', err));
  }, hours * 3_600_000);
  return () => clearInterval(timer);
}
