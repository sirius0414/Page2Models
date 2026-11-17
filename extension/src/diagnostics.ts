/** Bounded, memory-only lifecycle evidence suitable for a redacted diagnostic export. */
/** Timestamped stage outcome; codes contain machine identifiers rather than user or provider payloads. */
export interface Diagnostic { at: string; stage: string; result: string; code?: string }
// Diagnostics describe stages only; never accept provider bodies or credential objects.
const stages = new Set(["owner", "recovery", "authorization", "models", "refresh", "inference", "revocation", "storage", "lifecycle"]);
/** Retain a short recent history and return defensive copies to callers. */
export class Diagnostics {
  #records: Diagnostic[] = [];
  /** Ignore unknown stages, redact malformed codes, and evict the oldest record above the size cap. */
  record(stage: string, result: "pass" | "fail" | "info", code?: string): void {
    if (!stages.has(stage)) return;
    this.#records.push({ at: new Date().toISOString(), stage, result, ...(code ? { code: /^[a-z0-9_.-]{1,80}$/.test(code) ? code : "redacted" } : {}) });
    if (this.#records.length > 200) this.#records.shift();
  }
  /** Copy records so UI consumers cannot mutate the internal log. */
  records(): Diagnostic[] { return this.#records.map(record => ({ ...record })); }
  /** Include build and evidence labels without claiming official support or live service verification. */
  export(): string {
    return JSON.stringify({ version: "0.2.0", evidence: "interactive_development_session", officialSupport: "not_established_for_browser_only_flow", records: this.records() }, null, 2);
  }
}
