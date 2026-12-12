import type { Limits, Worker } from "./worker.ts";

/** A worker can be waiting for a slot AND holding an idle process. Only admission
 * (or a crossing steer) makes that process active, not adding work to the FIFO. */
export class WorkerQueue {
  private readonly waiting = new Set<Worker>();
  private readonly idle = new Set<Worker>();
  private readonly workers: ReadonlyMap<string, Worker>;
  private readonly limits: Limits;
  private readonly changed: () => void;

  constructor(workers: ReadonlyMap<string, Worker>, limits: Limits, changed: () => void) {
    this.workers = workers;
    this.limits = limits;
    this.changed = changed;
  }

  get running(): number {
    let count = 0;
    for (const worker of this.workers.values()) if (worker.occupiesSlot) count++;
    return count;
  }

  enqueue(worker: Worker, batch: number): void {
    worker.batch = batch;
    worker.current = "queued";
    // The widget must not show a previous outcome for a stopped continuation.
    worker.finishedAt = undefined;
    this.waiting.add(worker);
  }

  next(): Worker | undefined {
    if (!this.waiting.size || this.running >= this.limits.maxRunning) return undefined;
    const worker = this.waiting.values().next().value!;
    this.activate(worker);
    return worker;
  }

  cancel(worker: Worker): void {
    this.waiting.delete(worker);
    worker.cancelQueued();
  }

  /** A child may also start work on its own, superseding its queue slot. */
  activate(worker: Worker): void {
    this.waiting.delete(worker);
    this.unpark(worker);
  }

  park(worker: Worker): void {
    if (worker.occupiesSlot || !worker.rpc?.alive || this.idle.has(worker)) return;
    this.idle.add(worker);
    worker.idleTimer = setTimeout(() => {
      this.release(worker);
      this.changed();
    }, this.limits.idleMs).unref();
    // Insertion order preserves idle age even when enqueue clears finishedAt.
    while (this.idle.size > Math.max(0, this.limits.maxIdle)) this.release(this.idle.values().next().value!);
  }

  unpark(worker: Worker): void {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = undefined;
    this.idle.delete(worker);
  }

  /** Detach before closing. A queued continuation still owns its place in line,
   * and must wait for closing before reopening the same session. */
  release(worker: Worker): void {
    this.unpark(worker);
    const rpc = worker.rpc;
    if (!rpc) return;
    worker.rpc = undefined;
    const closing = Promise.all([worker.closing, rpc.close()]).then(() => {
      if (worker.closing === closing) worker.closing = undefined;
    });
    worker.closing = closing;
  }

  clear(): void {
    this.waiting.clear();
    for (const worker of this.idle) this.unpark(worker);
  }
}
