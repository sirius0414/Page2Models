/** Covers protocol normalization, tool-call pairing, sanitized transcripts, and custom connection storage. */

import test from "node:test";
import assert from "node:assert/strict";
import { createProviderAdapter, snapshotProviderTranscript, type ToolDefinition, type ProviderTranscript } from "../src/providers/adapter";
import { ConnectionStore, createConnectionRevision, connectionEndpoint, ExtensionCredentialStore, normalizeBaseUrl, snapshotConnectionRevision, type ProviderProtocol } from "../src/providers/connections";
import { consumeResponseStream } from "../src/auth/protocol";

const tools: ToolDefinition[] = ["web_search", "read_source"].map(name => ({ name, description: name, parameters: { type: "object", properties: {}, additionalProperties: false } }));
const controller = () => new AbortController();
/** Encode provider events as a deliberately fragmented stream; Chat Completions can add DONE. */
function sse(events: unknown[], done = false): Response {
  const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
  // Split inside JSON and UTF-8 code points, exercising the stream accumulator.
  const bytes = new TextEncoder().encode(body);
  return new Response(new ReadableStream({ start(stream) { for (let i = 0; i < bytes.length; i += 7) stream.enqueue(bytes.slice(i, i + 7)); stream.close(); } }), { headers: { "content-type": "text/event-stream" } });
}
/** Model Responses arguments appearing incrementally and again in authoritative completed output. */
function responseTool(id: string, name: string, args = "{}", namespace?: string): Response {
  const item = { type: "function_call", id: `fc_${id}`, call_id: id, name, arguments: "", ...(namespace ? { namespace } : {}) };
  const complete = { ...item, arguments: args };
  return sse([
    { type: "response.output_item.added", output_index: 1, item },
    { type: "response.function_call_arguments.delta", output_index: 1, item_id: item.id, delta: args.slice(0, 1) },
    { type: "response.function_call_arguments.delta", output_index: 1, item_id: item.id, delta: args.slice(1) },
    { type: "response.function_call_arguments.done", output_index: 1, item_id: item.id, arguments: args },
    { type: "response.output_item.done", output_index: 1, item: complete },
    { type: "response.completed", response: { status: "completed", output: [
      { type: "reasoning", id: `rs_${id}`, summary: [], encrypted_content: "opaque-reasoning" }, complete,
    ] } },
  ]);
}
/** Model a Chat Completions tool call split across deltas before its required finish marker. */
function chatTool(id: string, name: string, args = "{}"): Response {
  return sse([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: args.slice(0, 1) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(1) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ], true);
}
/** Emit the same visible text using each protocol's own completion conventions. */
function answer(protocol: ProviderProtocol, text = "正文核对完成。"): Response {
  return protocol === "chat-completions" ? sse([
    { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { total_tokens: 12 } },
  ], true) : sse([{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: { status: "completed", output: [{ type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text, annotations: [] }] }] } }]);
}

