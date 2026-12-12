import { abortCheck, object, type Fetcher } from "../auth/protocol";
import { normalizeApiKey, normalizeBaseUrl } from "./connections";

export class ModelListError extends Error {
  constructor(readonly code: "authentication" | "unsupported" | "failed") {
    super(code);
    this.name = "ModelListError";
  }
}

/** Bound the decoded response before parsing providers' optional model metadata. */
async function readModelIds(response: Response, signal: AbortSignal): Promise<string[]> {
  const reader = response.body?.getReader();
  if (!reader) throw new ModelListError("failed");
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "", bytes = 0;
  try {
    abortCheck(signal);
    while (true) {
      const { value, done } = await reader.read();
      abortCheck(signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8_000_000) throw new ModelListError("failed");
      text += decoder.decode(value, { stream: true });
    }
    const rows = object(JSON.parse(text + decoder.decode())).data;
    if (!Array.isArray(rows)) throw new ModelListError("unsupported");
    const ids = new Set<string>();
    for (const row of rows) {
      const { id } = object(row);
      if (typeof id !== "string") continue;
      const modelId = id.trim();
      if (modelId && modelId.length <= 200 && !/\p{Cc}/u.test(modelId)) ids.add(modelId);
      if (ids.size > 10_000) throw new ModelListError("failed");
    }
    return [...ids];
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

/** Called after the user grants host access. Only model IDs leave the transport layer. */
export async function fetchModelIds(baseUrl: string, apiKey: string, signal: AbortSignal, fetcher: Fetcher = fetch): Promise<string[]> {
  try {
    abortCheck(signal);
    const endpoint = `${normalizeBaseUrl(baseUrl)}/models`;
    const response = await fetcher(endpoint, {
      method: "GET", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal,
      headers: { Authorization: `Bearer ${normalizeApiKey(apiKey)}`, Accept: "application/json" },
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) throw new ModelListError("authentication");
      if ([404, 405, 501].includes(response.status)) throw new ModelListError("unsupported");
      throw new ModelListError("failed");
    }
    return await readModelIds(response, signal);
  } catch (error) {
    if (error instanceof ModelListError) throw error;
    throw new ModelListError("failed");
  }
}
