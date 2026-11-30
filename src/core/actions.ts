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
 * Strictly sequential Playwright action queue with epoch-based barge-in invalidation.
 * Fixes the parallel Promise.allSettled pitfall found in HUSTVA-V3/react.agent.ts.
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

  /**
   * Resolves once any currently running Playwright step and queued work have settled.
   * Ensures post-interrupt DOM snapshots never observe half-typed fields.
   */
  whenIdle(): Promise<void> {
    return this.chain;
  }

  /**
   * Increments the execution epoch and marks all not-yet-started actions as dropped.
   * Returns the labels of actions that were dropped before execution.
   */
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
    for (const id of ids) {
      this.cancelledCallIds.add(id);
    }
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
    const entry: PendingEntry = {
      callId,
      label,
      epoch: capturedEpoch,
      dropped: false,
    };
    this.pending.push(entry);

    const runPromise = this.chain.then(async (): Promise<QueuedActionResult<T>> => {
      const idx = this.pending.indexOf(entry);
      if (idx >= 0) this.pending.splice(idx, 1);

      if (
        entry.dropped ||
        entry.epoch !== this.epoch ||
        this.cancelledCallIds.has(callId)
      ) {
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
        return {
          status: 'error',
          error: err instanceof Error ? err : new Error(String(err)),
        };
      } finally {
        this.busy = false;
      }
    });

    // Keep the shared promise chain alive even if an individual action errors
    this.chain = runPromise.then(
      () => undefined,
      () => undefined
    );

    return runPromise;
  }
}
