import type { Db, UserRow } from './db.js';
import type { FarmService } from './farm/service.js';
import type { CycleResult } from './farm/runner.js';

const HOUR = 60 * 60 * 1000;
/** After a failed round, wait before retrying that user, so a lasting problem doesn't message them every tick. */
const RETRY_DELAY_MS = HOUR;
/** Wallets without enough ETH are skipped until a deposit is seen, with a check once a day in case one was missed. */
const LOW_BALANCE_RECHECK_MS = 24 * HOUR;

export interface SchedulerOptions {
  db: Db;
  farm: Pick<FarmService, 'isDue' | 'isBusy' | 'runUser'>;
  onResult: (tgId: number, res: CycleResult) => Promise<void>;
  onError: (tgId: number, err: unknown) => Promise<void>;
  /** Called once when a wallet runs out of ETH to farm with. */
  onLowBalance: (u: UserRow) => Promise<void>;
}

/** One pass over all farming users: runs the ones with work due, one at a time. */
export function createTick(opts: SchedulerOptions): () => Promise<void> {
  const { db, farm } = opts;
  let running = false;
  const retryAfter = new Map<number, number>();
  const lowRetryAfter = new Map<number, number>();

  return async () => {
    if (running) return;
    running = true;
    try {
      for (const u of db.activeUsers()) {
        if (!farm.isDue(u) || farm.isBusy(u.tgId)) continue;
        if ((retryAfter.get(u.tgId) ?? 0) > Date.now()) continue;
        if (u.lowAlertedAt && (lowRetryAfter.get(u.tgId) ?? 0) > Date.now()) continue;
        try {
          const res = await farm.runUser(u, false);
          retryAfter.delete(u.tgId);
          if (res.lowBalance) {
            lowRetryAfter.set(u.tgId, Date.now() + LOW_BALANCE_RECHECK_MS);
            if (!u.lowAlertedAt) {
              db.setLowAlerted(u.tgId, Date.now());
              await opts.onLowBalance(u).catch((err) => console.error(`[scheduler] low-balance message to ${u.tgId}:`, err));
            }
            continue;
          }
          if (u.lowAlertedAt) db.setLowAlerted(u.tgId, null);
          if (res.results.length) await opts.onResult(u.tgId, res);
        } catch (err) {
          console.error(`[scheduler] user ${u.tgId}:`, err);
          retryAfter.set(u.tgId, Date.now() + RETRY_DELAY_MS);
          await opts.onError(u.tgId, err).catch(() => {});
        }
      }
    } finally {
      running = false;
    }
  };
}

/**
 * Checks every active user on a fixed tick. Each user's own interval decides when they are due; nothing here is
 * randomised.
 */
export function startScheduler(opts: SchedulerOptions & { tickSeconds: number }): () => void {
  const tick = createTick(opts);
  const timer = setInterval(tick, opts.tickSeconds * 1000);
  void tick();
  return () => clearInterval(timer);
}
