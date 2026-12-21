/** IndexedDB history with atomic turn transitions and session-scoped evidence storage. */
import { checkAttachmentBudget, ExecutionError, isTerminal, sameBinding, snapshotInput, turnMode, type SessionRecord, type TurnEvent, type TurnInput, type TurnRecord } from "./types";
import { MAX_REQUEST_ATTACHMENT_BYTES, readAttachmentFile, snapshotAttachment, snapshotAttachments, snapshotSharedPages, type AttachmentRef, type SharedPage } from "../materials/attachments";
import { hashText, isAcceptableMaterialScope, matchesPageSelection, snapshotDocumentIdentity, sameMaterialVersion, snapshotMaterial, snapshotMaterials, type CitationRecord, type DraftState, type MaterialSnapshot, type SourceRecord, type StoredMaterial } from "../materials/types";
import { closePendingTools, snapshotAgentState, type AgentState } from "./agent-state";
import { EXECUTION_FAILURE_CODES } from "./failure-codes";
import { isReasoningEffort } from "../providers/reasoning";
import { continuationPages } from "../pages/page-binding";

import { openHistory, historyTransaction, type HistoryChange } from "../storage/history-store";

function snapshotDraft(state: Partial<DraftState>): DraftState {
  const { reasoningEffort } = state;
  if (reasoningEffort !== undefined && !isReasoningEffort(reasoningEffort)) throw new ExecutionError("invalid_draft");
  return {
    text: state.text ?? "", materials: snapshotMaterials(state.materials), mode: turnMode(state.mode),
    ...(state.attachments !== undefined ? { attachments: snapshotAttachments(state.attachments) } : {}),
    ...(state.sharedPages !== undefined ? { sharedPages: snapshotSharedPages(state.sharedPages) } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

async function attachmentBytes(tx: HistoryChange, sessionId: string, ref: AttachmentRef): Promise<string> {
  const stored = await tx.get<{ ref: AttachmentRef; dataUrl: string } | undefined>("attachments", [sessionId, ref.id]);
  if (!stored || JSON.stringify(ref) !== JSON.stringify(stored.ref)) throw new ExecutionError("attachment_not_found");
  return stored.dataUrl;
}

/** Owns history persistence without storing provider configuration or credentials. */
export class TurnRepository {
  private constructor(private readonly db: IDBDatabase, private readonly key: CryptoKey) {
    db.onversionchange = () => db.close();
  }

  /** Open the current schema, adding missing stores while retaining older history. */
  static async open(options: { name?: string; indexedDB?: IDBFactory } = {}): Promise<TurnRepository> {
    const factory = options.indexedDB ?? globalThis.indexedDB;
    if (!factory) throw new ExecutionError("history_unavailable");
    const { db, key } = await openHistory(factory, options.name);
    return new TurnRepository(db, key);
  }

  /** Release this connection so a later page can upgrade or reopen the database. */
  close(): void { this.db.close(); }

  private transaction<T>(work: (tx: HistoryChange) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return historyTransaction(this.db, this.key, work, signal);
  }

  /** Persist a frozen request and all citations together, or return its exact prior submission. */
  async startTurn(raw: TurnInput, now = Date.now()): Promise<{ turn: TurnRecord; created: boolean }> {
    const input = snapshotInput(raw);
    // Hashing is asynchronous and must finish before opening the IndexedDB transaction.
    for (const material of input.materials ?? []) {
      if (await hashText(material.text) !== material.contentHash) throw new ExecutionError("material_hash_mismatch");
      if (!isAcceptableMaterialScope(material)) throw new ExecutionError("material_scope_incomplete");
    }
    return this.transaction(async tx => {
      const supplied = new Map((input.materials ?? []).map(material => [material.id, material]));
      const snapshots: MaterialSnapshot[] = [];
      for (const id of input.materialIds) {
        const stored = await tx.get<StoredMaterial | undefined>("materials", [input.sessionId, id]);
        const incoming = supplied.get(id);
        if (stored && incoming && !sameMaterialVersion(stored, incoming)) throw new ExecutionError("material_version_conflict");
        const snapshot = stored ? snapshotMaterial(stored) : incoming;
        if (!snapshot) throw new ExecutionError("material_not_found");
        if (!isAcceptableMaterialScope(snapshot)) throw new ExecutionError("material_scope_incomplete");
        snapshots.push(snapshot);
      }
      if (!matchesPageSelection(snapshots, input.pageIdentities, input.pageIdentity)) throw new ExecutionError("material_document_mismatch");
      for (const ref of input.attachments ?? []) await attachmentBytes(tx, input.sessionId, ref);
      // Request IDs provide idempotency, but cannot be reused to change frozen input.
      const duplicate = await tx.get<TurnRecord | undefined>("turns", input.requestId, "requestId");
      if (duplicate) {
        if (duplicate.sessionId !== input.sessionId || !sameBinding(duplicate.binding, input.binding) ||
            duplicate.prompt !== input.prompt || turnMode(duplicate.mode) !== turnMode(input.mode) ||
            duplicate.reasoningEffort !== input.reasoningEffort || JSON.stringify(duplicate.materialIds) !== JSON.stringify(input.materialIds) ||
            JSON.stringify(duplicate.pageIdentity) !== JSON.stringify(input.pageIdentity) ||
            JSON.stringify(duplicate.pageIdentities) !== JSON.stringify(input.pageIdentities) ||
            JSON.stringify(duplicate.attachments ?? []) !== JSON.stringify(input.attachments ?? [])) {
          throw new ExecutionError("request_id_conflict");
        }
        return { turn: { ...duplicate, mode: turnMode(duplicate.mode) }, created: false };
      }
      const session = await tx.get<SessionRecord | undefined>("sessions", input.sessionId);
      if (session && !sameBinding(session.binding, input.binding)) throw new ExecutionError("session_binding_mismatch");
      const { materials: _materials, ...savedInput } = input;
      const turn: TurnRecord = {
        id: crypto.randomUUID(), ...savedInput, output: "", status: "queued", eventSeq: 0, createdAt: now, updatedAt: now,
      };
      // Labels follow this turn's attachment order even when stored versions are reused.
      turn.citationIds = snapshots.map((snapshot, index) => {
        tx.put("materials", { ...snapshot, sessionId: input.sessionId } satisfies StoredMaterial);
        const source: SourceRecord = {
          id: snapshot.id, sessionId: input.sessionId, materialVersionId: snapshot.id, source: snapshot.source,
          capturedAt: snapshot.capturedAt, contentHash: snapshot.contentHash, scope: snapshot.scope,
        };
        tx.put("sources", source);
        const citation: CitationRecord = {
          id: `${turn.id}:${index + 1}`, sessionId: input.sessionId, turnId: turn.id,
          materialVersionId: snapshot.id, sourceId: source.id, label: `S${index + 1}`,
          excerpt: snapshot.anchor?.exact ?? snapshot.text,
          ...(snapshot.anchor ? { anchor: snapshot.anchor } : {}),
        };
        tx.add("citations", citation);
        return citation.id;
      });
      tx.put("sessions", session ? { ...session, updatedAt: now } : {
        id: input.sessionId, binding: input.binding, title: input.prompt.slice(0, 72), createdAt: now, updatedAt: now,
      });
      tx.add("turns", turn);
      tx.add("events", {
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
    return this.transaction(async tx => {
      const turn = await tx.get<TurnRecord | undefined>("turns", event.turnId);
      if (!turn || turn.requestId !== event.requestId || turn.sessionId !== event.sessionId) throw new ExecutionError("turn_event_identity_mismatch");
      // Only a matching recorded payload counts as a retry; gaps and rewrites are rejected.
      if (event.eventSeq <= turn.eventSeq) {
        const previous = await tx.get<TurnEvent | undefined>("events", [event.turnId, event.eventSeq]);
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
      tx.put("turns", next);
      if (isTerminal(next.status)) {
        const state = await tx.get<AgentState | undefined>("agentStates", turn.id);
        if (state) {
          // Terminal turn and in-flight tool status commit together. A late
          // fetch cannot leave a spinner running or revive a cancelled turn.
          tx.put("agentStates", closePendingTools(state,
            next.status === "cancelled" ? "cancelled" : next.status === "interrupted" ? "interrupted" : "failed", event.at));
        }
      }
      tx.add("events", saved);
      const session = await tx.get<SessionRecord>("sessions", turn.sessionId);
      tx.put("sessions", { ...session, updatedAt: event.at });
      return next;
    }, options.signal);
  }

  /** Remove a retryable turn and its private rows; optionally move it to an empty draft in the same commit. */
  async deleteIncompleteTurn(sessionId: string, turnId: string, restoredDraft?: DraftState): Promise<void> {
    await this.transaction(async tx => {
      const turn = await tx.get<TurnRecord | undefined>("turns", turnId);
      if (!turn || turn.sessionId !== sessionId || !["failed", "interrupted", "cancelled"].includes(turn.status)) {
        throw new ExecutionError("turn_not_retryable");
      }
      const draft = await tx.get<DraftState | undefined>("drafts", sessionId);
      if (restoredDraft) {
        if (draft?.text.trim() || draft?.materials?.length || draft?.attachments?.length) throw new ExecutionError("draft_in_use");
        for (const ref of turn.attachments ?? []) await attachmentBytes(tx, sessionId, ref);
        tx.put("drafts", { sessionId, ...snapshotDraft({ ...draft, ...restoredDraft, attachments: turn.attachments }) });
      } else if (turn.attachments?.length) {
        const turns = await tx.all<TurnRecord>("turns", sessionId, "sessionId");
        const retained = new Set([...(draft?.attachments ?? []),
          ...turns.filter(other => other.id !== turnId).flatMap(other => other.attachments ?? [])].map(ref => ref.id));
        for (const ref of turn.attachments) if (!retained.has(ref.id)) tx.delete("attachments", [sessionId, ref.id]);
      }
      for (const store of ["events", "citations"] as const) {
        for (const id of await tx.keys(store, "turnId", turnId)) tx.delete(store, id);
      }
      tx.delete("agentStates", turnId);
      tx.delete("turns", turnId);
    });
  }

  /** Recover abandoned work as interrupted without replaying provider calls or tools. */
  async interruptPending(now = Date.now()): Promise<TurnRecord[]> {
    return this.transaction(async tx => {
      const turns = await tx.all<TurnRecord>("turns");
      const recovered = turns.filter(turn => !isTerminal(turn.status)).map(turn => ({
        ...turn, status: "interrupted" as const, eventSeq: turn.eventSeq + 1, updatedAt: now, errorCode: "execution_context_lost",
      }));
      for (const turn of recovered) {
        tx.put("turns", turn);
        const state = await tx.get<AgentState | undefined>("agentStates", turn.id);
        if (state) tx.put("agentStates", closePendingTools(state, "interrupted", now));
        tx.add("events", {
          protocolVersion: 1, requestId: turn.requestId, sessionId: turn.sessionId, turnId: turn.id,
          eventSeq: turn.eventSeq, type: "interrupted", at: now, errorCode: "execution_context_lost",
        } satisfies TurnEvent);
      }
      return recovered;
    });
  }

  /** List the most recently active conversations first. */
  async listSessions(): Promise<SessionRecord[]> {
    return this.transaction(async tx =>
      (await tx.all<SessionRecord>("sessions")).sort((a, b) => b.updatedAt - a.updatedAt));
  }
  /** Drafts with user content can be reopened before their first turn creates a session. */
  async listUnsentDrafts(): Promise<{ id: string; title: string }[]> {
    return this.transaction(async tx => {
      const [draftIds, sessionIds] = await Promise.all([tx.keys("drafts"), tx.keys("sessions")]);
      const sent = new Set(sessionIds);
      const unsent = draftIds.filter((id): id is string => typeof id === "string" && !sent.has(id));
      const drafts = await Promise.all(unsent.map(id => tx.get<Partial<DraftState>>("drafts", id)));
      return drafts.flatMap((draft, i) => {
        const text = draft?.text?.trim();
        return text || draft?.materials?.length || draft?.attachments?.length
          ? [{ id: unsent[i], title: text?.slice(0, 100) || "Unsent draft" }] : [];
      });
    });
  }

  /** Read turns in conversation order, normalizing records created before modes existed. */
  async listTurns(sessionId?: string): Promise<TurnRecord[]> {
    return this.transaction(async tx => {
      return (await tx.all<TurnRecord>("turns", sessionId, sessionId ? "sessionId" : undefined))
        .map(turn => ({ ...turn, mode: turnMode(turn.mode) })).sort((a, b) => a.createdAt - b.createdAt);
    });
  }
  /** Read one materialized turn with the same legacy mode default as listTurns. */
  async getTurn(id: string): Promise<TurnRecord | undefined> {
    return this.transaction(async tx => {
      const turn = await tx.get<TurnRecord | undefined>("turns", id);
      return turn ? { ...turn, mode: turnMode(turn.mode) } : undefined;
    });
  }
  /** Read a turn's audit events in compound-key sequence order. */
  async listEvents(turnId: string): Promise<TurnEvent[]> {
    return this.transaction(tx => tx.all("events", turnId, "turnId"));
  }
  /** Update draft text while preserving attached materials and answer settings. */
  async saveDraft(sessionId: string, text: string): Promise<void> {
    if (typeof text !== "string" || text.length > 100_000 || typeof sessionId !== "string" || !sessionId) throw new ExecutionError("invalid_draft");
    await this.transaction(async tx => {
      const previous = await tx.get<(DraftState & { sessionId: string }) | undefined>("drafts", sessionId);
      tx.put("drafts", { sessionId, ...snapshotDraft({ ...previous, text }) });
    });
  }
  /** Read only draft text for callers that do not need attachment or mode state. */
  async getDraft(sessionId: string): Promise<string> {
    return this.transaction(async tx => (await tx.get<{ text: string } | undefined>("drafts", sessionId))?.text ?? "");
  }

  /** Replace the complete unsent draft after projecting its materials into a safe schema. */
  async saveDraftState(sessionId: string, state: DraftState, signal?: AbortSignal): Promise<void> {
    await this.saveDraftWithAttachments(sessionId, state, [], signal);
  }

  async addAttachmentsToDraft(sessionId: string, state: DraftState, files: File[], source?: SharedPage) {
    const added: Awaited<ReturnType<typeof readAttachmentFile>>[] = [];
    const errors: { name: string; error: unknown }[] = [];
    const existing = state.attachments ?? [];
    let bytes = existing.reduce((total, ref) => total + ref.size, 0);
    for (const file of files) {
      let item: Awaited<ReturnType<typeof readAttachmentFile>>;
      try { item = await readAttachmentFile(file, source); }
      catch (error) { errors.push({ name: file.name, error }); continue; }
      bytes += item.ref.size;
      if (bytes > MAX_REQUEST_ATTACHMENT_BYTES) throw new ExecutionError("attachment_budget_exceeded");
      if (existing.length + added.length >= 100) throw new ExecutionError("invalid_attachment");
      added.push(item);
    }
    const draft = added.length ? await this.saveDraftWithAttachments(sessionId, state, added) : undefined;
    return { draft, errors };
  }

  /** Publish validated file bytes and their owning draft together. */
  private async saveDraftWithAttachments(sessionId: string, state: DraftState, added: Awaited<ReturnType<typeof readAttachmentFile>>[], signal?: AbortSignal): Promise<DraftState> {
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 200 || !state || typeof state.text !== "string" || state.text.length > 100_000) throw new ExecutionError("invalid_draft");
    const draft = snapshotDraft(added.length ? { ...state, attachments: [...(state.attachments ?? []), ...added.map(item => item.ref)] } : state);
    const newIds = new Set(added.map(item => item.ref.id));
    await this.transaction(async tx => {
      const previous = await tx.get<DraftState | undefined>("drafts", sessionId);
      const ids = new Set(draft.attachments?.map(item => item.id));
      for (const { ref, dataUrl } of added) tx.add("attachments", { sessionId, id: ref.id, ref, dataUrl });
      for (const id of ids) {
        if (!newIds.has(id) && !await tx.has("attachments", [sessionId, id])) throw new ExecutionError("attachment_not_found");
      }
      const removed = previous?.attachments?.filter(ref => !ids.has(ref.id)) ?? [];
      if (removed.length) {
        const turns = await tx.all<TurnRecord>("turns", sessionId, "sessionId");
        const used = new Set(turns.flatMap(turn => turn.attachments ?? []).map(ref => ref.id));
        for (const ref of removed) if (!used.has(ref.id)) tx.delete("attachments", [sessionId, ref.id]);
      }
      tx.put("drafts", { sessionId, ...draft });
    }, signal);
    return draft;
  }

  /** Merge the latest destination draft and re-seal any new files under its own session.
   * HistoryChange retries the entire merge on concurrent edits. The original draft stays intact. */
  async continueDraft(sourceSessionId: string, sessionId: string, source: DraftState, page?: SharedPage): Promise<void> {
    if (!sourceSessionId || !sessionId || sessionId === sourceSessionId || sessionId.length > 200) throw new ExecutionError("invalid_draft");
    const incoming = snapshotDraft(source);
    const current = page && snapshotSharedPages([page])[0];
    await this.transaction(async tx => {
      const target = await this.readDraft(tx, sessionId);
      const materials = [...new Map([...target.materials, ...incoming.materials].map(item => [item.id, item])).values()];
      const hasQuestion = !!incoming.text.trim() || !!incoming.materials.length || !!incoming.attachments?.length;
      let text = target.text;
      if (!text.trim()) text = incoming.text;
      else if (incoming.text.trim() && text !== incoming.text && !text.endsWith("\n\n" + incoming.text)) text += "\n\n" + incoming.text;
      if (text.length > 100_000) throw new ExecutionError("invalid_draft");

      const attachments = [...(target.attachments ?? [])];
      const copies: { original: AttachmentRef; ref: AttachmentRef }[] = [];
      for (const original of incoming.attachments ?? []) {
        if (attachments.some(file => file.contentHash === original.contentHash && file.name === original.name &&
            JSON.stringify(file.source) === JSON.stringify(original.source))) continue;
        const ref = { ...original, id: crypto.randomUUID() };
        copies.push({ original, ref });
        attachments.push(ref);
      }
      const merged = snapshotDraft({
        ...target, text, materials, attachments, sharedPages: continuationPages(target.sharedPages, current),
        ...(hasQuestion ? { mode: incoming.mode, reasoningEffort: incoming.reasoningEffort } : {}),
      });
      if (copies.length) {
        const turns = await tx.all<TurnRecord>("turns", sessionId, "sessionId");
        checkAttachmentBudget(turns, attachments);
        const originalDraft = await tx.get<DraftState | undefined>("drafts", sourceSessionId);
        for (const { original, ref } of copies) {
          if (!originalDraft?.attachments?.some(file => file.id === original.id)) throw new ExecutionError("attachment_not_found");
          const dataUrl = await attachmentBytes(tx, sourceSessionId, original);
          tx.add("attachments", { sessionId, id: ref.id, ref, dataUrl });
        }
      }
      for (const ref of target.attachments ?? []) {
        if (!await tx.has("attachments", [sessionId, ref.id])) throw new ExecutionError("attachment_not_found");
      }
      tx.put("drafts", { sessionId, ...merged });
    });
  }

  private async readDraft(tx: HistoryChange, sessionId: string): Promise<DraftState> {
    const draft = await tx.get<Partial<DraftState> | undefined>("drafts", sessionId);
    const state = snapshotDraft(draft ?? {});
    if (state.sharedPages === undefined) {
      const pages = await this.historicalSharedPages(tx, sessionId);
      if (pages) state.sharedPages = pages;
    }
    return state;
  }

  /** Restore a complete draft after an optional application-level write queue settles. */
  async getDraftState(sessionId: string, afterWrites?: Promise<void>): Promise<DraftState> {
    // A queued application write may not yet have opened its IDB transaction.
    // Await the captured queue before creating this readonly transaction.
    if (afterWrites) await afterWrites;
    return this.transaction(tx => this.readDraft(tx, sessionId));
  }

  /** Derive previous versions' shared pages from committed turns, choosing the newest snapshot per URL. */
  private async historicalSharedPages(tx: HistoryChange, sessionId: string): Promise<SharedPage[] | undefined> {
    const turns = (await tx.all<TurnRecord>("turns", sessionId, "sessionId")).sort((a, b) => a.createdAt - b.createdAt);
    if (!turns.length) return undefined;
    const pages = new Map<string, SharedPage>();
    for (const turn of turns) {
      if (turn.pageIdentities !== undefined) pages.clear();
      for (const id of turn.materialIds) {
        const material = await tx.get<StoredMaterial | undefined>("materials", [sessionId, id]);
        if (!material || material.kind !== "page") continue;
        pages.set(material.source.url, { identity: snapshotDocumentIdentity(material.source), title: material.source.title, snapshotId: id });
      }
    }
    return pages.size || turns.at(-1)?.pageIdentities !== undefined ? [...pages.values()] : undefined;
  }

  async getSharedPages(sessionId: string): Promise<SharedPage[] | undefined> {
    return this.transaction(async tx => {
      const draft = await tx.get<DraftState | undefined>("drafts", sessionId);
      return draft?.sharedPages !== undefined ? snapshotSharedPages(draft.sharedPages) : this.historicalSharedPages(tx, sessionId);
    });
  }

  async addAttachment(sessionId: string, file: File, source?: SharedPage): Promise<AttachmentRef> {
    if (!sessionId || sessionId.length > 200) throw new ExecutionError("invalid_draft");
    const { ref, dataUrl } = await readAttachmentFile(file, source);
    await this.transaction(async tx => { tx.add("attachments", { sessionId, id: ref.id, ref, dataUrl }); });
    return ref;
  }

  async getAttachmentDataUrl(sessionId: string, raw: AttachmentRef): Promise<string> {
    const ref = snapshotAttachment(raw);
    return this.transaction(tx => attachmentBytes(tx, sessionId, ref));
  }

  /** Drop an abandoned picker result; a committed draft or historical turn owns its bytes. */
  async releaseAttachment(sessionId: string, id: string): Promise<void> {
    await this.transaction(async tx => {
      const draft = await tx.get<DraftState | undefined>("drafts", sessionId);
      if (draft?.attachments?.some(ref => ref.id === id)) return;
      const turns = await tx.all<TurnRecord>("turns", sessionId, "sessionId");
      if (!turns.some(turn => turn.attachments?.some(ref => ref.id === id))) tx.delete("attachments", [sessionId, id]);
    });
  }

  /** List sent material versions belonging to one session; drafts remain separate. */
  async listMaterials(sessionId: string): Promise<StoredMaterial[]> {
    return this.transaction(tx => tx.all("materials", sessionId, "sessionId"));
  }

  /** Reuse immutable stored metadata, including first-capture time, within this session. */
  async canonicalizeMaterials(sessionId: string, raw: MaterialSnapshot[]): Promise<MaterialSnapshot[]> {
    const incoming = snapshotMaterials(raw);
    return this.transaction(async tx => {
      const canonical: MaterialSnapshot[] = [];
      for (const material of incoming) {
        const stored = await tx.get<StoredMaterial | undefined>("materials", [sessionId, material.id]);
        if (stored && !sameMaterialVersion(stored, material)) throw new ExecutionError("material_version_conflict");
        canonical.push(stored ? snapshotMaterial(stored) : material);
      }
      return canonical;
    });
  }

  /** Resolve versions in requested order, refusing missing or cross-session references. */
  async getMaterials(sessionId: string, ids: string[]): Promise<MaterialSnapshot[]> {
    return this.transaction(async tx => {
      const materials: MaterialSnapshot[] = [];
      for (const id of ids) {
        const value = await tx.get<StoredMaterial | undefined>("materials", [sessionId, id]);
        if (!value || value.sessionId !== sessionId) throw new ExecutionError("material_not_found");
        materials.push(snapshotMaterial(value));
      }
      return materials;
    });
  }

  /** Return the recorded source labels and excerpts associated with one turn. */
  async listCitations(turnId: string): Promise<CitationRecord[]> {
    return this.transaction(tx => tx.all("citations", turnId, "turnId"));
  }

  /** Read source metadata for all material versions recorded in a conversation. */
  async listSources(sessionId: string): Promise<SourceRecord[]> {
    return this.transaction(tx => tx.all("sources", sessionId, "sessionId"));
  }

  /** Save validated evidence only while its turn is running, with monotonically growing logs. */
  async saveAgentState(raw: AgentState, signal?: AbortSignal): Promise<void> {
    const state = snapshotAgentState(raw);
    for (const source of state.sources) {
      if (await hashText(source.text) !== source.contentHash) throw new ExecutionError("material_hash_mismatch");
    }
    await this.transaction(async tx => {
      const turn = await tx.get<TurnRecord | undefined>("turns", state.turnId);
      if (!turn || turn.sessionId !== state.sessionId) throw new ExecutionError("turn_event_identity_mismatch");
      if (turn.status !== "running") throw new ExecutionError("turn_already_terminal");
      const previous = await tx.get<AgentState | undefined>("agentStates", state.turnId);
      if (previous && (state.requests.length < previous.requests.length || state.tools.length < previous.tools.length)) throw new ExecutionError("agent_state_conflict");
      tx.put("agentStates", state);
    }, signal);
  }

  /** Read the latest durable model/tool audit snapshot for one turn. */
  async getAgentState(turnId: string): Promise<AgentState | undefined> {
    return this.transaction(tx => tx.get<AgentState | undefined>("agentStates", turnId));
  }

  /** Load a conversation's audit snapshots for history and evidence rendering. */
  async listAgentStates(sessionId: string): Promise<AgentState[]> {
    return this.transaction(tx => tx.all("agentStates", sessionId, "sessionId"));
  }
}
