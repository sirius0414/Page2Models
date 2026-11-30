/** Shared types and validation for Responses API requests. */
export type Fetcher = typeof fetch;
export interface InputMessage { role: "user" | "assistant" | "system" | "developer"; content: string }

/** Only locally classified codes may cross the provider boundary. */
export class ProtocolError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, status?: number) {
    super(code); this.name = "ProtocolError"; this.code = code; this.status = status;
  }
}

/** Treat malformed or non-object JSON values as an empty record for explicit field validation. */
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}
/** Normalize cancellation without exposing a caller-supplied abort reason. */
export function abortCheck(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ProtocolError("request_cancelled");
}
