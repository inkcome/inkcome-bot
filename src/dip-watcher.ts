import type { DipEvent, FarmService } from './farm/service.js';

export interface DipWatcherOptions {
  farm: Pick<FarmService, 'checkDip' | 'checkDipFunds'>;
  /** As often as the scheduler looks for due rounds. The price is noted every 5 minutes at most. */
  everySeconds: number;
  onEvent: (e: DipEvent) => Promise<void>;
}

/** Keeps the dip funds' price memory and lets INKCOME's own fund and every user's fund buy dips and sell rises by their rules. */
export function startDipWatcher(opts: DipWatcherOptions): () => void {
  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    try {
      const e = await opts.farm.checkDip();
      if (e) await opts.onEvent(e).catch((err) => console.error('[dip] message to the admin:', err));
    } catch (err) {
      console.error('[dip]', err);
    }
    // Users' own funds, after INKCOME's: one that fails must not stop the other.
    try {
      for (const e of await opts.farm.checkDipFunds()) await opts.onEvent(e).catch((err) => console.error("[dip] message to a fund's owner:", err));
    } catch (err) {
      console.error('[dip]', err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(check, opts.everySeconds * 1000);
  void check();
  return () => clearInterval(timer);
}
