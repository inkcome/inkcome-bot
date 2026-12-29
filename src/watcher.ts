import type { Db, UserRow } from './db.js';
import { WEEK_MS, type Deposit, type FarmService, type WeeklyReport } from './farm/service.js';

/** One RPC request per 100 wallets each time, so this stays small next to the farming itself. */
const CHECK_EVERY_MS = 2 * 60 * 1000;
/** Reports per check, so many falling due together are spread out. */
const REPORTS_PER_CHECK = 10;

export interface WatcherOptions {
  db: Db;
  farm: Pick<FarmService, 'checkDeposits' | 'weeklyReport'>;
  onDeposit: (d: Deposit) => Promise<void>;
  onReport: (u: UserRow, r: WeeklyReport) => Promise<void>;
}

/** Sends deposit alerts and weekly reports. A failure for one user never affects the others. */
export function createWatch(opts: WatcherOptions): () => Promise<void> {
  const { db, farm } = opts;
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      for (const d of await farm.checkDeposits()) {
        await opts.onDeposit(d).catch((err) => console.error(`[watcher] deposit message to ${d.user.tgId}:`, err));
      }
      const now = Date.now();
      for (const u of db.reportsDue(now - WEEK_MS, REPORTS_PER_CHECK)) {
        // Marked first: if sending fails (e.g. the user blocked the bot), it isn't repeated every 2 minutes.
        db.setLastReport(u.tgId, now);
        if (!db.activitySince(u.tgId, now - WEEK_MS).txCount) continue;
        try {
          await opts.onReport(u, await farm.weeklyReport(u));
        } catch (err) {
          console.error(`[watcher] weekly report for ${u.tgId}:`, err);
        }
      }
    } catch (err) {
      console.error('[watcher]', err);
    } finally {
      running = false;
    }
  };
}

export function startWatcher(opts: WatcherOptions): () => void {
  const watch = createWatch(opts);
  const timer = setInterval(watch, CHECK_EVERY_MS);
  void watch();
  return () => clearInterval(timer);
}
