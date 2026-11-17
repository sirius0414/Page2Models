/** Drives bounded background renewal while delegating credential ownership to TokenSession. */

import { TokenSessionError, type TokenErrorCode, type TokenStatus } from "./token-session";

/** Narrow session contract keeps scheduling independent of network and credential storage. */
export interface RefreshSession {
  status(): TokenStatus;
  refresh(): Promise<TokenStatus>;
}
/** Secret-free scheduler snapshot; all timestamps are Unix milliseconds. */
export interface RefreshSchedulerStatus {
  state: "idle" | "scheduled" | "refreshing" | "paused" | "stopped" | "disposed";
  attemptsUsed: number;
  attemptsRemaining: number;
  nextAttemptAt: number | null;
  pauseReason?: "retry_budget_exhausted" | "terminal_error" | "refresh_timing_invalid";
  lastError?: TokenErrorCode;
}
/** Observational events for diagnostics, emitted without token or provider response data. */
export type RefreshSchedulerEvent =
  | { type: "attempt"; attempt: number }
  | { type: "refreshed" }
  | { type: "failed"; code: TokenErrorCode; retrying: boolean };

/** Injectable clock, timers, and observers support browser lifecycle handling and deterministic tests. */
export interface RefreshSchedulerOptions {
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  onEvent?: (event: RefreshSchedulerEvent) => void;
  onChange?: (status: RefreshSchedulerStatus) => void;
}

const MAX_ATTEMPTS = 3;
const TEMPORARY = new Set<TokenErrorCode>(["refresh_network_error", "refresh_unavailable", "refresh_rate_limited"]);

/**
 * In-memory scheduling only. A renewal gets one initial attempt and at most two
 * retries. The session owns token rotation/cooldown and actual network aborts;
 * stopping this scheduler cancels timers and ignores late scheduling results.
 */
export class RefreshScheduler {
  #now: () => number;
  #setTimer: NonNullable<RefreshSchedulerOptions["setTimer"]>;
  #clearTimer: NonNullable<RefreshSchedulerOptions["clearTimer"]>;
  #timer?: unknown;
  #enabled = false;
  #disposed = false;
  // Clearing the scheduler invalidates completion handlers from earlier runs.
  #generation = 0;
  #inFlight = false;
  #attempts = 0;
  #pause?: RefreshSchedulerStatus["pauseReason"];
  #lastError?: TokenErrorCode;
  #deferredUntil = 0;

