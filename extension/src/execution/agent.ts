/** Runs Fast answers and bounded Think continuations with durable evidence before I/O. */
import type { InputMessage } from "../auth/protocol";
import { snapshotProviderTranscript, type ProviderAdapter, type ToolCall } from "../providers/adapter";
import { TOOL_DEFINITIONS, ToolError, TOOL_ERROR_CODES, type ToolResult } from "../tools/types";
import { externalManifest } from "./context";
import { snapshotManifestEntry, type AgentState, type ContextManifestEntry, type ToolRecord } from "./agent-state";
import type { TurnRepository } from "./repository";
import type { ExecuteContext } from "./runner";
import { ExecutionError, turnMode } from "./types";

/** Reject unavailable Think capabilities before the caller starts a tool-enabled turn. */
export function assertThinkAvailable(config: { toolCapability: boolean; searchConfigured: boolean; readPermission: boolean }): void {
  if (!config.toolCapability) throw new ExecutionError("think_tools_unavailable");
  if (!config.searchConfigured) throw new ExecutionError("think_search_unconfigured");
  if (!config.readPermission) throw new ExecutionError("think_read_permission_required");
}

/** Narrow execution boundary: tools may read evidence and share a remaining text budget. */
export interface ReadOnlyToolExecutor {
  execute(call: ToolCall, signal: AbortSignal): Promise<ToolResult>;
  restrictRemainingText?(bytes: number): void;
}

/** One frozen turn, one provider/model, and a bounded application-owned loop.
 * Semantic history is reconstructed separately; this transcript is never replayed
 * as work and cannot execute historical tools when a later turn chooses Fast. */
export async function executeMode(options: {
  repository: TurnRepository;
  context: ExecuteContext;
  adapter: ProviderAdapter;
  messages: InputMessage[];
  toolRunner?: ReadOnlyToolExecutor;
  manifest?: ContextManifestEntry[];
  clock?: () => number;
}): Promise<void> {
  const { repository, context, adapter, toolRunner } = options;
  const { signal, turn } = context;
  const mode = turnMode(turn.mode), now = options.clock ?? Date.now;
  if (mode === "think" && !toolRunner) throw new ExecutionError("think_tools_unavailable");
  const messages = options.messages.map(message => ({ role: message.role, content: message.content }));
  // Context is prepared before a turn ID exists; resolve its placeholder only here.
  const initialManifest = (options.manifest ?? []).map(entry => snapshotManifestEntry({ ...entry,
    turnId: entry.turnId === "__current__" ? turn.id : entry.turnId }));
  let state: AgentState = { turnId: turn.id, sessionId: turn.sessionId, tools: [], sources: [], requests: [] };
  let callsUsed = 0, toolBytes = 0;
  const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;
  const baseChars = messages.reduce((total, message) => total + message.content.length, 0) +
    (mode === "think" ? JSON.stringify(TOOL_DEFINITIONS).length : 0);
  const check = () => { if (signal.aborted) throw new ExecutionError("execution_aborted"); };
  // Every audit write participates in cancellation and must succeed before continuing.
  const persist = async () => {
    check();
    try { await repository.saveAgentState(state, signal); }
    catch { check(); throw new ExecutionError("history_write_failed"); }
    check(); context.onActivity?.();
  };
  for (let requestIndex = 0; ; requestIndex++) {
    check();
    // Six tool-bearing model requests plus one final answer request. The final
    // request still advertises tools so excess calls have an explicit budget
    // failure instead of masquerading as a Fast protocol error.
    if (requestIndex > 6) throw new ExecutionError("agent_round_budget_exceeded");
    const inputChars = baseChars + (state.transcript ? JSON.stringify(state.transcript.items).length : 0);
    if (inputChars > 100_000) throw new ExecutionError("agent_input_budget_exceeded");
    state.requests.push({ index: requestIndex, at: now(), status: "prepared", inputChars,
      sources: [...initialManifest, ...state.sources.map(externalManifest)] });
    await persist();
    const response = await adapter.request({ model: turn.binding.modelId, messages,
      ...(state.transcript ? { transcript: state.transcript } : {}),
      ...(mode === "think" ? { tools: TOOL_DEFINITIONS } : {}), signal, onDelta: context.onDelta });
    check();
    state.transcript = snapshotProviderTranscript(response.transcript);
    state.requests[requestIndex]!.status = "completed";
    await persist();
    if (mode === "fast") {
      if (response.calls.length || state.transcript.pendingCalls.length) throw new ExecutionError("fast_tool_call_received");
      return;
    }
    if (!response.calls.length) {
      if (state.transcript.pendingCalls.length) throw new ExecutionError("unpaired_tool_calls");
      return;
    }
    if (requestIndex >= 6) throw new ExecutionError("agent_round_budget_exceeded");
    if (callsUsed + response.calls.length > 12) throw new ExecutionError("agent_tool_budget_exceeded");
    const results: { callId: string; output: string }[] = [];
    for (const call of response.calls) {
      check(); callsUsed++;
      if (!TOOL_DEFINITIONS.some(tool => tool.name === call.name) || !call.id || call.arguments.length > 32_000) throw new ExecutionError("invalid_tool_call");
      // Repeated call IDs reuse prior results only when their operation is identical.
      const previous = state.tools.find(tool => tool.callId === call.id && tool.output !== undefined);
      if (previous && (previous.name !== call.name || previous.arguments !== call.arguments)) throw new ExecutionError("tool_call_id_conflict");
      const record: ToolRecord = { callId: call.id, name: call.name, arguments: call.arguments, status: "started", startedAt: now() };
      state.tools.push(record);
      await persist();
      let result: ToolResult;
      try {
        const remaining = Math.min(12_000 - toolBytes, 100_000 - baseChars - JSON.stringify(state.transcript.items).length -
          results.reduce((sum, item) => sum + item.output.length, 0));
        // Reserve room for result metadata/JSON escaping; the exact serialized
        // payload is still checked before every continuation request.
        toolRunner!.restrictRemainingText?.(Math.max(0, remaining - 3000));
        result = previous ? { output: previous.output!, status: previous.status === "failed" ? "failed" : "cached", sources: [], ...(previous.errorCode ? { errorCode: previous.errorCode } : {}) } :
          await toolRunner!.execute(call, signal);
      } catch (error) {
        check();
        const errorCode = error instanceof ToolError && TOOL_ERROR_CODES.has(error.code) ? error.code : "tool_execution_failed";
        result = { status: "failed", sources: [], errorCode, output: JSON.stringify({ error: errorCode }) };
      }
      check();
      // Keep the actual result, including failures, before the model sees it.
      // A write failure aborts the entire turn rather than losing provenance.
      Object.assign(record, { status: result.status, finishedAt: now(), output: result.output,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}) });
      for (const source of result.sources) {
        const existing = state.sources.find(item => item.id === source.id);
        if (existing && JSON.stringify(existing) !== JSON.stringify(source)) throw new ExecutionError("history_write_failed");
        if (!existing) state.sources.push(source);
      }
      await persist();
      // UTF-8 bytes conservatively bound token count without assuming a fixed
      // characters-per-token ratio; count the complete JSON result envelope.
      toolBytes += utf8Bytes(result.output);
      if (toolBytes > 12_000) throw new ExecutionError("tool_output_budget_exceeded");
      results.push({ callId: call.id, output: result.output });
    }
    check();
    // Pair all results with their provider-specific calls before another request.
    state.transcript = adapter.appendToolResults(state.transcript, results);
    await persist();
  }
}
