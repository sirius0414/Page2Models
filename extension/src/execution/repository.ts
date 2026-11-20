/** IndexedDB history with atomic turn transitions and session-scoped evidence storage. */
import { ExecutionError, isTerminal, sameBinding, snapshotInput, turnMode, type SessionRecord, type TurnEvent, type TurnInput, type TurnRecord } from "./types";
import { hashText, sameDocument, sameMaterialVersion, snapshotMaterial, snapshotMaterials, type CitationRecord, type DraftState, type MaterialSnapshot, type SourceRecord, type StoredMaterial } from "../materials/types";
import { closePendingTools, snapshotAgentState, type AgentState } from "./agent-state";
import { EXECUTION_FAILURE_CODES } from "./failure-codes";
import { isReasoningEffort } from "../providers/reasoning";

function snapshotDraft(state: Partial<DraftState>): DraftState {
  const { reasoningEffort } = state;
  if (reasoningEffort !== undefined && !isReasoningEffort(reasoningEffort)) throw new ExecutionError("invalid_draft");
  return {
    text: state.text ?? "", materials: snapshotMaterials(state.materials), mode: turnMode(state.mode),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

/** Await one request; callers still wait for transaction completion before reporting success. */
function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Owns history persistence without storing provider configuration or credentials. */
export class TurnRepository {
  private constructor(private readonly db: IDBDatabase) {
    db.onversionchange = () => db.close();
  }

  /** Open the current schema, adding missing stores while retaining older history. */
  static async open(options: { name?: string; indexedDB?: IDBFactory } = {}): Promise<TurnRepository> {
    const factory = options.indexedDB ?? globalThis.indexedDB;
    if (!factory) throw new ExecutionError("history_unavailable");
    const request = factory.open(options.name ?? "page2models-history", 3);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("sessions")) {
        db.createObjectStore("sessions", { keyPath: "id" });
        const turns = db.createObjectStore("turns", { keyPath: "id" });
        turns.createIndex("requestId", "requestId", { unique: true });
        turns.createIndex("sessionId", "sessionId");
        db.createObjectStore("events", { keyPath: ["turnId", "eventSeq"] }).createIndex("turnId", "turnId");
        db.createObjectStore("drafts", { keyPath: "sessionId" });
      }
      for (const name of ["materials", "sources"]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: ["sessionId", "id"] }).createIndex("sessionId", "sessionId");
      }
      if (!db.objectStoreNames.contains("citations")) {
        const citations = db.createObjectStore("citations", { keyPath: "id" });
        citations.createIndex("turnId", "turnId");
        citations.createIndex("sessionId", "sessionId");
      }
      if (!db.objectStoreNames.contains("agentStates")) db.createObjectStore("agentStates", { keyPath: "turnId" }).createIndex("sessionId", "sessionId");
    };
    return new TurnRepository(await result(request));
  }

  /** Release this connection so a later page can upgrade or reopen the database. */
  close(): void { this.db.close(); }

  /** Resolve only after commit; cancellation or failed work rolls back the entire transaction. */
  private async transaction<T>(stores: string[], mode: IDBTransactionMode, work: (tx: IDBTransaction) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new ExecutionError("history_write_cancelled");
    const tx = this.db.transaction(stores, mode);
    const abort = () => { try { tx.abort(); } catch { /* completion already won */ } };
    signal?.addEventListener("abort", abort, { once: true });
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new ExecutionError("history_write_aborted"));
      tx.onerror = () => { /* onabort is the authoritative transaction failure */ };
    });
    // Attach a handler now: an abort can occur before an awaited request settles.
    void done.catch(() => {});
    try {
      const value = await work(tx);
      await done;
      return value;
    } catch (error) {
      try { tx.abort(); } catch { /* already committed or aborted */ }
      await done.catch(() => {});
      if (signal?.aborted) throw new ExecutionError("history_write_cancelled");
      throw error;
    } finally { signal?.removeEventListener("abort", abort); }
  }

  /** Persist a frozen request and all citations together, or return its exact prior submission. */
  async startTurn(raw: TurnInput, now = Date.now()): Promise<{ turn: TurnRecord; created: boolean }> {
    const input = snapshotInput(raw);
    // Hashing is asynchronous and must finish before opening the IndexedDB transaction.
    for (const material of input.materials ?? []) {
      if (await hashText(material.text) !== material.contentHash) throw new ExecutionError("material_hash_mismatch");
      if (!material.scope.complete) throw new ExecutionError("material_scope_incomplete");
      if (material.kind === "page" && input.pageIdentity && !sameDocument(material.source, input.pageIdentity)) throw new ExecutionError("material_document_mismatch");
    }
    return this.transaction(["sessions", "turns", "events", "materials", "sources", "citations"], "readwrite", async tx => {
      const turns = tx.objectStore("turns");
      const materials = tx.objectStore("materials");
      const supplied = new Map((input.materials ?? []).map(material => [material.id, material]));
      const snapshots: MaterialSnapshot[] = [];
      for (const id of input.materialIds) {
        const stored = await result<StoredMaterial | undefined>(materials.get([input.sessionId, id]));
        const incoming = supplied.get(id);
        if (stored && incoming && !sameMaterialVersion(stored, incoming)) throw new ExecutionError("material_version_conflict");
        const snapshot = stored ? snapshotMaterial(stored) : incoming;
        if (!snapshot) throw new ExecutionError("material_not_found");
        if (!snapshot.scope.complete) throw new ExecutionError("material_scope_incomplete");
        if (snapshot.kind === "page" && input.pageIdentity && !sameDocument(snapshot.source, input.pageIdentity)) throw new ExecutionError("material_document_mismatch");
        snapshots.push(snapshot);
      }
      // Request IDs provide idempotency, but cannot be reused to change frozen input.
      const duplicate = await result<TurnRecord | undefined>(turns.index("requestId").get(input.requestId));
      if (duplicate) {
        if (duplicate.sessionId !== input.sessionId || !sameBinding(duplicate.binding, input.binding) ||
            duplicate.prompt !== input.prompt || turnMode(duplicate.mode) !== turnMode(input.mode) ||
            duplicate.reasoningEffort !== input.reasoningEffort || JSON.stringify(duplicate.materialIds) !== JSON.stringify(input.materialIds) ||
            JSON.stringify(duplicate.pageIdentity) !== JSON.stringify(input.pageIdentity)) {
          throw new ExecutionError("request_id_conflict");
        }
        return { turn: { ...duplicate, mode: turnMode(duplicate.mode) }, created: false };
      }
      const sessions = tx.objectStore("sessions");
      const session = await result<SessionRecord | undefined>(sessions.get(input.sessionId));
      if (session && !sameBinding(session.binding, input.binding)) throw new ExecutionError("session_binding_mismatch");
      const { materials: _materials, ...savedInput } = input;
      const turn: TurnRecord = {
        id: crypto.randomUUID(), ...savedInput, output: "", status: "queued", eventSeq: 0, createdAt: now, updatedAt: now,
      };
      // Labels follow this turn's attachment order even when stored versions are reused.
      turn.citationIds = snapshots.map((snapshot, index) => {
        materials.put({ ...snapshot, sessionId: input.sessionId } satisfies StoredMaterial);
        const source: SourceRecord = {
          id: snapshot.id, sessionId: input.sessionId, materialVersionId: snapshot.id, source: snapshot.source,
          capturedAt: snapshot.capturedAt, contentHash: snapshot.contentHash, scope: snapshot.scope,
        };
        tx.objectStore("sources").put(source);
        const citation: CitationRecord = {
          id: `${turn.id}:${index + 1}`, sessionId: input.sessionId, turnId: turn.id,
          materialVersionId: snapshot.id, sourceId: source.id, label: `S${index + 1}`,
          excerpt: snapshot.anchor?.exact ?? snapshot.text,
          ...(snapshot.anchor ? { anchor: snapshot.anchor } : {}),
        };
        tx.objectStore("citations").add(citation);
        return citation.id;
      });
      sessions.put(session ? { ...session, updatedAt: now } : {
        id: input.sessionId, binding: input.binding, title: input.prompt.slice(0, 72), createdAt: now, updatedAt: now,
      });
      turns.add(turn);
      tx.objectStore("events").add({
        protocolVersion: 1, turnId: turn.id, sessionId: turn.sessionId, requestId: turn.requestId, eventSeq: 0, type: "created", at: now,
      } satisfies TurnEvent);
      return { turn, created: true };
    });
  }

  /** Apply one validated transition and its event atomically, tolerating identical retries. */
  async appendEvent(event: TurnEvent, options: { signal?: AbortSignal } = {}): Promise<TurnRecord> {
    if (event.protocolVersion !== 1 || !Number.isSafeInteger(event.eventSeq) || !Number.isFinite(event.at)) throw new ExecutionError("invalid_turn_event");
    const allowedTypes = ["started", "delta", "completed", "cancelled", "failed", "interrupted"];
    if (event.type === "created" || !allowedTypes.includes(event.type) || (event.type === "delta" && (typeof event.delta !== "string" || event.delta.length > 1_000_000))) throw new ExecutionError("invalid_turn_event");
    // Never persist raw exception/server diagnostics. These are application codes.
    const allowedErrors = [
      "execution_failed", "history_write_failed", "execution_owner_lost", "output_budget_exceeded", "execution_context_lost",
      "request_timeout", "auth_required", "usage_limited", "provider_unavailable", "provider_rejected", "stream_incomplete",
      "responses_unexpected_content_type", "invalid_sse_json", "invalid_sse_encoding", "missing_response_stream",
      "response_failed", "response_error", "response_incomplete", "stream_ended_without_response_completed", "responses_stream_interrupted",
      "response_event_budget_exceeded", "response_output_budget_exceeded", ...EXECUTION_FAILURE_CODES,
    ];
    if (event.errorCode && !allowedErrors.includes(event.errorCode)) throw new ExecutionError("invalid_turn_error");
    return this.transaction(["turns", "events", "sessions", "agentStates"], "readwrite", async tx => {
      const turns = tx.objectStore("turns");
      const turn = await result<TurnRecord | undefined>(turns.get(event.turnId));
      if (!turn || turn.requestId !== event.requestId || turn.sessionId !== event.sessionId) throw new ExecutionError("turn_event_identity_mismatch");
      // Only a matching recorded payload counts as a retry; gaps and rewrites are rejected.
      if (event.eventSeq <= turn.eventSeq) {
        const previous = await result<TurnEvent | undefined>(tx.objectStore("events").get([event.turnId, event.eventSeq]));
        if (previous?.type === event.type && previous.delta === event.delta && previous.errorCode === event.errorCode) return turn;
        throw new ExecutionError("turn_event_sequence_conflict");
      }
      if (isTerminal(turn.status)) throw new ExecutionError("turn_already_terminal");
      if (event.eventSeq !== turn.eventSeq + 1) throw new ExecutionError("turn_event_sequence_gap");
      if (event.type === "started" && turn.status !== "queued") throw new ExecutionError("invalid_turn_transition");
      if (["delta", "completed"].includes(event.type) && turn.status !== "running") throw new ExecutionError("invalid_turn_transition");
      const next: TurnRecord = {
        ...turn, eventSeq: event.eventSeq, updatedAt: event.at,
        status: event.type === "started" ? "running" : event.type === "delta" ? turn.status : event.type as TurnRecord["status"],
        output: turn.output + (event.type === "delta" ? event.delta : ""),
      };
      if (next.output.length > 1_000_000) throw new ExecutionError("output_budget_exceeded");
      if (event.errorCode) next.errorCode = event.errorCode;
      // A closed event schema keeps incidental caller fields out of storage.
      const saved: TurnEvent = {
        protocolVersion: 1, requestId: event.requestId, sessionId: event.sessionId, turnId: event.turnId,
        eventSeq: event.eventSeq, type: event.type, at: event.at,
      };
      if (event.type === "delta") saved.delta = event.delta;
      if (event.errorCode) saved.errorCode = event.errorCode;
      turns.put(next);
      if (isTerminal(next.status)) {
        const state = await result<AgentState | undefined>(tx.objectStore("agentStates").get(turn.id));
        if (state) {
          // Terminal turn and in-flight tool status commit together. A late
          // fetch cannot leave a spinner running or revive a cancelled turn.
          tx.objectStore("agentStates").put(closePendingTools(state,
            next.status === "cancelled" ? "cancelled" : next.status === "interrupted" ? "interrupted" : "failed", event.at));
        }
      }
      tx.objectStore("events").add(saved);
      const session = await result<SessionRecord>(tx.objectStore("sessions").get(turn.sessionId));
      tx.objectStore("sessions").put({ ...session, updatedAt: event.at });
      return next;
    }, options.signal);
  }

  /** Recover abandoned work as interrupted without replaying provider calls or tools. */
  async interruptPending(now = Date.now()): Promise<TurnRecord[]> {
    return this.transaction(["turns", "events", "agentStates"], "readwrite", async tx => {
      const store = tx.objectStore("turns");
      const turns = await result<TurnRecord[]>(store.getAll());
      const recovered = turns.filter(turn => !isTerminal(turn.status)).map(turn => ({
        ...turn, status: "interrupted" as const, eventSeq: turn.eventSeq + 1, updatedAt: now, errorCode: "execution_context_lost",
      }));
      for (const turn of recovered) {
        store.put(turn);
        const state = await result<AgentState | undefined>(tx.objectStore("agentStates").get(turn.id));
        if (state) tx.objectStore("agentStates").put(closePendingTools(state, "interrupted", now));
        tx.objectStore("events").add({
          protocolVersion: 1, requestId: turn.requestId, sessionId: turn.sessionId, turnId: turn.id,
          eventSeq: turn.eventSeq, type: "interrupted", at: now, errorCode: "execution_context_lost",
        } satisfies TurnEvent);
      }
      return recovered;
    });
  }

  /** List the most recently active conversations first. */
  async listSessions(): Promise<SessionRecord[]> {
    return this.transaction(["sessions"], "readonly", async tx =>
      (await result<SessionRecord[]>(tx.objectStore("sessions").getAll())).sort((a, b) => b.updatedAt - a.updatedAt));
  }
  /** Read turns in conversation order, normalizing records created before modes existed. */
  async listTurns(sessionId?: string): Promise<TurnRecord[]> {
    return this.transaction(["turns"], "readonly", async tx => {
      const store = tx.objectStore("turns");
      return (await result<TurnRecord[]>(sessionId ? store.index("sessionId").getAll(sessionId) : store.getAll()))
        .map(turn => ({ ...turn, mode: turnMode(turn.mode) })).sort((a, b) => a.createdAt - b.createdAt);
    });
  }
  /** Read one materialized turn with the same legacy mode default as listTurns. */
  async getTurn(id: string): Promise<TurnRecord | undefined> {
    return this.transaction(["turns"], "readonly", async tx => {
      const turn = await result<TurnRecord | undefined>(tx.objectStore("turns").get(id));
      return turn ? { ...turn, mode: turnMode(turn.mode) } : undefined;
    });
  }
  /** Read a turn's audit events in compound-key sequence order. */
  async listEvents(turnId: string): Promise<TurnEvent[]> {
    return this.transaction(["events"], "readonly", tx => result(tx.objectStore("events").index("turnId").getAll(turnId)));
  }
  /** Update draft text while preserving attached materials and answer settings. */
  async saveDraft(sessionId: string, text: string): Promise<void> {
    if (typeof text !== "string" || text.length > 100_000 || typeof sessionId !== "string" || !sessionId) throw new ExecutionError("invalid_draft");
    await this.transaction(["drafts"], "readwrite", async tx => {
      const store = tx.objectStore("drafts");
      const previous = await result<(DraftState & { sessionId: string }) | undefined>(store.get(sessionId));
      await result(store.put({ sessionId, ...snapshotDraft({ ...previous, text }) }));
    });
  }
  /** Read only draft text for callers that do not need attachment or mode state. */
  async getDraft(sessionId: string): Promise<string> {
    return this.transaction(["drafts"], "readonly", async tx => (await result<{ text: string } | undefined>(tx.objectStore("drafts").get(sessionId)))?.text ?? "");
  }

  /** Replace the complete unsent draft after projecting its materials into a safe schema. */
  async saveDraftState(sessionId: string, state: DraftState): Promise<void> {
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 200 || !state || typeof state.text !== "string" || state.text.length > 100_000) throw new ExecutionError("invalid_draft");
    const draft = snapshotDraft(state);
    await this.transaction(["drafts"], "readwrite", async tx => { await result(tx.objectStore("drafts").put({ sessionId, ...draft })); });
  }

  /** Restore a complete draft after an optional application-level write queue settles. */
  async getDraftState(sessionId: string, afterWrites?: Promise<void>): Promise<DraftState> {
    // A queued application write may not yet have opened its IDB transaction.
    // Await the captured queue before creating this readonly transaction.
    if (afterWrites) await afterWrites;
    return this.transaction(["drafts"], "readonly", async tx => {
      const draft = await result<Partial<DraftState> | undefined>(tx.objectStore("drafts").get(sessionId));
      return snapshotDraft(draft ?? {});
    });
  }

  /** List sent material versions belonging to one session; drafts remain separate. */
  async listMaterials(sessionId: string): Promise<StoredMaterial[]> {
    return this.transaction(["materials"], "readonly", tx => result(tx.objectStore("materials").index("sessionId").getAll(sessionId)));
  }

  /** Reuse immutable stored metadata, including first-capture time, within this session. */
  async canonicalizeMaterials(sessionId: string, raw: MaterialSnapshot[]): Promise<MaterialSnapshot[]> {
    const incoming = snapshotMaterials(raw);
    return this.transaction(["materials"], "readonly", async tx => {
      const canonical: MaterialSnapshot[] = [];
      for (const material of incoming) {
        const stored = await result<StoredMaterial | undefined>(tx.objectStore("materials").get([sessionId, material.id]));
        if (stored && !sameMaterialVersion(stored, material)) throw new ExecutionError("material_version_conflict");
        canonical.push(stored ? snapshotMaterial(stored) : material);
      }
      return canonical;
    });
  }

  /** Resolve versions in requested order, refusing missing or cross-session references. */
  async getMaterials(sessionId: string, ids: string[]): Promise<MaterialSnapshot[]> {
    return this.transaction(["materials"], "readonly", async tx => {
      const materials: MaterialSnapshot[] = [];
      for (const id of ids) {
        const value = await result<StoredMaterial | undefined>(tx.objectStore("materials").get([sessionId, id]));
        if (!value || value.sessionId !== sessionId) throw new ExecutionError("material_not_found");
        materials.push(snapshotMaterial(value));
      }
      return materials;
    });
  }

  /** Return the recorded source labels and excerpts associated with one turn. */
  async listCitations(turnId: string): Promise<CitationRecord[]> {
    return this.transaction(["citations"], "readonly", tx => result(tx.objectStore("citations").index("turnId").getAll(turnId)));
  }

  /** Read source metadata for all material versions recorded in a conversation. */
  async listSources(sessionId: string): Promise<SourceRecord[]> {
    return this.transaction(["sources"], "readonly", tx => result(tx.objectStore("sources").index("sessionId").getAll(sessionId)));
  }

  /** Save validated evidence only while its turn is running, with monotonically growing logs. */
  async saveAgentState(raw: AgentState, signal?: AbortSignal): Promise<void> {
    const state = snapshotAgentState(raw);
    for (const source of state.sources) {
      if (await hashText(source.text) !== source.contentHash) throw new ExecutionError("material_hash_mismatch");
    }
    await this.transaction(["turns", "agentStates"], "readwrite", async tx => {
      const turn = await result<TurnRecord | undefined>(tx.objectStore("turns").get(state.turnId));
      if (!turn || turn.sessionId !== state.sessionId) throw new ExecutionError("turn_event_identity_mismatch");
      if (turn.status !== "running") throw new ExecutionError("turn_already_terminal");
      const previous = await result<AgentState | undefined>(tx.objectStore("agentStates").get(state.turnId));
      if (previous && (state.requests.length < previous.requests.length || state.tools.length < previous.tools.length)) throw new ExecutionError("agent_state_conflict");
      await result(tx.objectStore("agentStates").put(state));
    }, signal);
  }

  /** Read the latest durable model/tool audit snapshot for one turn. */
  async getAgentState(turnId: string): Promise<AgentState | undefined> {
    return this.transaction(["agentStates"], "readonly", tx => result(tx.objectStore("agentStates").get(turnId)));
  }

  /** Load a conversation's audit snapshots for history and evidence rendering. */
  async listAgentStates(sessionId: string): Promise<AgentState[]> {
    return this.transaction(["agentStates"], "readonly", tx => result(tx.objectStore("agentStates").index("sessionId").getAll(sessionId)));
  }
}
