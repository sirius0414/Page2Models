/** Keeps execution exclusive across extension pages using an origin-scoped Web Lock. */
import { ExecutionError } from "./types";

/** One origin-wide owner, independent of a Service Worker's lifetime. */
export class ExecutionOwner {
  #held = true;
  #unlock: () => void;
  #released: Promise<void>;

  private constructor(unlock: () => void, released: Promise<void>) {
    this.#unlock = unlock;
    this.#released = released;
  }

  /** Try immediately; return null when another page owns execution instead of queuing. */
  static async acquire(options: { locks?: Pick<LockManager, "request">; name?: string } = {}): Promise<ExecutionOwner | null> {
    const locks = options.locks ?? globalThis.navigator?.locks;
    if (!locks) throw new ExecutionError("execution_lock_unavailable");
    let unlock!: () => void;
    let acquired!: (owner: ExecutionOwner | null) => void;
    let reject!: (reason: unknown) => void;
    // The lock remains held until this promise settles, independently of task duration.
    const hold = new Promise<void>(resolve => { unlock = resolve; });
    const result = new Promise<ExecutionOwner | null>((resolve, fail) => { acquired = resolve; reject = fail; });
    // A microtask separates the callback from assigning the request promise,
    // including deterministic lock implementations used in tests.
    const released = locks.request(options.name ?? "page2models-execution-v1", { mode: "exclusive", ifAvailable: true }, async lock => {
      await Promise.resolve();
      if (!lock) { acquired(null); return; }
      acquired(new ExecutionOwner(unlock, released));
      await hold;
    });
    void released.catch(() => reject(new ExecutionError("execution_lock_failed")));
    return result;
  }

  /** Local ownership flag used to reject work after release has begun. */
  get held(): boolean { return this.#held; }
  /** Guard state mutations that require this page to remain the execution owner. */
  assertHeld(): void { if (!this.#held) throw new ExecutionError("execution_owner_lost"); }
  /** Revoke local ownership immediately, then wait for the browser lock callback to exit. */
  async release(): Promise<void> {
    if (this.#held) { this.#held = false; this.#unlock(); }
    await this.#released;
  }
}
