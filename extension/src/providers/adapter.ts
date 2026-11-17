/** Normalizes SIWC, Responses, and Chat Completions into validated text/tool continuation turns. */

import { abortCheck, object, ProtocolError, providerErrorCode, RESOURCE, type Fetcher, type InputMessage } from "../auth/protocol";
import { connectionEndpoint, type ProviderProtocol } from "./connections";

/** Provider call identity with bounded, object-shaped JSON arguments preserved for replay checks. */
export interface ToolCall { id: string; name: string; arguments: string }
/** Function schema advertised to the provider for the current request. */
export interface ToolDefinition { name: string; description: string; parameters: Record<string, unknown> }
type OutputContent = { type: "output_text"; text: string; annotations: [] } | { type: "refusal"; refusal: string };
/** Closed set of provider continuation records that may cross the persistence boundary. */
export type TranscriptItem =
  | { type: "message"; role: "assistant"; content: OutputContent[]; id?: string; status?: "completed"; phase?: "commentary" | "final_answer" }
  | { type: "function_call"; call_id: string; name: string; arguments: string; id?: string; namespace?: string }
  | { type: "function_call_output"; call_id: string; output: string }
  | { type: "reasoning"; id: string; summary: { type: "summary_text"; text: string }[]; encrypted_content?: string }
  | { type: "chat_message"; role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { type: "chat_message"; role: "tool"; tool_call_id: string; content: string };
/** Protocol-bound history; pending calls must exactly match unresolved calls in its items. */
export interface ProviderTranscript { protocol: ProviderProtocol; items: TranscriptItem[]; pendingCalls: ToolCall[] }
/** A single model turn with optional paired continuation history and incremental text delivery. */
export interface ProviderRequest {
  model: string; messages: InputMessage[]; transcript?: ProviderTranscript; tools?: ToolDefinition[];
  signal: AbortSignal; onDelta: (text: string) => void | Promise<void>;
}
/** Common turn/continuation API used by the execution engine regardless of wire protocol. */
export interface ProviderAdapter {
  request(request: ProviderRequest): Promise<{ calls: ToolCall[]; transcript: ProviderTranscript }>;
  appendToolResults(transcript: ProviderTranscript, results: { callId: string; output: string }[]): ProviderTranscript;
}
const NAMESPACE = "page2models";
const MAX_TRANSCRIPT = 2_000_000;
const isString = (value: unknown, max = MAX_TRANSCRIPT, empty = true): value is string => typeof value === "string" && value.length <= max && (empty || !!value.length);
/** Enforce field size/type bounds before copying data into a transcript. */
function requiredString(value: unknown, max = MAX_TRANSCRIPT, empty = false): string {
  if (!isString(value, max, empty)) throw new ProtocolError("invalid_provider_transcript");
  return value;
}
/** Validate a complete tool call without interpreting or executing its JSON arguments. */
function callSnapshot(raw: unknown): ToolCall {
  const value = object(raw);
  const call = { id: requiredString(value.id, 200), name: requiredString(value.name, 200), arguments: requiredString(value.arguments, 32_000, true) };
  try { const args = JSON.parse(call.arguments); if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error(); }
  catch { throw new ProtocolError("invalid_tool_arguments"); }
  return call;
}

/** Rebuild supported output records field by field, discarding incidental provider metadata. */
function snapshotItem(raw: unknown): TranscriptItem {
  const value = object(raw);
  const id = value.id === undefined ? {} : { id: requiredString(value.id, 200) };
  if (value.type === "function_call") {
    if (value.status !== undefined && value.status !== "completed") throw new ProtocolError("invalid_tool_call");
    const call = callSnapshot({ id: value.call_id, name: value.name, arguments: value.arguments });
    return { type: "function_call", call_id: call.id, name: call.name, arguments: call.arguments, ...id,
      ...(value.namespace !== undefined ? { namespace: requiredString(value.namespace, 200) } : {}) };
  }
  if (value.type === "function_call_output") return { type: "function_call_output", call_id: requiredString(value.call_id, 200), output: requiredString(value.output, MAX_TRANSCRIPT, true) };
  if (value.type === "reasoning") {
    if (!Array.isArray(value.summary) || value.summary.length > 100) throw new ProtocolError("invalid_provider_transcript");
    return { type: "reasoning", id: requiredString(value.id, 200), summary: value.summary.map(part => {
      const item = object(part);
      if (item.type !== "summary_text") throw new ProtocolError("invalid_provider_transcript");
      return { type: "summary_text", text: requiredString(item.text, MAX_TRANSCRIPT, true) };
    }), ...(value.encrypted_content !== undefined && value.encrypted_content !== null ? { encrypted_content: requiredString(value.encrypted_content) } : {}) };
  }
  if (value.type === "message" && value.role === "assistant") {
    if (!Array.isArray(value.content) || value.content.length > 100 || value.status !== undefined && value.status !== "completed") throw new ProtocolError("invalid_provider_transcript");
    const content: OutputContent[] = value.content.map(part => {
      const item = object(part);
      if (item.type === "output_text") return { type: "output_text", text: requiredString(item.text, MAX_TRANSCRIPT, true), annotations: [] };
      if (item.type === "refusal") return { type: "refusal", refusal: requiredString(item.refusal, MAX_TRANSCRIPT, true) };
      throw new ProtocolError("unsupported_provider_output");
    });
    return { type: "message", role: "assistant", content, ...id, ...(value.status ? { status: "completed" } : {}),
      ...(value.phase === "commentary" || value.phase === "final_answer" ? { phase: value.phase } : {}) };
  }
  if (value.type === "chat_message" && value.role === "tool") return { type: "chat_message", role: "tool", tool_call_id: requiredString(value.tool_call_id, 200), content: requiredString(value.content, MAX_TRANSCRIPT, true) };
  if (value.type === "chat_message" && value.role === "assistant") {
    if (value.content !== null && !isString(value.content)) throw new ProtocolError("invalid_provider_transcript");
    if (value.tool_calls !== undefined && (!Array.isArray(value.tool_calls) || value.tool_calls.length > 12)) throw new ProtocolError("invalid_provider_transcript");
    return { type: "chat_message", role: "assistant", content: value.content as string | null,
      ...(Array.isArray(value.tool_calls) ? { tool_calls: value.tool_calls.map(raw => {
        const item = object(raw), fn = object(item.function);
        if (item.type !== "function") throw new ProtocolError("unsupported_provider_output");
        const call = callSnapshot({ id: item.id, name: fn.name, arguments: fn.arguments });
        return { id: call.id, type: "function" as const, function: { name: call.name, arguments: call.arguments } };
      }) } : {}) };
  }
  throw new ProtocolError("unsupported_provider_output");
}

/** Closed persistence projection: credentials, HTTP headers and incidental fields never survive. */
export function snapshotProviderTranscript(raw: ProviderTranscript): ProviderTranscript {
  if (!raw || !["siwc", "responses", "chat-completions"].includes(raw.protocol) || !Array.isArray(raw.items) || raw.items.length > 300 ||
      !Array.isArray(raw.pendingCalls) || raw.pendingCalls.length > 12) throw new ProtocolError("invalid_provider_transcript");
  const transcript = { protocol: raw.protocol, items: raw.items.map(snapshotItem), pendingCalls: raw.pendingCalls.map(callSnapshot) };
  if (transcript.items.some(item => (raw.protocol === "chat-completions") !== (item.type === "chat_message")) ||
      new Set(transcript.pendingCalls.map(call => call.id)).size !== transcript.pendingCalls.length || JSON.stringify(transcript).length > MAX_TRANSCRIPT) throw new ProtocolError("invalid_provider_transcript");
  // Reconstruct unresolved calls from history instead of trusting separately stored pending metadata.
  const pending = new Map<string, ToolCall>();
  const addCall = (call: ToolCall) => {
    if (pending.has(call.id)) throw new ProtocolError("unpaired_tool_calls");
    pending.set(call.id, call);
  };
  const completeCall = (id: string) => {
    if (!pending.delete(id)) throw new ProtocolError("unpaired_tool_calls");
  };
  for (const item of transcript.items) {
    if (item.type === "function_call") addCall({ id: item.call_id, name: item.name, arguments: item.arguments });
    if (item.type === "function_call_output") completeCall(item.call_id);
    if (item.type === "chat_message" && item.role === "assistant") {
      if (pending.size) throw new ProtocolError("unpaired_tool_calls");
      for (const call of item.tool_calls ?? []) addCall({ id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
    if (item.type === "chat_message" && item.role === "tool") completeCall(item.tool_call_id);
  }
  if (pending.size !== transcript.pendingCalls.length || transcript.pendingCalls.some(call => JSON.stringify(pending.get(call.id)) !== JSON.stringify(call))) throw new ProtocolError("unpaired_tool_calls");
  return transcript;
}

/** Bounded SSE parsing shared by the two wire protocols, including split UTF-8. */
async function consumeSse(stream: ReadableStream<Uint8Array> | null, signal: AbortSignal, onEvent: (data: string) => Promise<boolean>): Promise<void> {
  if (!stream) throw new ProtocolError("missing_response_stream");
  abortCheck(signal);
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", total = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const event = async (block: string) => {
    if (block.length > 1_000_000) throw new ProtocolError("response_event_budget_exceeded");
    const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    return data ? onEvent(data) : false;
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      abortCheck(signal);
      total += value?.byteLength ?? 0;
      if (total > 8_000_000) throw new ProtocolError("response_output_budget_exceeded");
      try { buffer += decoder.decode(value, { stream: !done }); } catch { throw new ProtocolError("invalid_sse_encoding"); }
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, match.index); buffer = buffer.slice(match.index + match[0].length);
        if (await event(block)) return;
        abortCheck(signal);
      }
      if (buffer.length > 1_000_000) throw new ProtocolError("response_event_budget_exceeded");
      if (done) {
        if (buffer.trim() && await event(buffer)) return;
        throw new ProtocolError("stream_ended_without_response_completed");
      }
    }
  } finally { signal.removeEventListener("abort", cancel); cancel(); reader.releaseLock(); }
}

