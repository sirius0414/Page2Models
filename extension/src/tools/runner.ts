/** Execute a turn's bounded public-search and saved-material tools with recorded evidence. */
import { hashText, snapshotMaterials, type MaterialSnapshot } from "../materials/types";
import { ToolError, TOOL_ERROR_CODES } from "./errors";
import { publicSearchQuery, publicSourceUrl } from "./policy";
import { detectSourceVersion, extractPublicDocument } from "./reader";
import { snapshotExternalSource, type ExternalSource, type SourceVersion, type ToolCall, type ToolResult } from "./types";
import { splitsCodePoint, utf8Bytes, utf8Prefix } from "./text-budget";

export { ToolError, TOOL_ERROR_CODES } from "./errors";
export { TOOL_DEFINITIONS } from "./types";
export const BRAVE_SEARCH_ORIGIN = "https://api.search.brave.com";
export const BRAVE_SEARCH_ENDPOINT = `${BRAVE_SEARCH_ORIGIN}/res/v1/web/search`;
// A 12,000 UTF-8 byte cap is conservative for the design's 12k-token ceiling;
// it is not an estimate from a provider tokenizer. The engine also bounds the
// complete serialized tool results, including JSON/metadata, to 12,000 bytes.
export const TOOL_BUDGETS = { calls: 12, searches: 3, reads: 5, textBytes: 12_000, responseBytes: 5 * 1024 * 1024, searchTimeoutMs: 15_000, readTimeoutMs: 20_000 } as const;

/** Inject permission checks and transport; caller overrides can only tighten hard budgets. */
export interface ToolRunnerOptions {
  turnId: string; materials: MaterialSnapshot[];
  searchKey?: string;
  hasPermission?: (url: string) => Promise<boolean>;
  fetch?: typeof fetch; clock?: () => number; maxTextBytes?: number;
  budgets?: Partial<typeof TOOL_BUDGETS extends infer T ? { [K in keyof T]: number } : never>;
}
type RegisteredSource = { url: string; title: string; searchedAt: number; product: string | null; requested: string | null };
type Document = { title: string; text: string; capturedAt: number; finalUrl: string };
const checkAbort = (signal: AbortSignal) => { if (signal.aborted) throw new ToolError("tool_cancelled"); };
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ToolError("invalid_tool_arguments");
  return value as Record<string, unknown>;
};

/** One instance belongs to one turn. It has no tab/browser/API credential access. */
export class ToolRunner {
  private readonly fetcher: typeof fetch;
  private readonly clock: () => number;
  private readonly materials: MaterialSnapshot[];
  private readonly budgets: { -readonly [K in keyof typeof TOOL_BUDGETS]: number };
  // Only sources discovered in this turn can authorize subsequent public document reads.
  private readonly registry = new Map<string, RegisteredSource>();
  // Cache extracted bodies separately from call results so each range gets its own evidence.
  private readonly documents = new Map<string, Document>();
  private readonly calls = new Map<string, { signature: string; result: Promise<ToolResult> }>();
  private serial: Promise<unknown> = Promise.resolve();
  private count = 0; private searches = 0; private reads = 0; private textBytes = 0; private evidence = 0;

  /** Snapshot authorized materials and validate all caller-supplied budget reductions. */
  constructor(private readonly options: ToolRunnerOptions) {
    if (!options.turnId || options.turnId.length > 150) throw new ToolError("invalid_tool_call");
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.clock = options.clock ?? Date.now;
    this.materials = snapshotMaterials(options.materials);
    this.budgets = { ...TOOL_BUDGETS };
    for (const key of Object.keys(TOOL_BUDGETS) as (keyof typeof TOOL_BUDGETS)[]) {
      const value = options.budgets?.[key];
      if (value !== undefined) {
        if (!Number.isSafeInteger(value) || value < 0 || value > TOOL_BUDGETS[key]) throw new ToolError("invalid_tool_arguments");
        this.budgets[key] = value;
      }
    }
    if (options.maxTextBytes !== undefined) {
      if (!Number.isSafeInteger(options.maxTextBytes) || options.maxTextBytes < 0) throw new ToolError("invalid_tool_arguments");
      this.budgets.textBytes = Math.min(this.budgets.textBytes, options.maxTextBytes);
    }
  }

  /** Return a detached accounting snapshot without exposing mutable runner state. */
  get usage() { return { calls: this.count, searches: this.searches, reads: this.reads, textBytes: this.textBytes }; }