for (const protocol of ["siwc", "responses", "chat-completions"] as const) {
  // Exercise full continuation requests so wire-format differences are checked beyond parser unit cases.
  test(`${protocol}: real adapter completes search → read → answer with paired outputs and unchanged model`, async () => {
    const requests: { url: string; body: any; init: RequestInit }[] = [];
    const responses = [
      protocol === "chat-completions" ? chatTool("search-1", "web_search", '{"query":"React docs"}') : responseTool("search-1", "web_search", '{"query":"React docs"}', protocol === "siwc" ? "page2models" : undefined),
      protocol === "chat-completions" ? chatTool("read-1", "read_source", '{"sourceId":"S1"}') : responseTool("read-1", "read_source", '{"sourceId":"S1"}', protocol === "siwc" ? "page2models" : undefined),
      answer(protocol), answer(protocol, "Fast 回答"),
    ];
    const adapter = createProviderAdapter({ protocol, baseUrl: "https://model.example/v1/", getCredential: () => "test-key",
      fetch: async (url, init) => { requests.push({ url: String(url), body: JSON.parse(String(init?.body)), init: init! }); return responses.shift()!; } });
    const messages = [{ role: "user" as const, content: "请核对技术版本" }];
    const signal = controller().signal;
    let transcript: ProviderTranscript | undefined, output = "";
    for (let i = 0; i < 3; i++) {
      const result = await adapter.request({ model: "bound-model", messages, transcript, tools, signal, onDelta: text => { output += text; } });
      transcript = result.transcript;
      if (i < 2) {
        assert.equal(result.calls[0]!.name, i === 0 ? "web_search" : "read_source");
        transcript = adapter.appendToolResults(transcript, [{ callId: result.calls[0]!.id, output: i === 0 ? '{"sourceId":"S1","summary":"摘要"}' : '{"sourceId":"S1","body":"实际正文"}' }]);
      } else assert.deepEqual(result.calls, []);
    }
    assert.equal(output, "正文核对完成。");
    const finalBody = requests[2]!.body;
    assert.ok(JSON.stringify(finalBody).includes("实际正文"));
    if (protocol === "chat-completions") {
      assert.equal(finalBody.messages.filter((item: any) => item.role === "tool").length, 2);
      assert.equal(finalBody.messages.find((item: any) => item.role === "tool").tool_call_id, "search-1");
      assert.equal(finalBody.tools[0].function.name, "web_search");
    } else {
      assert.equal(finalBody.input.filter((item: any) => item.type === "function_call_output").length, 2);
      assert.equal(finalBody.input.filter((item: any) => item.type === "reasoning").length, 2);
      assert.equal(finalBody.input.find((item: any) => item.type === "reasoning").encrypted_content, "opaque-reasoning");
      assert.equal(finalBody.store, false);
      assert.equal(finalBody.previous_response_id, undefined);
      assert.deepEqual(finalBody.include, ["reasoning.encrypted_content"]);
      if (protocol === "siwc") assert.equal(finalBody.tools[0].type, "namespace");
    }
    await adapter.request({ model: "bound-model", messages, signal, onDelta: () => {} });
    assert.equal(requests[3]!.body.tools, undefined);
    assert.ok(!JSON.stringify(requests[3]!.body).includes("function_call_output"));
    assert.ok(requests.every(request => request.body.model === "bound-model" && request.init.credentials === "omit" && request.init.redirect === "error"));
    assert.equal(requests[0]!.url, protocol === "siwc" ? "https://api.openai.com/v1/responses" : `https://model.example/v1/${protocol === "responses" ? "responses" : "chat/completions"}`);
  });

  test(`${protocol}: Fast rejects tool calls without running tools`, async () => {
    const adapter = createProviderAdapter({ protocol, baseUrl: "https://model.example/v1", getCredential: () => "key",
      fetch: async () => protocol === "chat-completions" ? chatTool("1", "web_search") : responseTool("1", "web_search") });
    await assert.rejects(adapter.request({ model: "same", messages: [], signal: controller().signal, onDelta: () => {} }), { code: "fast_tool_call_received" });
  });
}

// Invalid pairing must fail before any incomplete continuation is sent or persisted.
test("tool results require complete unique call pairing; caller fields cannot enter transcript", async () => {
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://model.example/v1", getCredential: () => "key", fetch: async () => responseTool("1", "web_search") });
  const { transcript } = await adapter.request({ model: "same", messages: [], tools, signal: controller().signal, onDelta: () => {} });
  assert.throws(() => adapter.appendToolResults(transcript, []), { code: "unpaired_tool_calls" });
  assert.throws(() => adapter.appendToolResults(transcript, [{ callId: "wrong", output: "{}" }]), { code: "unpaired_tool_calls" });
  await assert.rejects(adapter.request({ model: "same", messages: [], transcript, tools, signal: controller().signal, onDelta: () => {} }), { code: "unpaired_tool_calls" });
  const projected = snapshotProviderTranscript(Object.assign(transcript, { apiKey: "secret" }));
  assert.ok(!JSON.stringify(projected).includes("secret"));
});

test("responses refuses broken JSON arguments and unsupported namespaces", async () => {
  for (const [args, namespace, code] of [["{", undefined, "invalid_tool_arguments"], ["{}", "hostile", "unsupported_tool_call"]]) {
    const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async () => responseTool("1", "web_search", args, namespace) });
    await assert.rejects(adapter.request({ model: "same", messages: [], tools, signal: controller().signal, onDelta: () => {} }), { code });
  }
});

test("responses cannot drop an announced call at completion or execute an unfinished call", async () => {
  const item = { type: "function_call", id: "fc_1", call_id: "1", name: "web_search", arguments: "{}" };
  for (const events of [
    [{ type: "response.output_item.added", output_index: 0, item }, { type: "response.completed", response: { output: [] } }],
    [{ type: "response.output_item.added", output_index: 0, item }, { type: "response.completed" }],
    [{ type: "response.completed", response: { output: [{ ...item, status: "incomplete" }] } }],
  ]) {
    const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://model.example/v1", getCredential: () => "key", fetch: async () => sse(events) });
    await assert.rejects(adapter.request({ model: "same", messages: [], tools, signal: controller().signal, onDelta: () => {} }), { code: "invalid_tool_call" });
  }
});

test("transcript rejects orphaned results and incomplete pending-call metadata", () => {
  assert.throws(() => snapshotProviderTranscript({ protocol: "responses", items: [{ type: "function_call_output", call_id: "orphan", output: "{}" }], pendingCalls: [] }), { code: "unpaired_tool_calls" });
  assert.throws(() => snapshotProviderTranscript({ protocol: "responses", items: [{ type: "function_call", call_id: "1", name: "web_search", arguments: "{}" }], pendingCalls: [] }), { code: "unpaired_tool_calls" });
});

