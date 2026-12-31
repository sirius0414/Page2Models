/** Fast-only adapters. Non-Responses providers can return one text reply without tools or continuation. */
import { abortCheck, object, ProtocolError, type InputMessage, type BinaryInput } from "../auth/protocol";
import type { ProviderRequest, TranscriptItem } from "./adapter";
import type { ApiProtocol } from "./connections";

type FastProtocol = Exclude<ApiProtocol, "responses">;

function fileData(part: BinaryInput) {
  const url = part.type === "input_image" ? part.image_url : part.file_data;
  return { mimeType: url.slice(5, url.indexOf(";")), data: url.slice(url.indexOf(",") + 1) };
}

function chatInput({ role, content, binaries }: InputMessage) {
  const author = role === "developer" ? "system" : role;
  if (!binaries?.length) return { role: author, content };
  return { role: author, content: [{ type: "text", text: content }, ...binaries.map(part => part.type === "input_image"
    ? { type: "image_url", image_url: { url: part.image_url } }
    : { type: "file", file: { filename: part.filename, file_data: part.file_data } })] };
}

function blocks({ role, content, binaries }: InputMessage, gemini: boolean) {
  if (gemini) return { role: role === "assistant" ? "model" : role,
    parts: [{ text: content }, ...(binaries ?? []).map(part => ({ inlineData: fileData(part) }))] };
  if (!binaries?.length) return { role, content };
  return { role, content: [{ type: "text", text: content }, ...binaries.map(part => {
    const { mimeType, data } = fileData(part);
    return { type: part.type === "input_image" ? "image" : "document", source: { type: "base64", media_type: mimeType, data } };
  })] };
}