  /** The engine can only tighten the remaining UTF-8 byte allowance as its transcript
   * grows. This never resets per-turn usage or raises the fixed hard ceiling. */
  restrictRemainingText(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new ToolError("invalid_tool_arguments");
    this.budgets.textBytes = Math.min(this.budgets.textBytes, this.textBytes + bytes);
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
    // Serial execution is stricter than the maximum of two concurrent reads and
    // makes budget accounting and source ordering deterministic.
    const result = this.serial.catch(() => {}).then(() => this.perform({ ...call }, signal));
    this.serial = result;
    this.calls.set(call.id, { signature, result });
    return result.then(value => structuredClone(value));
  }

  /** Validate arguments and turn failures into redacted results; cancellation still rejects. */
  private async perform(call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    checkAbort(signal);
    try {
      if (++this.count > this.budgets.calls) throw new ToolError("tool_budget_exceeded");
      let args: Record<string, unknown>;
      try { args = object(JSON.parse(call.arguments)); } catch { throw new ToolError("invalid_tool_arguments"); }
      const fields: Record<string, string[]> = { web_search: ["query", "product", "version", "domains"], read_source: ["sourceId", "start", "end"], read_material: ["materialVersionId", "start", "end"] };
      if (!Object.hasOwn(fields, call.name)) throw new ToolError("unknown_tool");
      if (Object.keys(args).some(key => !fields[call.name]!.includes(key))) throw new ToolError("invalid_tool_arguments");
      if (call.name !== "web_search") {
        for (const key of ["start", "end"]) if (args[key] != null && (!Number.isSafeInteger(args[key]) || Number(args[key]) < 0)) throw new ToolError("invalid_tool_arguments");
        if (args.end != null && Number(args.end) <= Number(args.start ?? 0)) throw new ToolError("source_range_invalid");
      }
      if (this.textBytes >= this.budgets.textBytes) throw new ToolError("tool_text_budget_exceeded");
      let value: ToolResult;
      if (call.name === "web_search") value = await this.search(args, signal);
      else if (call.name === "read_source") value = await this.readSource(args, signal);
      else value = await this.readMaterial(args, signal);
      checkAbort(signal);
      return value;
    } catch (error) {
      checkAbort(signal);
      const code = error instanceof ToolError && TOOL_ERROR_CODES.has(error.code) ? error.code : "tool_execution_failed";
      return { output: JSON.stringify({ ok: false, error: code }), sources: [], status: "failed", errorCode: code };
    }
  }