/** Parse an SSE payload as an object and expose a stable code for malformed provider data. */
function jsonEvent(data: string): Record<string, unknown> {
  try { const result = JSON.parse(data); if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error(); return result; }
  catch { throw new ProtocolError("invalid_sse_json"); }
}

/** Tool calls must be unique, within budget, and limited to functions advertised on this turn. */
function checkCalls(calls: ToolCall[], tools?: ToolDefinition[]): void {
  if (calls.length && !tools?.length) throw new ProtocolError("fast_tool_call_received");
  if (calls.length > 12 || new Set(calls.map(call => call.id)).size !== calls.length) throw new ProtocolError("invalid_tool_call");
  if (calls.some(call => !tools?.some(tool => tool.name === call.name))) throw new ProtocolError("unsupported_tool_call");
}

/** A provider replay can ask for the same completed call again. The engine
 * records the cache hit, while the next wire request keeps exactly one pair. */
function deduplicateCompletedCalls(items: TranscriptItem[]): TranscriptItem[] {
  const seen = new Map<string, { name: string; arguments: string; output?: string }>();
  const replaying = new Set<string>();
  const includeCall = (call: ToolCall): boolean => {
    const prior = seen.get(call.id);
    if (!prior) { seen.set(call.id, { name: call.name, arguments: call.arguments }); return true; }
    if (prior.output === undefined || prior.name !== call.name || prior.arguments !== call.arguments) throw new ProtocolError("invalid_tool_call");
    replaying.add(call.id); return false;
  };
  const includeResult = (id: string, output: string): boolean => {
    const prior = seen.get(id);
    if (!prior) throw new ProtocolError("unpaired_tool_calls");
    if (replaying.delete(id)) {
      if (prior.output !== output) throw new ProtocolError("invalid_tool_call");
      return false;
    }
    prior.output = output; return true;
  };
  const result: TranscriptItem[] = [];
  for (const item of items) {
    if (item.type === "function_call" && !includeCall({ id: item.call_id, name: item.name, arguments: item.arguments })) continue;
    if (item.type === "function_call_output" && !includeResult(item.call_id, item.output)) continue;
    if (item.type === "chat_message" && item.role === "assistant" && item.tool_calls) {
      const calls = item.tool_calls.filter(call => includeCall({ id: call.id, name: call.function.name, arguments: call.function.arguments }));
      if (!calls.length && !item.content) continue;
      result.push({ type: "chat_message", role: "assistant", content: item.content, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    if (item.type === "chat_message" && item.role === "tool" && !includeResult(item.tool_call_id, item.content)) continue;
    result.push(item);
  }
  const outputIds = new Map<string, string>();
  return result.filter(item => {
    if (!("id" in item) || !item.id) return true;
    const serialized = JSON.stringify(item), previous = outputIds.get(item.id);
    if (previous !== undefined) {
      if (previous !== serialized) throw new ProtocolError("invalid_provider_transcript");
      return false;
    }
    outputIds.set(item.id, serialized); return true;
  });
}

/** Reconcile Responses deltas with authoritative completed items before exposing executable calls. */
async function consumeResponses(response: Response, request: ProviderRequest): Promise<{ calls: ToolCall[]; items: TranscriptItem[] }> {
  const output = new Map<number, Record<string, unknown>>();
  const doneItems = new Set<number>();
  let finalOutput: unknown[] | undefined, text = "", size = 0;
  await consumeSse(response.body, request.signal, async data => {
    if (data === "[DONE]") return false;
    const value = jsonEvent(data), type = String(value.type);
    if (["response.failed", "response.incomplete", "error"].includes(type)) throw new ProtocolError(providerErrorCode(type === "response.failed" ? value.response : value) ?? type.replaceAll(".", "_"));
    const item = object(value.item);
    if (!request.tools?.length && (type.startsWith("response.function_call") || /_call$/.test(String(item.type)))) throw new ProtocolError("fast_tool_call_received");
    if (type === "response.output_text.delta" || type === "response.refusal.delta") {
      if (typeof value.delta !== "string") throw new ProtocolError("invalid_sse_json");
      size += value.delta.length; if (size > 1_000_000) throw new ProtocolError("response_output_budget_exceeded");
      text += value.delta; await request.onDelta(value.delta); abortCheck(request.signal);
    }
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      if (!Number.isSafeInteger(value.output_index) || Number(value.output_index) < 0 || Number(value.output_index) > 100) throw new ProtocolError("invalid_tool_call");
      const index = Number(value.output_index), previous = output.get(index);
      // Completed item carries the authoritative complete arguments; never append it as another call.
      if (previous && previous.id && item.id !== previous.id) throw new ProtocolError("invalid_tool_call");
      output.set(index, { ...item });
      if (type === "response.output_item.done") doneItems.add(index);
    }
    if (type === "response.function_call_arguments.delta" || type === "response.function_call_arguments.done") {
      const entry = output.get(Number(value.output_index));
      if (!entry || entry.type !== "function_call" || (value.item_id !== undefined && value.item_id !== entry.id)) throw new ProtocolError("invalid_tool_call");
      entry.arguments = type.endsWith(".done") ? requiredString(value.arguments, 32_000, true) : `${entry.arguments ?? ""}${requiredString(value.delta, 32_000, true)}`;
      if (String(entry.arguments).length > 32_000) throw new ProtocolError("invalid_tool_arguments");
    }
    if (type === "response.completed") {
      const result = object(value.response);
      if (result.status !== undefined && result.status !== "completed") throw new ProtocolError("response_incomplete");
      if (result.output !== undefined && !Array.isArray(result.output)) throw new ProtocolError("invalid_provider_transcript");
      finalOutput = result.output as unknown[] | undefined;
      return true;
    }
    return false;
  });
  const rawItems = finalOutput ?? [...output.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
  for (const [index, item] of output) if (item.type === "function_call") {
    const final = rawItems.find(raw => object(raw).type === "function_call" && object(raw).call_id === item.call_id);
    if (!final || object(final).name !== item.name || object(final).id !== item.id || (!finalOutput && !doneItems.has(index))) throw new ProtocolError("invalid_tool_call");
    if (doneItems.has(index) && object(final).arguments !== item.arguments) throw new ProtocolError("invalid_tool_call");
  }
  // Legacy compatible text endpoints may omit response.output while supplying deltas.
  if (!rawItems.length && text) rawItems.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  if (rawItems.length > 100) throw new ProtocolError("response_output_budget_exceeded");
  if (!request.tools?.length && rawItems.some(raw => /_call$/.test(String(object(raw).type)))) throw new ProtocolError("fast_tool_call_received");
  if (rawItems.some(raw => !["function_call", "message", "reasoning"].includes(String(object(raw).type)))) throw new ProtocolError("unsupported_provider_output");
  const items = rawItems.map(snapshotItem);
  const calls = items.filter(item => item.type === "function_call").map(item => {
    if (item.namespace !== undefined && item.namespace !== NAMESPACE) throw new ProtocolError("unsupported_tool_call");
    return callSnapshot({ id: item.call_id, name: item.name, arguments: item.arguments });
  });
  checkCalls(calls, request.tools);
  const completedText = items.flatMap(item => item.type === "message" ? item.content.map(part => part.type === "output_text" ? part.text : part.refusal) : []).join("");
  if (!calls.length && !(text || completedText).trim()) throw new ProtocolError("response_empty_output");
  // If a service omits text deltas, completed output is still actual generated text.
  if (!text) for (const item of items) if (item.type === "message") for (const part of item.content) {
    const delta = part.type === "output_text" ? part.text : part.refusal;
    await request.onDelta(delta); abortCheck(request.signal);
  }
  return { calls, items };
}

/** Assemble indexed Chat Completions fragments and require both a valid finish reason and DONE. */
async function consumeChat(response: Response, request: ProviderRequest): Promise<{ calls: ToolCall[]; items: TranscriptItem[] }> {
  const fragments = new Map<number, { id: string; name: string; arguments: string }>();
  let text = "", finish: string | undefined;
  await consumeSse(response.body, request.signal, async data => {
    if (data === "[DONE]") {
      if (!finish) throw new ProtocolError("chat_stream_incomplete");
      return true;
    }
    const value = jsonEvent(data);
    if (value.error) throw new ProtocolError(providerErrorCode(value) ?? "response_error");
    if (!Array.isArray(value.choices)) throw new ProtocolError("invalid_sse_json");
    for (const raw of value.choices) {
      const choice = object(raw), delta = object(choice.delta);
      if (choice.index !== 0 || finish) throw new ProtocolError("chat_stream_incomplete");
      if (delta.function_call) throw new ProtocolError(request.tools?.length ? "unsupported_tool_call" : "fast_tool_call_received");
      if (delta.content !== undefined && delta.content !== null) {
        const part = requiredString(delta.content, 1_000_000, true); text += part;
        if (text.length > 1_000_000) throw new ProtocolError("response_output_budget_exceeded");
        await request.onDelta(part); abortCheck(request.signal);
      }
      if (delta.refusal !== undefined && delta.refusal !== null) {
        const part = requiredString(delta.refusal, 1_000_000, true); text += part;
        if (text.length > 1_000_000) throw new ProtocolError("response_output_budget_exceeded");
        await request.onDelta(part); abortCheck(request.signal);
      }
      if (delta.tool_calls !== undefined) {
        if (!request.tools?.length) throw new ProtocolError("fast_tool_call_received");
        if (!Array.isArray(delta.tool_calls)) throw new ProtocolError("invalid_tool_call");
        for (const rawTool of delta.tool_calls) {
          const tool = object(rawTool), fn = object(tool.function);
          if (!Number.isSafeInteger(tool.index) || Number(tool.index) < 0 || Number(tool.index) > 11 || tool.type !== undefined && tool.type !== "function") throw new ProtocolError("invalid_tool_call");
          const index = Number(tool.index), entry = fragments.get(index) ?? { id: "", name: "", arguments: "" };
          if (tool.id !== undefined && tool.id !== null) {
            const id = requiredString(tool.id, 200);
            if (entry.id && entry.id !== id) throw new ProtocolError("invalid_tool_call");
            entry.id = id;
          }
          if (fn.name !== undefined && fn.name !== null) entry.name += requiredString(fn.name, 200);
          if (fn.arguments !== undefined && fn.arguments !== null) entry.arguments += requiredString(fn.arguments, 32_000, true);
          if (entry.name.length > 200 || entry.arguments.length > 32_000) throw new ProtocolError("invalid_tool_arguments");
          fragments.set(index, entry);
        }
      }
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        if (!["stop", "tool_calls"].includes(String(choice.finish_reason))) throw new ProtocolError("response_incomplete");
        finish = String(choice.finish_reason);
      }
    }
    return false;
  });
  const calls = [...fragments.entries()].sort(([a], [b]) => a - b).map(([, call]) => callSnapshot(call));
  if ((finish === "tool_calls") !== (calls.length > 0)) throw new ProtocolError("invalid_tool_call");
  checkCalls(calls, request.tools);
  if (!calls.length && !text.trim()) throw new ProtocolError("response_empty_output");
  return { calls, items: [{ type: "chat_message", role: "assistant", content: text || null,
    ...(calls.length ? { tool_calls: calls.map(call => ({ id: call.id, type: "function" as const, function: { name: call.name, arguments: call.arguments } })) } : {}) }] };
}

/** Bind one protocol/endpoint while acquiring credentials only when an actual request is ready. */
export function createProviderAdapter(options: {
  protocol: ProviderProtocol; baseUrl?: string; getCredential: () => Promise<string> | string; fetch?: Fetcher;
}): ProviderAdapter {
  if (!["siwc", "responses", "chat-completions"].includes(options.protocol)) throw new ProtocolError("invalid_connection");
  const endpoint = options.protocol === "siwc" ? `${RESOURCE}/responses` : connectionEndpoint({ protocol: options.protocol, baseUrl: options.baseUrl ?? "" });
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  return {
    async request(request) {
      abortCheck(request.signal);
      const prior = request.transcript ? snapshotProviderTranscript(request.transcript) : { protocol: options.protocol, items: [], pendingCalls: [] };
      if (prior.protocol !== options.protocol || prior.pendingCalls.length) throw new ProtocolError("unpaired_tool_calls");
      if (!isString(request.model, 200, false) || !Array.isArray(request.messages) || request.messages.length > 1000) throw new ProtocolError("invalid_provider_request");
      const messages = request.messages.map(message => {
        if (!["user", "assistant", "system", "developer"].includes(message.role) || !isString(message.content, 100_000, true)) throw new ProtocolError("invalid_provider_request");
        return { role: options.protocol === "siwc" && message.role === "system" ? "developer" : message.role, content: message.content };
      });
      // Responses and Chat Completions encode the same function schemas differently; SIWC adds a namespace.
      const functions = request.tools?.map(tool => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.parameters, strict: true }));
      const body = options.protocol === "chat-completions"
        ? { model: request.model, messages: [...messages, ...prior.items.map(item => { const { type: _type, ...message } = item; return message; })], stream: true,
          ...(functions?.length ? { tools: functions.map(({ type, ...fn }) => ({ type, function: fn })) } : {}) }
        : { model: request.model, input: [...messages, ...prior.items], store: false, stream: true,
          ...(functions?.length ? { tools: options.protocol === "siwc" ? [{ type: "namespace", name: NAMESPACE, description: "Read-only public research and saved materials.", tools: functions }] : functions,
            include: ["reasoning.encrypted_content"] } : {}) };
      if (JSON.stringify(body).length > MAX_TRANSCRIPT) throw new ProtocolError("input_budget_exceeded");
      const credential = await options.getCredential();
      abortCheck(request.signal);
      if (!isString(credential, 16_384, false) || /[\r\n]/.test(credential)) throw new ProtocolError("api_key_missing");
      let response: Response;
      try { response = await fetcher(endpoint, { method: "POST", credentials: "omit", cache: "no-store", redirect: "error", signal: request.signal,
        headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json", Accept: "text/event-stream" }, body: JSON.stringify(body) }); }
      catch { abortCheck(request.signal); throw new ProtocolError("responses_network_or_timeout"); }
      abortCheck(request.signal);
      if (!response.ok) {
        let code: string | undefined;
        // Read only bounded error metadata, never retain raw provider diagnostics.
        try { const reader = response.body?.getReader(); if (reader) { const first = await reader.read(); void reader.cancel().catch(() => {}); if ((first.value?.byteLength ?? 0) <= 16_384) code = providerErrorCode(JSON.parse(new TextDecoder().decode(first.value))); } } catch { /* redacted */ }
        throw new ProtocolError(code ?? `responses_http_${response.status}`, response.status);
      }
      const contentType = response.headers.get("content-type");
      if (contentType !== null && contentType.split(";", 1)[0]!.trim().toLowerCase() !== "text/event-stream") {
        void response.body?.cancel().catch(() => {}); throw new ProtocolError("responses_unexpected_content_type");
      }
      let result: { calls: ToolCall[]; items: TranscriptItem[] };
      try { result = options.protocol === "chat-completions" ? await consumeChat(response, request) : await consumeResponses(response, request); }
      catch (error) { abortCheck(request.signal); if (error instanceof ProtocolError) throw error; throw new ProtocolError("responses_stream_interrupted"); }
      abortCheck(request.signal);
      return { calls: result.calls, transcript: snapshotProviderTranscript({ protocol: options.protocol, items: [...prior.items, ...result.items], pendingCalls: result.calls }) };
    },
    /** Pair every pending call exactly once before a continuation can be sent. */
    appendToolResults(raw, results) {
      const transcript = snapshotProviderTranscript(raw);
      if (transcript.protocol !== options.protocol || results.length !== transcript.pendingCalls.length || new Set(results.map(result => result.callId)).size !== results.length ||
          results.some(result => !transcript.pendingCalls.some(call => call.id === result.callId) || !isString(result.output))) throw new ProtocolError("unpaired_tool_calls");
      const items: TranscriptItem[] = results.map(result => options.protocol === "chat-completions"
        ? { type: "chat_message", role: "tool", tool_call_id: result.callId, content: result.output }
        : { type: "function_call_output", call_id: result.callId, output: result.output });
      const paired = snapshotProviderTranscript({ ...transcript, items: [...transcript.items, ...items], pendingCalls: [] });
      return snapshotProviderTranscript({ ...paired, items: deduplicateCompletedCalls(paired.items) });
    },
  };
}
