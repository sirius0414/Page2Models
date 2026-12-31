import { CredentialVault } from "../auth/credential-vault";
import { ProtocolError } from "../auth/protocol";
import { snapshotSharedPages } from "../materials/attachments";
import { MaterialError, type DraftState } from "../materials/types";
import { sameDocument } from "../pages/policy";
import { createProviderAdapter } from "../providers/adapter";
import { ConnectionStore, connectionEndpoint, isReadOnlyConnection, snapshotConnectionRevision, type ConnectionRevision } from "../providers/connections";
import { ToolRunner } from "../tools/runner";
import { executeMode } from "./agent";
import type { ExecutionChangedEvent, StartWorkerTurnInput } from "./bridge";
import { prepareContext } from "./context";
import { ExecutionOwner } from "./owner";
import { TurnRepository } from "./repository";
import { TaskRunner } from "./runner";
import { ExecutionError, snapshotInput } from "./types";

/** Only application-defined failure categories may cross the runtime boundary. */
export function executionErrorCode(error: unknown): string {
  return error instanceof ExecutionError || error instanceof ProtocolError || error instanceof MaterialError ? error.code : "execution_failed";
}

function snapshotRequest(raw: unknown) {
  const payload = raw as StartWorkerTurnInput;
  if (!payload || !Array.isArray(payload.materials) || (payload.mode !== "fast" && payload.mode !== "think")) throw new ExecutionError("invalid_turn_input");
  const connection = snapshotConnectionRevision(payload.connection, { stored: true });
  if (connection.deleted) throw new ExecutionError("connection_unavailable");
  if (isReadOnlyConnection(connection)) throw new ExecutionError("legacy_connection_read_only");
  if (payload.mode === "think" && (connection.protocol !== "responses" || !connection.toolsEnabled)) throw new ExecutionError("think_tools_unavailable");
  const input = snapshotInput({
    requestId: payload.requestId, sessionId: payload.sessionId, prompt: payload.prompt, mode: payload.mode,
    reasoningEffort: payload.reasoningEffort, materials: payload.materials, attachments: payload.attachments, pageIdentities: payload.pageIdentities,
    binding: { connectionRevisionId: connection.id, modelId: connection.modelId, accountRegistrationId: connection.accountRegistrationId },
  });
  return { connection, input, sharedPages: snapshotSharedPages(payload.sharedPages === undefined ? [] : payload.sharedPages) };
}

interface Engine { repository: TurnRepository; owner: ExecutionOwner; runner: TaskRunner }
interface Submission {
  requestId: string;
  fingerprint: string;
  cancelled: boolean;
  started: Promise<DraftState>;
  resolveStart: (draft: DraftState) => void;
  rejectStart: (error: unknown) => void;
  turnId?: string;
}

