/** Serializes turn execution, streaming writes, cancellation, and terminal history events. */
import { ExecutionOwner } from "./owner";
import { TurnRepository } from "./repository";
import { ExecutionError, isTerminal, snapshotInput, type TurnEvent, type TurnInput, type TurnRecord } from "./types";
import { ProtocolError } from "../auth/protocol";
import { TokenSessionError } from "../auth/token-session";
import { EXECUTION_FAILURE_CODES } from "./failure-codes";

// Transport/parser failures retain their fixed categories in durable history.
const RESPONSE_FAILURE_CODES = new Set([
  "responses_unexpected_content_type", "invalid_sse_json", "invalid_sse_encoding", "missing_response_stream",
  "response_failed", "response_incomplete", "stream_ended_without_response_completed", "responses_stream_interrupted",
  "response_event_budget_exceeded", "response_output_budget_exceeded",
]);

/** Only typed, fixed categories cross into history; raw server text never does. */
function failureCategory(error: unknown): string {
  if (error instanceof ExecutionError && EXECUTION_FAILURE_CODES.includes(error.code as typeof EXECUTION_FAILURE_CODES[number])) return error.code;
  if (!(error instanceof ProtocolError) && !(error instanceof TokenSessionError)) return "execution_failed";
  const code = error.code;
  if (["credential_storage_failed", "credential_restore_invalid", "credential_rotation_interrupted"].includes(code)) return code;
  if (["sign_in_required", "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused", "id_token_invalid", "invalid_token_response", "session_changed", "subscription_sharing_invalid_user"].includes(code) || (error instanceof ProtocolError && error.status === 401)) return "auth_required";
  if (code === "subscription_sharing_usage_limit_exceeded" || (error instanceof ProtocolError && error.status === 429)) return "usage_limited";
  if (["refresh_network_error", "refresh_unavailable", "refresh_rate_limited", "refresh_not_due", "session_busy", "responses_network_or_timeout", "subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"].includes(code) || (error instanceof ProtocolError && error.status !== undefined && error.status >= 500)) return "provider_unavailable";
  // Preserve the parser/transport's fixed failure reason: rejecting a response
  // format before reading it is different from losing an established stream.
  if (error instanceof ProtocolError && RESPONSE_FAILURE_CODES.has(code)) return code;
  if (error instanceof ProtocolError && EXECUTION_FAILURE_CODES.includes(code as typeof EXECUTION_FAILURE_CODES[number])) return code;
  if (error instanceof ProtocolError && code === "error") return "response_error";
  if (["subscription_scope_missing", "invalid_client", "refresh_rejected", "subscription_sharing_user_not_eligible", "subscription_sharing_unsupported_capability", "subscription_sharing_route_not_supported", "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context"].includes(code) || (error instanceof ProtocolError && error.status === 403)) return "provider_rejected";
  return "execution_failed";
}

/** Frozen turn input and callbacks exposed to an executor without granting persistence control. */
export interface ExecuteContext {
  signal: AbortSignal;
  onDelta: (text: string) => void;
  turn: TurnRecord;
  onActivity?: () => void;
}
/** Completion resolves the provider work; the runner still commits the final turn event. */
export type ExecuteTurn = (context: ExecuteContext) => Promise<void>;

/** In-memory coordination state for the single active request and its ordered write queue. */
interface ActiveRun {
  input: TurnInput;
  controller: AbortController;
  promise: Promise<TurnRecord>;
  turn?: TurnRecord;
  stop?: "cancelled" | "interrupted";
  buffer: string;
  received: number;
  timer?: ReturnType<typeof setTimeout>;
  writes: Promise<void>;
  writeFailed: boolean;
  budgetExceeded: boolean;
  acceptingDeltas: boolean;
}

/** The executor may perform I/O, but only the runner commits task state. */
export class TaskRunner {
  #active?: ActiveRun;
  #disposed = false;
  private readonly clock: () => number;
  constructor(private readonly options: {
    repository: TurnRepository;
    owner: ExecutionOwner;
    onChange?: (turn: TurnRecord) => void;
    clock?: () => number;
    flushMs?: number;
    timeoutMs?: number;
  }) { this.clock = options.clock ?? Date.now; }

