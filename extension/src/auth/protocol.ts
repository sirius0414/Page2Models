/** Shared types and validation for Responses API requests. */
export type Fetcher = typeof fetch;
export type BinaryInput =
  | { type: "input_image"; image_url: string; detail: "auto" }
  | { type: "input_file"; filename: string; file_data: string };
export interface InputMessage {
  role: "user" | "assistant" | "system" | "developer";
  content: string;
  binaries?: BinaryInput[];
}

/** Text-only conversations retain the original wire format. */
export function responseMessage(message: InputMessage) {
  if (!message.binaries?.length) return { role: message.role, content: message.content };
  const binaries = message.binaries.map(part => part.type === "input_image"
    ? { type: part.type, image_url: part.image_url, detail: part.detail }
    : { type: part.type, filename: part.filename, file_data: part.file_data });
  return { role: message.role, content: [{ type: "input_text" as const, text: message.content }, ...binaries] };
}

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
