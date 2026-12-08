/**
 * Time is injected rather than read from the ambient environment so that
 * scheduling, backoff and lease expiry are deterministic under test.
 */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
};

/**
 * A clock whose time only moves when explicitly advanced. `advance` also
 * resolves any sleeps whose deadline has passed, in deadline order.
 */
export class ManualClock implements Clock {
  private current: number;
  private waiters: Array<{ at: number; resolve: () => void }> = [];

  constructor(start = 0) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waiters.push({ at: this.current + ms, resolve });
    });
  }

  /** Move time forward and release every sleeper whose deadline has arrived. */
  async advance(ms: number): Promise<void> {
    this.current += ms;
    const due = this.waiters.filter((w) => w.at <= this.current).sort((a, b) => a.at - b.at);
    this.waiters = this.waiters.filter((w) => w.at > this.current);
    for (const waiter of due) {
      waiter.resolve();
      // Let continuations scheduled by the released sleeper run before the next.
      await Promise.resolve();
    }
  }

  set(time: number): void {
    this.current = time;
  }

  get pendingSleepers(): number {
    return this.waiters.length;
  }
}