  /** Includes the final persistence phase, preventing a new turn from overtaking it. */
  get busy(): boolean { return !!this.#active; }

  /** Mark work left by a previous execution context interrupted before accepting new work. */
  async recover(): Promise<TurnRecord[]> {
    this.options.owner.assertHeld();
    if (this.#active) throw new ExecutionError("execution_busy");
    const turns = await this.options.repository.interruptPending(this.clock());
    for (const turn of turns) this.notify(turn);
    return turns;
  }

  /** Snapshot send-time input and coalesce an identical in-flight request by request ID. */
  run(raw: TurnInput, execute: ExecuteTurn): Promise<TurnRecord> {
    let input: TurnInput;
    try {
      this.options.owner.assertHeld();
      if (this.#disposed) throw new ExecutionError("execution_owner_lost");
      input = snapshotInput(raw);
    } catch (error) { return Promise.reject(error); }
    if (this.#active) {
      if (this.#active.input.requestId === input.requestId && JSON.stringify(this.#active.input) === JSON.stringify(input)) return this.#active.promise;
      return Promise.reject(new ExecutionError(this.#active.input.requestId === input.requestId ? "request_id_conflict" : "execution_busy"));
    }
    const active: ActiveRun = {
      input, controller: new AbortController(), buffer: "", received: 0,
      writes: Promise.resolve(), writeFailed: false, budgetExceeded: false, acceptingDeltas: false,
      promise: undefined as unknown as Promise<TurnRecord>,
    };
    this.#active = active;
    active.promise = this.perform(active, execute).finally(() => {
      clearTimeout(active.timer);
      if (this.#active === active) this.#active = undefined;
    });
    return active.promise;
  }

  /** Abort immediately; the execution pipeline flushes prior text and commits cancellation. */
  cancel(): void {
    const active = this.#active;
    if (!active || active.stop || (active.turn && isTerminal(active.turn.status))) return;
    active.stop = "cancelled";
    active.controller.abort();
  }

  /** Permanently stop this runner and wait for interrupted work to finish its history writes. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    const active = this.#active;
    if (active && !active.stop && !(active.turn && isTerminal(active.turn.status))) {
      active.stop = "interrupted";
      active.controller.abort();
    }
    await active?.promise.catch(() => {});
  }

  /** Observers receive copies so rendering cannot mutate the authoritative turn. */
  private notify(turn: TurnRecord): void {
    try { this.options.onChange?.(structuredClone(turn)); }
    catch { /* A rendering failure must not change the persisted task result. */ }
  }

  /** Serialize writes so every event derives its sequence from the preceding committed state. */
  private enqueue(active: ActiveRun, type: TurnEvent["type"], detail: { delta?: string; errorCode?: string } = {}): Promise<void> {
    active.writes = active.writes.then(async () => {
      this.options.owner.assertHeld();
      const turn = active.turn!;
      const write = (eventType: TurnEvent["type"], cancellable = false) => this.options.repository.appendEvent({
        protocolVersion: 1, requestId: turn.requestId, sessionId: turn.sessionId, turnId: turn.id,
        eventSeq: turn.eventSeq + 1, type: eventType, at: this.clock(), ...detail,
      }, cancellable ? { signal: active.controller.signal } : undefined);
      const committingType = type === "completed" && active.stop ? active.stop : type;
      try { active.turn = await write(committingType, committingType === "completed"); }
      catch (error) {
        // Abort a not-yet-committed success transaction if Stop/pagehide wins.
        // Its event sequence was rolled back, so the cancellation reuses it.
        if (committingType === "completed" && active.stop && error instanceof ExecutionError && error.code === "history_write_cancelled") active.turn = await write(active.stop);
        else throw error;
      }
      this.notify(active.turn);
    }).catch(() => {
      active.writeFailed = true;
      active.controller.abort();
      throw new ExecutionError("history_write_failed");
    });
    // Timer-driven writes can fail before the executor observes its abort signal.
    void active.writes.catch(() => {});
    return active.writes;
  }

  /** Move the current output buffer into one event, preserving the queue when it is empty. */
  private flush(active: ActiveRun): Promise<void> {
    clearTimeout(active.timer);
    active.timer = undefined;
    if (!active.buffer) return active.writes;
    const delta = active.buffer;
    active.buffer = "";
    return this.enqueue(active, "delta", { delta });
  }

  /** Commit startup before I/O, then settle exactly one terminal outcome after flushing output. */
  private async perform(active: ActiveRun, execute: ExecuteTurn): Promise<TurnRecord> {
    const { repository, owner } = this.options;
    // No provider call can happen until both records have actually committed.
    const started = await repository.startTurn(active.input, this.clock());
    active.turn = started.turn;
    this.notify(active.turn);
    if (!started.created) return active.turn;
    owner.assertHeld();
    if (active.stop) {
      await this.enqueue(active, active.stop);
      return active.turn;
    }
    await this.enqueue(active, "started");
    let failed = false;
    let failureCode = "execution_failed";
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; active.controller.abort(); }, this.options.timeoutMs ?? 120_000);
    let removeAbort = () => {};
    const aborted = new Promise<never>((_, reject) => {
      const handler = () => reject(new ExecutionError("execution_aborted"));
      if (active.controller.signal.aborted) handler();
      else {
        active.controller.signal.addEventListener("abort", handler, { once: true });
        removeAbort = () => active.controller.signal.removeEventListener("abort", handler);
      }
    });
    void aborted.catch(() => {});
    try {
      // Checking here also covers a cancellation while the started event commits.
      if (active.controller.signal.aborted) throw new ExecutionError("execution_aborted");
      active.acceptingDeltas = true;
      const work = execute({
        signal: active.controller.signal,
        turn: structuredClone(active.turn),
        onActivity: () => {
          if (this.#active === active && !active.controller.signal.aborted && owner.held && !isTerminal(active.turn!.status)) this.notify(active.turn!);
        },
        onDelta: text => {
          if (!active.acceptingDeltas || this.#active !== active || active.controller.signal.aborted || active.stop || !owner.held || isTerminal(active.turn!.status)) return;
          if (typeof text !== "string") { active.controller.abort(); return; }
          active.received += text.length;
          if (active.received > 1_000_000) { active.budgetExceeded = true; active.controller.abort(); return; }
          active.buffer += text;
          if (active.buffer.length >= 2048) void this.flush(active).catch(() => {});
          else if (active.timer === undefined) active.timer = setTimeout(() => void this.flush(active).catch(() => {}), this.options.flushMs ?? 250);
        },
      });
      // Cancellation remains effective even if an executor ignores its AbortSignal.
      await Promise.race([work, aborted]);
    } catch (error) { failed = true; failureCode = failureCategory(error); }
    finally { active.acceptingDeltas = false; clearTimeout(timeout); removeAbort(); }
    await this.flush(active);
    if (active.writeFailed) throw new ExecutionError("history_write_failed");
    owner.assertHeld();
    if (active.stop) await this.enqueue(active, active.stop);
    else if (failed || active.controller.signal.aborted) await this.enqueue(active, "failed", {
      errorCode: active.budgetExceeded ? "output_budget_exceeded" : timedOut ? "request_timeout" : failureCode,
    });
    else await this.enqueue(active, "completed");
    return active.turn;
  }
}
