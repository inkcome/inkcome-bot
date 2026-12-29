import type { FarmService, HedgeEvent, LpEvent } from './farm/service.js';

const CHECK_EVERY_MS = 2 * 60 * 1000;

export interface LpWatcherOptions {
  farm: Pick<FarmService, 'checkLps' | 'checkHedges'>;
  onEvent: (e: LpEvent) => Promise<void>;
  onHedgeEvent: (e: HedgeEvent) => Promise<void>;
}

/** Keeps "Yield farming" positions in range and their price protection in step, also for users whose farming is paused. */
export function startLpWatcher(opts: LpWatcherOptions): () => void {
  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    try {
      for (const e of await opts.farm.checkLps()) {
        await opts.onEvent(e).catch((err) => console.error(`[lp] message to ${e.user.tgId}:`, err));
      }
    } catch (err) {
      console.error('[lp]', err);
    }
    // After the positions, so a bet follows a range that was just moved. One failing never holds up the other.
    try {
      for (const e of await opts.farm.checkHedges()) {
        await opts.onHedgeEvent(e).catch((err) => console.error(`[hedge] message to ${e.user.tgId}:`, err));
      }
    } catch (err) {
      console.error('[hedge]', err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(check, CHECK_EVERY_MS);
  void check();
  return () => clearInterval(timer);
}