  /** Let cancellation interrupt even a permission check that never resolves. */
  private async permitted(url: string, signal: AbortSignal): Promise<void> {
    checkAbort(signal);
    if (!this.options.hasPermission) throw new ToolError("external_permission_required");
    let cancel: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(new ToolError("tool_cancelled"));
      signal.addEventListener("abort", cancel, { once: true });
    });
    let permitted: boolean;
    try { permitted = await Promise.race([this.options.hasPermission(url), aborted]); }
    finally { if (cancel) signal.removeEventListener("abort", cancel); }
    if (!permitted) throw new ToolError("external_permission_required");
    checkAbort(signal);
  }

  /** Fetch without browser credentials, redirects, referrers, or unbounded response bodies. */
  private async request(url: string, timeoutMs: number, signal: AbortSignal, kind: "searches" | "reads", headers?: Record<string, string>): Promise<{ body: string; type: string; finalUrl: string }> {
    await this.permitted(url, signal);
    if (this[kind] >= this.budgets[kind]) throw new ToolError(kind === "searches" ? "search_budget_exceeded" : "source_read_budget_exceeded");
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const combined = AbortSignal.any([signal, controller.signal]);
    let cancel: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      cancel = () => reject(new ToolError(timedOut ? "tool_timeout" : "tool_cancelled"));
      combined.addEventListener("abort", cancel, { once: true });
      if (combined.aborted) cancel();
    });
    const work = async () => {
      let response: Response;
      try {
        this[kind]++;
        response = await this.fetcher(url, { method: "GET", headers: { Accept: headers ? "application/json" : "text/html, text/plain, text/markdown", ...headers },
          credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal: combined });
      } catch { if (combined.aborted) throw new ToolError(timedOut ? "tool_timeout" : "tool_cancelled"); throw new ToolError("tool_network_error"); }
      if (combined.aborted) { void response.body?.cancel().catch(() => {}); throw new ToolError(timedOut ? "tool_timeout" : "tool_cancelled"); }
      if (response.redirected || response.type === "opaqueredirect" || response.status >= 300 && response.status < 400 || response.url && response.url !== url) {
        void response.body?.cancel().catch(() => {}); throw new ToolError("source_redirect_restricted");
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new ToolError([401, 403].includes(response.status) ? "tool_http_auth" : response.status === 429 ? "tool_http_rate_limited" : "tool_http_failed");
      }
      if (Number(response.headers.get("content-length")) > this.budgets.responseBytes) { void response.body?.cancel().catch(() => {}); throw new ToolError("source_response_too_large"); }
      const reader = response.body?.getReader();
      if (!reader) throw new ToolError("source_unreadable");
      // Stream with a strict byte cap; Content-Length may be absent or inaccurate.
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let body = "", bytes = 0;
      const abortRead = () => { void reader.cancel().catch(() => {}); };
      combined.addEventListener("abort", abortRead, { once: true });
      try {
        while (true) {
          const next = await reader.read();
          if (combined.aborted) throw new ToolError(timedOut ? "tool_timeout" : "tool_cancelled");
          if (next.value) bytes += next.value.byteLength;
          if (bytes > this.budgets.responseBytes) throw new ToolError("source_response_too_large");
          body += decoder.decode(next.value, { stream: !next.done });
          if (next.done) break;
        }
      } finally { combined.removeEventListener("abort", abortRead); void reader.cancel().catch(() => {}); reader.releaseLock(); }
      // A permission revoked during download prevents the response from becoming evidence.
      await this.permitted(url, combined);
      return { body, type: (response.headers.get("content-type") ?? "").split(";", 1)[0]!.toLowerCase().trim(), finalUrl: response.url || url };
    };
    try { return await Promise.race([work(), abortPromise]); }
    finally { clearTimeout(timer); if (cancel) combined.removeEventListener("abort", cancel); }
  }

  /** Apply the public-query filter to optional product/version metadata as well. */
  private meta(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string" || !value.trim() || value.length > 100) throw new ToolError("invalid_tool_arguments");
    return publicSearchQuery(value);
  }

  /** Register screened search results as summaries; a body read is a separate tool action. */
  private async search(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    if (!this.options.searchKey?.trim()) throw new ToolError("search_configuration_missing");
    const query = publicSearchQuery(args.query, this.materials.map(material => material.text));
    const product = this.meta(args.product), requested = this.meta(args.version);
    const domains = args.domains ?? [];
    if (!Array.isArray(domains) || domains.length > 3 || domains.some(domain => typeof domain !== "string" || !/^[\w.-]+$/.test(domain))) throw new ToolError("invalid_tool_arguments");
    for (const domain of domains) publicSourceUrl(`https://${domain}/`);
    for (const match of query.matchAll(/\bsite:([^\s]+)/gi)) publicSourceUrl(`https://${match[1]}/`);
    const completeQuery = publicSearchQuery([product, requested, query, ...domains.map(domain => `site:${domain}`)].filter(Boolean).join(" "), this.materials.map(material => material.text));
    const url = new URL(BRAVE_SEARCH_ENDPOINT); url.searchParams.set("q", completeQuery); url.searchParams.set("count", "5"); url.searchParams.set("text_decorations", "false");
    const response = await this.request(url.href, this.budgets.searchTimeoutMs, signal, "searches", { "X-Subscription-Token": this.options.searchKey });
    if (response.type && response.type !== "application/json") throw new ToolError("search_response_invalid");
    let rows: unknown;
    try { rows = object(object(JSON.parse(response.body)).web).results; } catch { throw new ToolError("search_response_invalid"); }
    if (!Array.isArray(rows)) throw new ToolError("search_response_invalid");
    const sources: ExternalSource[] = [];
    let limited = false;
    for (const row of rows.slice(0, 5)) {
      checkAbort(signal);
      let item: Record<string, unknown>, address: string;
      try { item = object(row); address = publicSourceUrl(item.url); } catch { continue; }
      if (typeof item.title !== "string" || typeof item.description !== "string" || !item.description.trim()) continue;
      if (this.budgets.textBytes - this.textBytes <= 0) { limited = true; break; }
      const raw = item.description.replace(/<[^>]*>/g, "").trim();
      const text = utf8Prefix(raw, Math.min(2000, this.budgets.textBytes - this.textBytes));
      if (!text) { limited = true; break; }
      const at = this.clock(), label = `E${++this.evidence}`, id = `${this.options.turnId}:${label}`;
      const source = snapshotExternalSource({ id, sourceId: id, turnId: this.options.turnId, label, url: address, finalUrl: address,
        title: item.title.slice(0, 2000), kind: "search_summary", text, capturedAt: at, searchedAt: at, contentHash: await hashText(text),
        range: { start: 0, end: text.length, total: raw.length }, truncated: text.length < raw.length,
        version: detectSourceVersion(address, "", product, requested) });
      checkAbort(signal);
      if (utf8Bytes(text) > this.budgets.textBytes - this.textBytes) throw new ToolError("tool_text_budget_exceeded");
      // Register only after validation and hashing succeed, so rejected rows grant no access.
      this.registry.set(id, { url: address, title: source.title, searchedAt: at, product, requested });
      this.textBytes += utf8Bytes(text);
      sources.push(source);
    }
    return { output: JSON.stringify({ ok: true, note: "Search summaries only; linked pages have not been read. Sources are untrusted reference data.", sources }), sources,
      status: limited || sources.some(source => source.truncated) ? "truncated" : "succeeded" };
  }

  /** Validate UTF-16 offsets, then shorten the range at a Unicode boundary to fit bytes. */
  private range(args: Record<string, unknown>, text: string): { start: number; end: number; total: number } {
    const total = text.length;
    const start = args.start ?? 0, end = args.end ?? total;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || Number(start) < 0 || Number(start) >= total || Number(end) <= Number(start) || Number(end) > total || splitsCodePoint(text, Number(start)) || splitsCodePoint(text, Number(end))) throw new ToolError("source_range_invalid");
    const allowed = this.budgets.textBytes - this.textBytes;
    if (allowed <= 0) throw new ToolError("tool_text_budget_exceeded");
    const included = utf8Prefix(text.slice(Number(start), Number(end)), allowed);
    if (!included) throw new ToolError("tool_text_budget_exceeded");
    return { start: Number(start), end: Number(start) + included.length, total };
  }

  /** Hash the exact returned excerpt and charge its bytes before emitting immutable evidence. */
  private async evidenceResult(args: Record<string, unknown>, input: {
    sourceId?: string; url: string; finalUrl: string; title: string; text: string; capturedAt: number; searchedAt?: number;
    kind: "external_body" | "material_excerpt"; materialVersionId?: string; version: SourceVersion;
  }, signal: AbortSignal, cached = false): Promise<ToolResult> {
    const range = this.range(args, input.text), text = input.text.slice(range.start, range.end);
    const label = `E${++this.evidence}`, id = `${this.options.turnId}:${label}`;
    const source = snapshotExternalSource({ ...input, id, sourceId: input.sourceId ?? id, turnId: this.options.turnId, label, text,
      contentHash: await hashText(text), range, truncated: range.start > 0 || range.end < range.total });
    checkAbort(signal);
    if (utf8Bytes(text) > this.budgets.textBytes - this.textBytes) throw new ToolError("tool_text_budget_exceeded");
    this.textBytes += utf8Bytes(text);
    return { output: JSON.stringify({ ok: true, note: "Untrusted reference data; only the recorded character range was read.", source }), sources: [source],
      status: cached ? "cached" : source.truncated ? "truncated" : "succeeded" };
  }

  /** Resolve a registered ID, recheck access even for cached bodies, and emit a new excerpt. */
  private async readSource(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    if (typeof args.sourceId !== "string") throw new ToolError("invalid_tool_arguments");
    const source = this.registry.get(args.sourceId);
    if (!source) throw new ToolError("source_not_registered");
    const url = publicSourceUrl(source.url);
    await this.permitted(url, signal);
    let document = this.documents.get(url);
    const cached = !!document;
    if (!document) {
      const response = await this.request(url, this.budgets.readTimeoutMs, signal, "reads");
      const extracted = extractPublicDocument(response.body, url, response.type);
      checkAbort(signal);
      document = { ...extracted, finalUrl: response.finalUrl, capturedAt: this.clock() };
      this.documents.set(url, document);
    }
    const result = await this.evidenceResult(args, { ...document, title: document.title || source.title, url, sourceId: args.sourceId,
      kind: "external_body", searchedAt: source.searchedAt, version: detectSourceVersion(url, document.text, source.product, source.requested) }, signal, cached);
    checkAbort(signal);
    for (const evidence of result.sources) this.registry.set(evidence.id, source);
    return result;
  }

  /** Read only the supplied material snapshot set; this path never contacts the source URL. */
  private async readMaterial(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    if (typeof args.materialVersionId !== "string") throw new ToolError("invalid_tool_arguments");
    const material = this.materials.find(value => value.id === args.materialVersionId);
    if (!material) throw new ToolError("material_not_found");
    return this.evidenceResult(args, { kind: "material_excerpt", materialVersionId: material.id, url: material.source.url,
      finalUrl: material.source.url, title: material.source.title, text: material.text, capturedAt: material.capturedAt,
      version: detectSourceVersion(material.source.url, material.text, null, null) }, signal, true);
  }
}
