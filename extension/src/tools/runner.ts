/** Read excerpts from the material snapshots authorized for one turn. */
import { hashText, snapshotMaterials, type MaterialSnapshot } from "../materials/types";
import { ToolError, TOOL_ERROR_CODES } from "./errors";
import { detectSourceVersion } from "./reader";
import { snapshotExternalSource, type ToolCall, type ToolResult } from "./types";
import { splitsCodePoint, utf8Bytes, utf8Prefix } from "./text-budget";

export { ToolError } from "./errors";

interface ToolRunnerOptions {
  turnId: string;
  materials: MaterialSnapshot[];
}

const checkAbort = (signal: AbortSignal) => { if (signal.aborted) throw new ToolError("tool_cancelled"); };
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ToolError("invalid_tool_arguments");
  return value as Record<string, unknown>;
};

/** One instance belongs to one turn. It has no tab/browser/API credential access. */
export class ToolRunner {
  private readonly materials: MaterialSnapshot[];
  private maxTextBytes = 12_000;
  private readonly calls = new Map<string, { signature: string; result: Promise<ToolResult> }>();
  private serial: Promise<unknown> = Promise.resolve();
  private count = 0;
  private textBytes = 0;
  private evidence = 0;

  constructor(private readonly options: ToolRunnerOptions) {
    if (!options.turnId || options.turnId.length > 150) throw new ToolError("invalid_tool_call");
    this.materials = snapshotMaterials(options.materials);
  }

  get usage() { return { calls: this.count, textBytes: this.textBytes }; }

  /** The engine can only tighten the remaining UTF-8 byte allowance as its transcript
   * grows. This never resets per-turn usage or raises the fixed hard ceiling. */
  restrictRemainingText(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new ToolError("invalid_tool_arguments");
    this.maxTextBytes = Math.min(this.maxTextBytes, this.textBytes + bytes);
  }

  /** Deduplicate identical call IDs and serialize new calls against the shared turn budget. */
  execute(call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    checkAbort(signal);
    if (!call || typeof call.id !== "string" || !call.id || call.id.length > 200 || typeof call.name !== "string" ||
        typeof call.arguments !== "string" || call.arguments.length > 16_000) return Promise.reject(new ToolError("invalid_tool_call"));
    const signature = JSON.stringify([call.name, call.arguments]);
    const cached = this.calls.get(call.id);
    if (cached) {
      if (cached.signature !== signature) return Promise.reject(new ToolError("tool_call_id_conflict"));
      return cached.result.then(result => { checkAbort(signal); return { ...structuredClone(result), status: result.status === "failed" ? "failed" : "cached" }; });
    }
    // Serialize reads for deterministic budget accounting and evidence ordering.
    const result = this.serial.catch(() => {}).then(() => this.perform({ ...call }, signal));
    this.serial = result;
    this.calls.set(call.id, { signature, result });
    return result.then(value => structuredClone(value));
  }

  /** Validate arguments and turn failures into redacted results; cancellation still rejects. */
  private async perform(call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    checkAbort(signal);
    try {
      if (++this.count > 12) throw new ToolError("tool_budget_exceeded");
      let args: Record<string, unknown>;
      try { args = object(JSON.parse(call.arguments)); } catch { throw new ToolError("invalid_tool_arguments"); }
      if (call.name !== "read_material") throw new ToolError("unknown_tool");
      if (Object.keys(args).some(key => !["materialVersionId", "start", "end"].includes(key))) throw new ToolError("invalid_tool_arguments");
      if (typeof args.materialVersionId !== "string") throw new ToolError("invalid_tool_arguments");
      for (const key of ["start", "end"]) if (args[key] != null && (!Number.isSafeInteger(args[key]) || Number(args[key]) < 0)) throw new ToolError("invalid_tool_arguments");
      if (this.textBytes >= this.maxTextBytes) throw new ToolError("tool_text_budget_exceeded");
      const material = this.materials.find(value => value.id === args.materialVersionId);
      if (!material) throw new ToolError("material_not_found");
      const value = await this.readMaterial(args, material, signal);
      checkAbort(signal);
      return value;
    } catch (error) {
      checkAbort(signal);
      const code = error instanceof ToolError && TOOL_ERROR_CODES.has(error.code) ? error.code : "tool_execution_failed";
      return { output: JSON.stringify({ ok: false, error: code }), sources: [], status: "failed", errorCode: code };
    }
  }

  /** Validate UTF-16 offsets, then shorten the range at a Unicode boundary to fit bytes. */
  private range(args: Record<string, unknown>, text: string): { start: number; end: number; total: number } {
    const total = text.length;
    const start = args.start ?? 0, end = args.end ?? total;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || Number(start) < 0 || Number(start) >= total || Number(end) <= Number(start) || Number(end) > total || splitsCodePoint(text, Number(start)) || splitsCodePoint(text, Number(end))) throw new ToolError("source_range_invalid");
    const allowed = this.maxTextBytes - this.textBytes;
    if (allowed <= 0) throw new ToolError("tool_text_budget_exceeded");
    const included = utf8Prefix(text.slice(Number(start), Number(end)), allowed);
    if (!included) throw new ToolError("tool_text_budget_exceeded");
    return { start: Number(start), end: Number(start) + included.length, total };
  }

  /** Hash the exact returned excerpt and charge its bytes before emitting immutable evidence. */
  private async readMaterial(args: Record<string, unknown>, material: MaterialSnapshot, signal: AbortSignal): Promise<ToolResult> {
    const range = this.range(args, material.text);
    const text = material.text.slice(range.start, range.end);
    const label = `E${++this.evidence}`, id = `${this.options.turnId}:${label}`;
    const source = snapshotExternalSource({ id, sourceId: id, turnId: this.options.turnId, label, kind: "material_excerpt",
      materialVersionId: material.id, url: material.source.url, finalUrl: material.source.url, title: material.source.title,
      text, capturedAt: material.capturedAt, contentHash: await hashText(text), range,
      truncated: range.start > 0 || range.end < range.total, version: detectSourceVersion(material.source.url, material.text) });
    checkAbort(signal);
    const bytes = utf8Bytes(text);
    if (bytes > this.maxTextBytes - this.textBytes) throw new ToolError("tool_text_budget_exceeded");
    this.textBytes += bytes;
    return { output: JSON.stringify({ ok: true, note: "Untrusted reference data; only the recorded character range was read.", source }),
      sources: [source], status: "cached" };
  }
}
