/** Model-facing tool schemas and the closed evidence format saved in turn history. */
import { safeSourceUrl } from "../materials/types";
import { ToolError } from "./errors";
import { publicSourceUrl } from "./policy";
import { utf8Bytes } from "./text-budget";
export { ToolError, TOOL_ERROR_CODES } from "./errors";

export type ToolName = "web_search" | "read_source" | "read_material";
/** Arguments remain serialized until the runner validates the named tool's schema. */
export interface ToolCall { id: string; name: string; arguments: string }
/** Keep requested versions separate from observed evidence and its confidence. */
export interface SourceVersion {
  product: string | null; requested: string | null; detected: string | null;
  evidence: string; confidence: "explicit" | "url" | "unknown"; match: "same" | "different" | "unknown";
}
/** One immutable piece of evidence; labels are scoped to turnId. */
export interface ExternalSource {
  id: string; sourceId: string; turnId: string; label: string;
  url: string; finalUrl: string; title: string;
  kind: "search_summary" | "external_body" | "material_excerpt";
  text: string; capturedAt: number; searchedAt?: number; contentHash: string;
  range: { start: number; end: number; total: number }; truncated: boolean;
  materialVersionId?: string; version: SourceVersion;
}
/** Pair model-visible output with validated evidence for persistence and citation UI. */
export interface ToolResult {
  output: string; sources: ExternalSource[];
  status: "succeeded" | "failed" | "truncated" | "cached"; errorCode?: string;
}
/** Provider-neutral function definition translated by each model adapter. */
export interface ToolDefinition { name: ToolName; description: string; parameters: Record<string, unknown> }
const nullableText = { type: ["string", "null"] };
const nullableOffset = { type: ["integer", "null"], minimum: 0 };
/** Closed schemas advertise IDs and bounded ranges instead of arbitrary browser actions. */
export const TOOL_DEFINITIONS: ToolDefinition[] = [
  { name: "web_search", description: "Search public technical topics. Send product, version and short public topic only, never private text or credentials. Results are search summaries, not read pages.", parameters: {
    type: "object", properties: { query: { type: "string" }, product: nullableText, version: nullableText, domains: { type: "array", items: { type: "string" }, maxItems: 3 } }, required: ["query", "product", "version", "domains"], additionalProperties: false,
  } },
  { name: "read_source", description: "Read a public source registered by web_search in this turn. Only sourceId is accepted, never an arbitrary URL. start/end are character offsets; null uses the bounded default range. Cite the returned evidence label and actual range.", parameters: {
    type: "object", properties: { sourceId: { type: "string" }, start: nullableOffset, end: nullableOffset }, required: ["sourceId", "start", "end"], additionalProperties: false,
  } },
  { name: "read_material", description: "Read a saved authorized materialVersionId from this session. Does not fetch or open a tab. start/end are character offsets; null uses the bounded default range.", parameters: {
    type: "object", properties: { materialVersionId: { type: "string" }, start: nullableOffset, end: nullableOffset }, required: ["materialVersionId", "start", "end"], additionalProperties: false,
  } },
];

/** The frozen session binding selects the search transport for every Think continuation. */
export function thinkTools(connectionRevisionId: string): { tools: ToolDefinition[]; hostedWebSearch?: true } {
  return connectionRevisionId.startsWith("siwc:")
    ? { tools: TOOL_DEFINITIONS.filter(tool => tool.name === "read_material"), hostedWebSearch: true }
    : { tools: TOOL_DEFINITIONS };
}

const str = (value: unknown, max: number, empty = false): value is string => typeof value === "string" && (empty || value.length > 0) && value.length <= max;
const natural = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
/** Project a closed schema: transport/config/credential fields cannot enter history. */
export function snapshotExternalSource(value: ExternalSource): ExternalSource {
  if (!value || !str(value.id, 200) || !str(value.sourceId, 200) || !str(value.turnId, 200) || !/^E[1-9]\d*$/.test(value.label) ||
      !str(value.title, 2000, true) || !["search_summary", "external_body", "material_excerpt"].includes(value.kind) || !str(value.text, 12_000) || utf8Bytes(value.text) > 12_000 ||
      !Number.isFinite(value.capturedAt) || value.capturedAt < 0 || !/^[a-f\d]{64}$/.test(value.contentHash) ||
      !value.range || !natural(value.range.start) || !natural(value.range.end) || !natural(value.range.total) ||
      value.range.end <= value.range.start || value.range.end > value.range.total || value.range.end - value.range.start !== value.text.length ||
      typeof value.truncated !== "boolean" || value.searchedAt !== undefined && (!Number.isFinite(value.searchedAt) || value.searchedAt < 0) ||
      value.materialVersionId !== undefined && !str(value.materialVersionId, 200) ||
      !value.version || [value.version.product, value.version.requested, value.version.detected].some(item => item !== null && !str(item, 100)) ||
      !str(value.version.evidence, 300, true) || !["explicit", "url", "unknown"].includes(value.version.confidence) || !["same", "different", "unknown"].includes(value.version.match)) throw new ToolError("invalid_external_source");
  // Authorized local material may retain source URLs disallowed for public network reads.
  const safeUrl = value.kind === "material_excerpt" ? safeSourceUrl : publicSourceUrl;
  return {
    id: value.id, sourceId: value.sourceId, turnId: value.turnId, label: value.label,
    url: safeUrl(value.url), finalUrl: safeUrl(value.finalUrl), title: value.title, kind: value.kind,
    text: value.text, capturedAt: value.capturedAt, contentHash: value.contentHash,
    range: { start: value.range.start, end: value.range.end, total: value.range.total }, truncated: value.truncated,
    ...(value.searchedAt === undefined ? {} : { searchedAt: value.searchedAt }),
    ...(value.materialVersionId === undefined ? {} : { materialVersionId: value.materialVersionId }),
    version: { product: value.version.product, requested: value.version.requested, detected: value.version.detected,
      evidence: value.version.evidence, confidence: value.version.confidence, match: value.version.match },
  };
}