/** Owns one worker lifetime. Opening the panel or installing listeners never acquires the execution lock. */
export function createExecutionWorker(api: typeof chrome) {
  let ready: Promise<Engine> | undefined;
  let disposed = false;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const submissions = new Map<string, Submission>();
  const connections = new ConnectionStore({ area: api.storage.local });

  function broadcast(event: ExecutionChangedEvent) {
    void api.runtime.sendMessage(event).catch(() => {});
  }
  function updateKeepalive(busy: boolean) {
    if (!busy || disposed) {
      clearInterval(keepalive);
      keepalive = undefined;
    } else if (keepalive === undefined) {
      keepalive = setInterval(() => { void api.storage?.session?.get?.("__p2m_keepalive__").catch(() => {}); }, 20_000);
      keepalive.unref?.();
    }
  }
  async function initialize(): Promise<Engine> {
    const repository = await TurnRepository.open();
    let owner: ExecutionOwner | null = null;
    try {
      owner = await ExecutionOwner.acquire().catch(() => null);
      if (!owner) throw new ExecutionError("execution_owner_lost");
      const runner: TaskRunner = new TaskRunner({ repository, owner, onChange(turn) {
        const submission = submissions.get(turn.sessionId);
        if (submission) submission.turnId = turn.id;
        broadcast({ channel: "page2models.execution.changed", type: "turn_changed", sessionId: turn.sessionId, turn, runningSessionIds: runner.runningSessionIds() });
      } });
      await runner.recover();
      return { repository, owner, runner };
    } catch (error) {
      repository.close();
      await owner?.release();
      throw error;
    }
  }
  function ensureReady() {
    if (disposed) throw new ExecutionError("execution_owner_lost");
    return ready ??= initialize().catch(error => { ready = undefined; throw error; });
  }
  async function credential(connection: ConnectionRevision): Promise<string> {
    // Match the complete immutable revision before releasing its key. A stale panel
    // must never reuse the same connection ID with another route, protocol or capability.
    const saved = (await connections.list()).find(item => item.id === connection.id);
    if (!saved || saved.deleted || JSON.stringify(saved) !== JSON.stringify(connection)) throw new ExecutionError("connection_unavailable");
    const vault = new CredentialVault(() => ({ local: api.storage.local, session: api.storage.session }));
    try {
      await vault.open();
      const key = vault.get<string>(`api:${connection.id}`);
      if (typeof key !== "string" || !key) throw new ExecutionError("api_key_required");
      const endpoint = new URL(connectionEndpoint(connection));
      if (!await api.permissions.contains({ origins: [`${endpoint.protocol}//${endpoint.hostname}/*`] })) throw new ExecutionError("api_permission_required");
      return key;
    } finally { vault.dispose(); }
  }

  async function execute({ repository, runner }: Engine, request: ReturnType<typeof snapshotRequest>, submission: Submission) {
    const { connection, input, sharedPages } = request;
    const { sessionId, mode, reasoningEffort } = input;
    const channel = "page2models.execution.changed";
    try {
      await credential(connection);
      const prepared = await prepareContext(repository, input);
      const nextDraft: DraftState = {
        text: "", materials: [], attachments: [], mode, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        sharedPages: sharedPages.map(page => {
          const snapshot = prepared.materials.find(item => item.kind === "page" && sameDocument(item.source, page.identity));
          return snapshot ? { ...page, snapshotId: snapshot.id } : page;
        }),
      };
      if (disposed || submission.cancelled) throw new ExecutionError("execution_aborted");
      let draftSaved = false;
      const completion = runner.run({ ...input, materialIds: prepared.materials.map(item => item.id), materials: prepared.materials }, async context => {
        context.signal.throwIfAborted();
        try { await repository.saveDraftState(sessionId, nextDraft, context.signal); }
        catch { throw new ExecutionError("history_write_failed"); }
        draftSaved = true;
        broadcast({ channel, type: "draft_cleared", sessionId, nextDraft, runningSessionIds: runner.runningSessionIds() });
        submission.resolveStart(nextDraft);
        context.signal.throwIfAborted();
        const adapter = createProviderAdapter({ protocol: connection.protocol, baseUrl: connection.baseUrl,
          chatVersion: connection.chatVersion, stream: connection.stream, getCredential: () => credential(connection) });
        let toolRunner: ToolRunner | undefined;
        if (mode === "think") {
          const completed = (await repository.listTurns(sessionId)).filter(turn => turn.status === "completed");
          const ids = [...new Set([...completed.flatMap(turn => turn.materialIds), ...prepared.materials.map(item => item.id)])];
          toolRunner = new ToolRunner({ turnId: context.turn.id, materials: await repository.getMaterials(sessionId, ids) });
        }
        context.signal.throwIfAborted();
        await executeMode({ repository, context, adapter, messages: prepared.messages, manifest: prepared.manifest, toolRunner });
      });
      updateKeepalive(runner.busy);
      const result = await completion;
      broadcast({ channel, type: "turn_finished", sessionId, turnId: result.id, status: result.status, errorCode: result.errorCode, runningSessionIds: runner.runningSessionIds() });
      if (!draftSaved) {
        // A replay of a committed turn skips its executor. Preserve any newer draft on retry.
        if (result.status === "completed") submission.resolveStart(await repository.getDraftState(sessionId));
        else submission.rejectStart(new ExecutionError(result.errorCode ?? "execution_aborted"));
      }
    } catch (error) {
      submission.rejectStart(error);
      if (submission.turnId) broadcast({ channel, type: "turn_finished", sessionId, turnId: submission.turnId,
        status: "failed", errorCode: executionErrorCode(error), runningSessionIds: runner.runningSessionIds() });
    } finally {
      submissions.delete(sessionId);
      updateKeepalive(runner.busy);
    }
  }

  /** Coalesce retries during context preparation and draft persistence as well as during streaming. */
  async function start(engine: Engine, raw: unknown) {
    const request = snapshotRequest(raw);
    const { sessionId, requestId } = request.input;
    const fingerprint = JSON.stringify(request);
    let submission = submissions.get(sessionId);
    for (const active of submissions.values()) {
      if (active.requestId === requestId && active.fingerprint !== fingerprint) throw new ExecutionError("request_id_conflict");
    }
    if (submission) {
      if (submission.requestId !== requestId) throw new ExecutionError("execution_busy");
    } else {
      let resolveStart!: Submission["resolveStart"], rejectStart!: Submission["rejectStart"];
      const started = new Promise<DraftState>((resolve, reject) => { resolveStart = resolve; rejectStart = reject; });
      submission = { requestId, fingerprint, started, resolveStart, rejectStart, cancelled: false };
      submissions.set(sessionId, submission);
      void execute(engine, request, submission);
    }
    const nextDraft = await submission.started;
    return { started: true, runningSessionIds: engine.runner.runningSessionIds(), nextDraft };
  }

  async function dispose() {
    disposed = true;
    updateKeepalive(false);
    const engine = await ready?.catch(() => undefined);
    if (!engine) return;
    await engine.runner.dispose();
    await Promise.allSettled([...submissions.values()].map(item => item.started));
    engine.repository.close();
    await engine.owner.release();
  }
  async function handle(message: Record<string, unknown>) {
    if (message.type === "dispose") return dispose();
    if (!["status", "run_turn", "cancel_turn"].includes(String(message.type))) throw new ExecutionError("page_invalid_message");
    const engine = await ensureReady();
    if (disposed) throw new ExecutionError("execution_owner_lost");
    const { runner } = engine;
    switch (message.type) {
      case "status": return { ready: true, runningSessionIds: runner.runningSessionIds() };
      case "run_turn": return start(engine, message.payload ?? message);
      case "cancel_turn": {
        const { sessionId } = message;
        if (sessionId !== undefined && (typeof sessionId !== "string" || !sessionId.length || sessionId.length > 200)) throw new ExecutionError("page_invalid_message");
        for (const [id, submission] of submissions) if (sessionId === undefined || sessionId === id) submission.cancelled = true;
        runner.cancel(sessionId);
        const runningSessionIds = runner.runningSessionIds();
        broadcast({ channel: "page2models.execution.changed", type: "running_changed", runningSessionIds });
        return { runningSessionIds };
      }
    }
  }
  return { handle, dispose };
}