export function fastRequest(protocol: FastProtocol, request: ProviderRequest, stream: boolean) {
  const { model, messages, reasoningEffort, maxOutputTokens } = request;
  if (protocol === "chat-completions") return {
    model, stream, messages: messages.map(chatInput),
    ...(maxOutputTokens ? { max_tokens: maxOutputTokens } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
  };
  const system = messages.filter(item => item.role === "system" || item.role === "developer").map(item => item.content).join("\n");
  const conversation = messages.filter(item => item.role === "user" || item.role === "assistant");
  if (protocol === "anthropic") return {
    model, max_tokens: maxOutputTokens ?? 4096, stream, ...(system ? { system } : {}),
    messages: conversation.map(item => blocks(item, false)),
    ...(reasoningEffort ? { output_config: { effort: reasoningEffort } } : {}),
  };
  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents: conversation.map(item => blocks(item, true)),
    ...(reasoningEffort || maxOutputTokens ? { generationConfig: {
      ...(reasoningEffort ? { thinkingConfig: { thinkingLevel: reasoningEffort.toUpperCase() } } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
    } } : {}),
  };
}

function invalid(): never { throw new ProtocolError("unsupported_provider_output"); }
function string(value: unknown): string { return typeof value === "string" ? value : invalid(); }
function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) invalid();
  return value;
}
/** Accept a non-streaming response from compatible gateways without issuing another request. */
export async function readJsonBody(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new ProtocolError("missing_response_stream");
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let bytes = 0, text = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    abortCheck(signal);
    for (;;) {
      const { value, done } = await reader.read();
      abortCheck(signal);
      bytes += value?.length ?? 0;
      if (bytes > 2_000_000) throw new ProtocolError("response_output_budget_exceeded");
      text += decoder.decode(value, { stream: !done });
      if (done) return text;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function rejectTool(): never { throw new ProtocolError("fast_tool_call_received"); }

/** Only the visible text is retained. Private thinking, signatures and wire metadata are discarded. */
export class FastReply {
  private text = "";
  private finished = false;
  private started = false;
  private block?: string;
  private index = 0;
  private stop?: string;

  constructor(private readonly protocol: FastProtocol, private readonly request: ProviderRequest) {}

  private async emit(raw: unknown) {
    const value = string(raw);
    if (!value) return;
    if (this.text.length + value.length > 1_000_000) throw new ProtocolError("response_output_budget_exceeded");
    this.text += value;
    await this.request.onDelta(value);
    abortCheck(this.request.signal);
  }
  private async chat(event: Record<string, unknown>, json: boolean) {
    const choices = list(event.choices, 1);
    if (!choices.length && event.usage) return;
    const choice = object(choices[0]);
    if (!choices.length || choice.index != null && choice.index !== 0) invalid();
    const delta = object(json ? choice.message : choice.delta);
    if (delta.role != null && delta.role !== "assistant") invalid();
    if (delta.function_call || delta.tool_calls != null && list(delta.tool_calls, 12).length || choice.finish_reason === "tool_calls") rejectTool();
    if (delta.content != null) await this.emit(delta.content);
    if (delta.refusal) { this.request.onRefusal?.(); await this.emit(delta.refusal); }
    if (choice.finish_reason == null) return;
    if (choice.finish_reason !== "stop") throw new ProtocolError("response_incomplete");
    this.finished = true;
  }
  private async claudeBlock(raw: unknown) {
    const part = object(raw);
    if (part.type === "tool_use" || part.type === "server_tool_use") rejectTool();
    if (part.type === "text") await this.emit(part.text);
    else if (part.type !== "thinking" && part.type !== "redacted_thinking") invalid();
    return part.type;
  }
  private async anthropic(event: Record<string, unknown>, json: boolean) {
    if (json) {
      if (event.type !== "message" || event.role !== "assistant") invalid();
      for (const block of list(event.content, 512)) await this.claudeBlock(block);
      this.stop = string(event.stop_reason);
    } else {
      if (event.type === "ping") return;
      if (event.type === "message_start" && !this.started) { this.started = true; return; }
      if (!this.started) invalid();
      if (event.type === "content_block_start") {
        if (this.block || event.index !== this.index || this.index >= 512) invalid();
        this.block = await this.claudeBlock(event.content_block);
        return;
      }
      const delta = object(event.delta);
      if (event.type === "content_block_delta" || event.type === "content_block_stop") {
        if (!this.block || event.index !== this.index) invalid();
        if (event.type === "content_block_stop") { this.block = undefined; this.index++; return; }
        if (this.block === "text" && delta.type === "text_delta") return this.emit(delta.text);
        if (this.block === "thinking" && (delta.type === "thinking_delta" || delta.type === "signature_delta")) return;
        invalid();
      }
      if (event.type === "message_delta") { if (delta.stop_reason != null) this.stop = string(delta.stop_reason); return; }
      if (event.type !== "message_stop") invalid();
    }
    if (this.stop === "tool_use") rejectTool();
    if (this.block || this.stop !== "end_turn") throw new ProtocolError("response_incomplete");
    this.finished = true;
  }
  private async gemini(event: Record<string, unknown>) {
    if (object(event.promptFeedback).blockReason) throw new ProtocolError("provider_rejected");
    if (!event.candidates && event.usageMetadata) return;
    const candidates = list(event.candidates, 1);
    const candidate = object(candidates[0]), content = object(candidate.content);
    if (!candidates.length || content.role != null && content.role !== "model" || candidate.index != null && candidate.index !== 0) invalid();
    for (const raw of list(content.parts ?? [], 512)) {
      const part = object(raw);
      if (part.functionCall || part.executableCode || part.codeExecutionResult) rejectTool();
      if (part.thought !== true) await this.emit(part.text);
    }
    if (!candidate.finishReason) return;
    if (candidate.finishReason !== "STOP") throw new ProtocolError("response_incomplete");
    this.finished = true;
  }
  async event(value: Record<string, unknown>, json = false) {
    abortCheck(this.request.signal);
    if (value.error || value.type === "error") throw new ProtocolError("response_failed");
    if (this.protocol === "chat-completions") await this.chat(value, json);
    else if (this.protocol === "anthropic") await this.anthropic(value, json);
    else await this.gemini(value);
    return this.finished;
  }
  message(): TranscriptItem {
    if (!this.finished) throw new ProtocolError("response_incomplete");
    if (!this.text.trim()) throw new ProtocolError("response_empty_output");
    return { type: "chat_message", role: "assistant", content: this.text };
  }
}
