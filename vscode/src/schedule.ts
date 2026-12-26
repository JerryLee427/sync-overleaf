import type { Binding } from './store';

export function nextDelay(b: Binding, now: number, started: boolean) {
  if (b.paused || b.needsAuth) return null;
  if (b.nextAttempt) return Math.max(0, b.nextAttempt - now);
  if (!started || !b.checked) return 0;
  return Math.max(0, b.checked + b.minutes * 60_000 - now);
}

/** A completed fetch is not a disconnect. Coalesce delayed triggers and serialize each writer. */
export class Schedule {
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private started = false;
  constructor(
    readonly config: () => Promise<Binding | undefined>,
    private task: () => Promise<void>,
    private error: (e: unknown) => void,
  ) {}
  async arm() {
    clearTimeout(this.timer);
    try {
      const b = await this.config();
      if (!b || this.closed || this.running) return;
      const ms = nextDelay(b, Date.now(), this.started);
      if (ms === null) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(
        () => void this.trigger().catch(this.error),
        Math.min(2147483647, Math.max(ms, this.started ? 5000 : 0)),
      );
    } catch (e) {
      this.error(e);
    }
  }
  trigger() {
    if (this.running) return this.running;
    if (this.closed) return Promise.resolve();
    clearTimeout(this.timer);
    this.started = true;
    this.running = this.task().finally(() => {
      this.running = undefined;
      void this.arm();
    });
    return this.running;
  }
  dispose() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