  constructor(private readonly session: RefreshSession, private readonly options: RefreshSchedulerOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#setTimer = options.setTimer ?? ((callback, delay) => setTimeout(callback, delay));
    this.#clearTimer = options.clearTimer ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  /** Enable scheduling without resetting an exhausted retry budget. */
  start(): void {
    if (this.#disposed) return;
    this.#enabled = true;
    this.tick();
  }

  /** Call after token-status changes and on visibility/pageshow to handle suspension or clock changes. */
  tick(): void {
    this.#cancelTimer();
    if (!this.#enabled || this.#disposed || this.#inFlight || this.#pause) return;
    const current = this.session.status();
    if (current.state === "blocked" || (current.state === "signed_out" && current.lastError)) {
      this.#pause = current.lastError === "refresh_timing_invalid" ? "refresh_timing_invalid" : "terminal_error";
      this.#lastError = current.lastError ?? "refresh_rejected";
      this.#changed();
      return;
    }
    if (["signed_out", "revoking", "refreshing"].includes(current.state) || current.nextRefreshAt === null) return;
    const due = Math.max(current.nextRefreshAt, this.#deferredUntil);
    if (this.#now() >= due) this.#run();
    else this.#timer = this.#setTimer(() => { this.#timer = undefined; this.tick(); }, Math.min(due - this.#now(), 2_147_483_647));
  }

  /** Pure snapshot: recomputes the next time from current credentials without starting I/O. */
  status(): RefreshSchedulerStatus {
    const current = this.session.status();
    const eligible = !["signed_out", "revoking", "refreshing", "blocked"].includes(current.state) && current.nextRefreshAt !== null;
    const state: RefreshSchedulerStatus["state"] = this.#disposed ? "disposed"
      : !this.#enabled ? "stopped" : this.#pause ? "paused"
        : this.#inFlight ? "refreshing" : eligible ? "scheduled" : "idle";
    return {
      state, attemptsUsed: this.#attempts, attemptsRemaining: Math.max(0, MAX_ATTEMPTS - this.#attempts),
      nextAttemptAt: state === "scheduled" ? Math.max(current.nextRefreshAt!, this.#deferredUntil) : null,
      ...(this.#pause ? { pauseReason: this.#pause } : {}),
      ...(this.#lastError ? { lastError: this.#lastError } : {}),
    };
  }

  /** Explicit user retry/new authorization; start()/tick() alone never bypass an exhausted budget. */
  manualReset(): void {
    if (this.#disposed || this.#inFlight) return;
    this.#attempts = 0;
    this.#pause = undefined;
    this.#lastError = undefined;
    this.#deferredUntil = 0;
    this.tick();
    this.#changed();
  }

  /** Stop timers and ignore pending results; the session controls actual network cancellation. */
  clear(): void {
    this.#enabled = false;
    this.#generation += 1;
    this.#inFlight = false;
    this.#cancelTimer();
    this.#changed();
  }

  /** Permanently stop scheduling when the execution owner is destroyed. */
  dispose(): void {
    this.#disposed = true;
    this.clear();
  }

  #cancelTimer(): void {
    if (this.#timer !== undefined) this.#clearTimer(this.#timer);
    this.#timer = undefined;
  }

  #event(event: RefreshSchedulerEvent): void {
    try { this.options.onEvent?.(event); } catch { /* Observers do not control renewal. */ }
  }

  #changed(): void {
    try { this.options.onChange?.(this.status()); } catch { /* Rendering is optional. */ }
  }

  /** Spend one attempt and resume only after a valid future schedule or retry delay is available. */
  #run(): void {
    if (this.#attempts >= MAX_ATTEMPTS) {
      this.#pause = "retry_budget_exhausted"; this.#changed(); return;
    }
    const generation = this.#generation;
    this.#attempts += 1;
    this.#inFlight = true;
    this.#event({ type: "attempt", attempt: this.#attempts });
    this.#changed();
    if (generation !== this.#generation || !this.#enabled || this.#disposed) return;
    let work: Promise<TokenStatus>;
    try { work = this.session.refresh(); }
    catch (error) { work = Promise.reject(error); }
    void work.then(() => {
      if (generation !== this.#generation) return;
      this.#inFlight = false;
      this.#attempts = 0;
      this.#lastError = undefined;
      this.#deferredUntil = 0;
      this.#event({ type: "refreshed" });
      if (generation !== this.#generation) return;
      // A slow verifier or clock jump can consume a short token's refresh
      // window. Success must advance the schedule; resetting the retry budget
      // and immediately ticking an already-due token would loop indefinitely.
      const next = this.session.status().nextRefreshAt;
      if (next !== null && (!Number.isFinite(next) || next <= this.#now())) {
        this.#pause = "refresh_timing_invalid";
        this.#lastError = "refresh_timing_invalid";
        this.#cancelTimer();
        this.#event({ type: "failed", code: "refresh_timing_invalid", retrying: false });
        this.#changed();
        return;
      }
      this.tick();
      this.#changed();
    }, (error: unknown) => {
      if (generation !== this.#generation) return;
      this.#inFlight = false;
      const code = error instanceof TokenSessionError ? error.code : "refresh_rejected";
      // A changed server timing hint is not an attempted exchange. Defer without
      // exhausting retries; prevent an immediate loop if the hint is absent.
      if (code === "refresh_not_due") {
        this.#attempts -= 1;
        this.#deferredUntil = Math.max(error instanceof TokenSessionError ? error.retryAt ?? 0 : 0, this.#now() + 500);
        this.tick(); this.#changed(); return;
      }
      this.#lastError = code;
      if (code === "refresh_timing_invalid") this.#pause = "refresh_timing_invalid";
      else if (!TEMPORARY.has(code)) this.#pause = "terminal_error";
      else if (this.#attempts >= MAX_ATTEMPTS) this.#pause = "retry_budget_exhausted";
      else this.#deferredUntil = Math.max(error instanceof TokenSessionError ? error.retryAt ?? 0 : 0, this.#now() + 500);
      this.#event({ type: "failed", code, retrying: !this.#pause });
      this.tick();
      this.#changed();
    });
  }
}
