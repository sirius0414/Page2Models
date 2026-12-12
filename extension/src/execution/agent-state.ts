/** Validated audit snapshots linking model requests, tool activity, and supplied evidence. */
import { ExecutionError } from "./types";
import { snapshotExternalSource, TOOL_ERROR_CODES, type ExternalSource } from "../tools/types";
import { snapshotProviderTranscript, type ProviderTranscript } from "../providers/adapter";

/** Identifies the exact source version and text range included in a request. */
export interface ContextManifestEntry {
  turnId: string;
  sourceId: string;
  materialVersionId?: string;
  label: string;
  kind: "page" | "selection" | "image" | "pdf" | "text" | ExternalSource["kind"];
  capturedAt: number;
  contentHash: string;
  range: { start: number; end: number; total: number };
}
/** One model attempt, indexed within the current turn's bounded execution loop. */
export interface ModelRequestRecord {
  index: number;
  at: number;
  /** Prepared is not proof that credentials/permissions allowed a network call. */
  status: "prepared" | "completed";
  inputChars: number;
  sources: ContextManifestEntry[];
}
/** Durable lifecycle evidence for a tool call, including cached and failed results. */
export interface ToolRecord {
  callId: string;
  name: string;
  arguments: string;
  status: "started" | "succeeded" | "failed" | "truncated" | "cached" | "cancelled" | "interrupted";
  startedAt: number;
  finishedAt?: number;
  output?: string;
  errorCode?: string;
}
/** Turn-local audit data; the protocol transcript is distinct from semantic chat history. */
export interface AgentState {
  turnId: string;
  sessionId: string;
  tools: ToolRecord[];
  sources: ExternalSource[];
  requests: ModelRequestRecord[];
  transcript?: ProviderTranscript;
}

const string = (value: unknown, max = 200): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Validate provenance and copy only supported fields into the persisted manifest. */
export function snapshotManifestEntry(value: ContextManifestEntry): ContextManifestEntry {
  if (!value || !string(value.turnId) || !string(value.sourceId) || !string(value.label) ||
      !["page", "selection", "image", "pdf", "text", "search_summary", "external_body", "material_excerpt"].includes(value.kind) ||
      !number(value.capturedAt) || !/^[a-f0-9]{64}$/.test(value.contentHash) ||
      !value.range || ![value.range.start, value.range.end, value.range.total].every(item => Number.isSafeInteger(item) && item >= 0) ||
      value.range.start > value.range.end || value.range.end > value.range.total ||
      value.materialVersionId !== undefined && !string(value.materialVersionId)) throw new ExecutionError("invalid_context_manifest");
  return { turnId: value.turnId, sourceId: value.sourceId, label: value.label, kind: value.kind,
    capturedAt: value.capturedAt, contentHash: value.contentHash,
    range: { start: value.range.start, end: value.range.end, total: value.range.total },
    ...(value.materialVersionId ? { materialVersionId: value.materialVersionId } : {}) };
}

/** No caller configuration or credentials are accepted by the audit schema. */
export function snapshotAgentState(value: AgentState): AgentState {
  if (!value || !string(value.turnId) || !string(value.sessionId) || !Array.isArray(value.tools) || value.tools.length > 12 ||
      !Array.isArray(value.sources) || value.sources.length > 100 || !Array.isArray(value.requests) || value.requests.length > 7) throw new ExecutionError("invalid_agent_state");
  const tools = value.tools.map(item => {
    if (!item || !string(item.callId) || !string(item.name) || typeof item.arguments !== "string" || item.arguments.length > 32_000 ||
        !["started", "succeeded", "failed", "truncated", "cached", "cancelled", "interrupted"].includes(item.status) || !number(item.startedAt) ||
        item.finishedAt !== undefined && !number(item.finishedAt) || item.output !== undefined && (typeof item.output !== "string" || item.output.length > 100_000) ||
        item.errorCode !== undefined && !TOOL_ERROR_CODES.has(item.errorCode) && !["execution_context_lost", "tool_interrupted", "tool_execution_failed"].includes(item.errorCode)) throw new ExecutionError("invalid_tool_record");
    return { callId: item.callId, name: item.name, arguments: item.arguments, status: item.status, startedAt: item.startedAt,
      ...(item.finishedAt !== undefined ? { finishedAt: item.finishedAt } : {}),
      ...(item.output !== undefined ? { output: item.output } : {}), ...(item.errorCode ? { errorCode: item.errorCode } : {}) };
  });
  // Source IDs are unique within the turn; foreign sources cannot become its evidence.
  const sources = value.sources.map(snapshotExternalSource);
  if (sources.some(source => source.turnId !== value.turnId) || new Set(sources.map(source => source.id)).size !== sources.length) throw new ExecutionError("invalid_agent_source");
  const requests = value.requests.map((item, index) => {
    if (!item || item.index !== index || !number(item.at) || item.status !== undefined && !["prepared", "completed"].includes(item.status) ||
        !Number.isSafeInteger(item.inputChars) || item.inputChars < 0 || item.inputChars > 100_000 ||
        !Array.isArray(item.sources) || item.sources.length > 1000) throw new ExecutionError("invalid_context_manifest");
    // Legacy records did not distinguish preparing a request from receiving its
    // terminal response. They cannot establish that the model saw the sources.
    return { index, at: item.at, status: item.status ?? "prepared", inputChars: item.inputChars, sources: item.sources.map(snapshotManifestEntry) };
  });
  return { turnId: value.turnId, sessionId: value.sessionId, tools, sources, requests,
    ...(value.transcript ? { transcript: snapshotProviderTranscript(value.transcript) } : {}) };
}

/** Seal unfinished calls when their owning turn stops, retaining already settled results. */
export function closePendingTools(state: AgentState, status: "failed" | "cancelled" | "interrupted", at: number): AgentState {
  return { ...state, tools: state.tools.map(tool => tool.status === "started" ? {
    ...tool, status, finishedAt: at, errorCode: status === "cancelled" ? "tool_cancelled" : status === "interrupted" ? "execution_context_lost" : "tool_interrupted",
  } : tool) };
}