for (const protocol of ["siwc", "responses", "chat-completions"] as const) {
  // A repeated call may reuse evidence, but the next request should contain only one matching pair.
  test(`${protocol}: replayed call ID uses one continuation pair and rejects empty final output`, async () => {
    const responses = [
      protocol === "chat-completions" ? chatTool("replay", "web_search") : responseTool("replay", "web_search"),
      protocol === "chat-completions" ? chatTool("replay", "web_search") : responseTool("replay", "web_search"),
      answer(protocol, ""),
    ];
    const adapter = createProviderAdapter({ protocol, baseUrl: "https://model.example/v1", getCredential: () => "key", fetch: async () => responses.shift()! });
    const request = { model: "same", messages: [], tools, signal: controller().signal, onDelta: () => {} };
    const first = await adapter.request(request);
    const transcript = adapter.appendToolResults(first.transcript, [{ callId: "replay", output: "saved result" }]);
    const second = await adapter.request({ ...request, transcript });
    assert.equal(second.calls[0]!.id, "replay");
    const deduplicated = adapter.appendToolResults(second.transcript, [{ callId: "replay", output: "saved result" }]);
    assert.equal(deduplicated.items.filter(item => item.type === "function_call_output" || item.type === "chat_message" && item.role === "tool").length, 1);
    await assert.rejects(adapter.request({ ...request, transcript: deduplicated }), { code: "response_empty_output" });
  });
}

test("chat requires finish reason and DONE; length/incomplete cannot become success", async () => {
  for (const response of [sse([{ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] }], true), sse([{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]), sse([{ choices: [{ index: 0, delta: {}, finish_reason: "length" }] }], true)]) {
    const adapter = createProviderAdapter({ protocol: "chat-completions", baseUrl: "https://model.example/v1", getCredential: () => "key", fetch: async () => response });
    await assert.rejects(adapter.request({ model: "same", messages: [], signal: controller().signal, onDelta: () => {} }));
  }
});

test("SIWC request allowlist maps system to developer and never adds unsupported tuning", async () => {
  let body: any;
  const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async (_url, init) => { body = JSON.parse(String(init?.body)); return answer("siwc"); } });
  await adapter.request({ model: "bound", messages: [{ role: "system", content: "Readonly" }], tools, signal: controller().signal, onDelta: () => {} });
  assert.deepEqual(Object.keys(body).sort(), ["include", "input", "model", "store", "stream", "tools"]);
  assert.equal(body.input[0].role, "developer");
});

test("cancel during credential acquisition prevents a network request", async () => {
  const abort = controller(); let calls = 0;
  const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => { abort.abort(); return "key"; }, fetch: async () => { calls++; return answer("siwc"); } });
  await assert.rejects(adapter.request({ model: "same", messages: [], signal: abort.signal, onDelta: () => {} }), { code: "request_cancelled" });
  assert.equal(calls, 0);
});

test("legacy Fast SSE refuses tool calls only present in completed response", async () => {
  const response = sse([{ type: "response.completed", response: { output: [{ type: "function_call", name: "web_search", call_id: "1", arguments: "{}" }] } }]);
  await assert.rejects(consumeResponseStream(response.body), { code: "fast_tool_call_received" });
});

// Persistent revisions retain history while actual credential values remain in private memory.
test("custom connection URL rules, immutable revisions, tombstones and memory-only credentials", async () => {
  assert.equal(normalizeBaseUrl("http://localhost:1234/v1/"), "http://localhost:1234/v1");
  for (const url of ["http://example.com/v1", "https://user:pass@example.com/v1", "https://example.com/v1?key=secret", "file:///tmp/model"]) assert.throws(() => normalizeBaseUrl(url));
  const revision = createConnectionRevision({ label: "A", protocol: "responses", baseUrl: "https://model.example/v1", modelId: "m1", toolsEnabled: true });
  assert.equal(connectionEndpoint(revision), "https://model.example/v1/responses");
  assert.ok(!JSON.stringify(snapshotConnectionRevision(Object.assign({}, revision, { apiKey: "secret" }))).includes("secret"));
  let storage: Record<string, unknown> = {};
  const store = new ConnectionStore({ storage: { get: async () => storage, set: async value => { storage = structuredClone(value); } } });
  await store.save(revision);
  await assert.rejects(store.save({ ...revision, modelId: "m2" }), { code: "connection_revision_conflict" });
  const next = createConnectionRevision({ ...revision, modelId: "m2" });
  await store.save(next);
  assert.equal((await store.list()).length, 2);
  await store.remove(revision.id);
  assert.equal((await store.list()).find(item => item.id === revision.id)?.deleted, true);
  const credentials = new ExtensionCredentialStore();
  credentials.set(revision.id, "secret"); assert.equal(credentials.get(revision.id), "secret");
  assert.equal(JSON.stringify(credentials), "{}");
  assert.ok(!JSON.stringify(storage).includes("secret"));
  credentials.clear(); assert.equal(credentials.has(revision.id), false);
});
