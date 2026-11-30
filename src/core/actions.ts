export interface QueuedActionResult<T> {
  status: 'ok' | 'cancelled_before_start' | 'cancelled_but_executed' | 'error';
  value?: T;
  error?: Error;
}

interface PendingEntry {
  callId: string;
  label: string;
  epoch: number;
  dropped: boolean;
}

/**
 * The single writer to the remote browser. Every agent action and every manual user input goes
 * through it, so two actors never drive the page at the same time.
 *
 * - Actions run strictly one at a time, in submission order (typing must not start before a
 *   navigation finishes).
 * - Each action captures the epoch it was planned in. `interrupt()` bumps the epoch, so actions
 *   that have not started yet are skipped; an action already running is allowed to finish (a
 *   half-typed field is worse than a completed one) and is reported as `cancelled_but_executed`.
 * - A failing action never breaks the chain for the next one.
 */
export class ActionQueue {
  private epoch = 1;
  private chain: Promise<void> = Promise.resolve();
  private pending: PendingEntry[] = [];
  private cancelledCallIds = new Set<string>();
  private busy = false;

  getEpoch(): number {
    return this.epoch;
  }

  isBusy(): boolean {
    return this.busy;
  }

  hasPending(): boolean {
    return this.pending.some((p) => !p.dropped);
  }

  /** Resolves once the running action and everything queued behind it have settled. */
  whenIdle(): Promise<void> {
    return this.chain;
  }

  /** Bumps the epoch and drops actions that have not started. Returns the dropped labels. */
  interrupt(): string[] {
    this.epoch += 1;
    const dropped: string[] = [];
    for (const entry of this.pending) {
      if (!entry.dropped) {
        entry.dropped = true;
        dropped.push(entry.label);
      }
    }
    return dropped;
  }

  cancelCallIds(ids: string[]): void {
    for (const id of ids) this.cancelledCallIds.add(id);
  }

  isCallCancelled(callId: string): boolean {
    return this.cancelledCallIds.has(callId);
  }

  enqueue<T>(
    callId: string,
    label: string,
    fn: () => Promise<T>,
    capturedEpoch = this.epoch
  ): Promise<QueuedActionResult<T>> {
    const entry: PendingEntry = { callId, label, epoch: capturedEpoch, dropped: false };
    this.pending.push(entry);

    const runPromise = this.chain.then(async (): Promise<QueuedActionResult<T>> => {
      const idx = this.pending.indexOf(entry);
      if (idx >= 0) this.pending.splice(idx, 1);

      if (entry.dropped || entry.epoch !== this.epoch || this.cancelledCallIds.has(callId)) {
        return { status: 'cancelled_before_start' };
      }

      this.busy = true;
      try {
        const value = await fn();
        if (entry.epoch !== this.epoch || this.cancelledCallIds.has(callId)) {
          return { status: 'cancelled_but_executed', value };
        }
        return { status: 'ok', value };
      } catch (err) {
        return { status: 'error', error: err instanceof Error ? err : new Error(String(err)) };
      } finally {
        this.busy = false;
      }
    });

    this.chain = runPromise.then(
      () => undefined,
      () => undefined
    );
    return runPromise;
  }

  /**
   * Runs `fn` only if nothing is running or queued (used for manual mouse/keyboard input from the
   * user). Anything enqueued afterwards waits for it, so a manual click can never interleave with
   * an agent action that starts in the same instant.
   */
  async runIfIdle<T>(fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
    if (this.busy || this.hasPending()) return { ran: false };
    this.busy = true;
    const run = (async () => {
      try {
        return await fn();
      } finally {
        this.busy = false;
      }
    })();
    this.chain = this.chain.then(
      () => run.then(() => undefined),
      () => run.then(() => undefined)
    ).catch(() => undefined);
    return { ran: true, value: await run };
  }
}
