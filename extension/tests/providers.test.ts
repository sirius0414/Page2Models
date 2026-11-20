/** Covers protocol normalization, tool-call pairing, sanitized transcripts, and custom connection storage. */

import test from "node:test";
import assert from "node:assert/strict";
import { createProviderAdapter, snapshotProviderTranscript, type ToolDefinition, type ProviderTranscript } from "../src/providers/adapter";
import { ConnectionStore, createConnectionRevision, connectionEndpoint, ExtensionCredentialStore, normalizeBaseUrl, snapshotConnectionRevision, type ProviderProtocol } from "../src/providers/connections";
import { consumeResponseStream } from "../src/auth/protocol";

const tools: ToolDefinition[] = ["web_search", "read_source"].map(name => ({ name, description: name, parameters: { type: "object", properties: {}, additionalProperties: false } }));
const materialTool: ToolDefinition = { name: "read_material", description: "Read saved material.", parameters: { type: "object", properties: {}, additionalProperties: false } };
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

for (const protocol of ["responses", "chat-completions"] as const) {
  // Exercise full continuation requests so wire-format differences are checked beyond parser unit cases.
  test(`${protocol}: real adapter completes search → read → answer with paired outputs and unchanged model`, async () => {
    const requests: { url: string; body: any; init: RequestInit }[] = [];
    const responses = [
      protocol === "chat-completions" ? chatTool("search-1", "web_search", '{"query":"React docs"}') : responseTool("search-1", "web_search", '{"query":"React docs"}'),
      protocol === "chat-completions" ? chatTool("read-1", "read_source", '{"sourceId":"S1"}') : responseTool("read-1", "read_source", '{"sourceId":"S1"}'),
      answer(protocol), answer(protocol, "Fast 回答"),
    ];
    const adapter = createProviderAdapter({ protocol, baseUrl: "https://model.example/v1/", getCredential: () => "test-key",
      fetch: async (url, init) => { requests.push({ url: String(url), body: JSON.parse(String(init?.body)), init: init! }); return responses.shift()!; } });
    const messages = [{ role: "user" as const, content: "请核对技术版本" }];
    const signal = controller().signal;
    let transcript: ProviderTranscript | undefined, output = "";
    for (let i = 0; i < 3; i++) {
      const result = await adapter.request({ model: "bound-model", reasoningEffort: "high", messages, transcript, tools, signal, onDelta: text => { output += text; } });
      transcript = result.transcript;
      if (i < 2) {
        assert.equal(result.calls[0]!.name, i === 0 ? "web_search" : "read_source");
        transcript = adapter.appendToolResults(transcript, [{ callId: result.calls[0]!.id, output: i === 0 ? '{"sourceId":"S1","summary":"摘要"}' : '{"sourceId":"S1","body":"实际正文"}' }]);
      } else assert.deepEqual(result.calls, []);
    }
    assert.equal(output, "正文核对完成。");
    const finalBody = requests[2]!.body;
    assert.ok(JSON.stringify(finalBody).includes("实际正文"));
    for (const { body } of requests) {
      assert.deepEqual(body.reasoning, protocol === "responses" ? { effort: "high" } : undefined);
      assert.equal(body.reasoning_effort, protocol === "chat-completions" ? "high" : undefined);
    }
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
      assert.deepEqual(finalBody.tools.map((tool: any) => tool.name), ["web_search", "read_source"]);
    }
    await adapter.request({ model: "bound-model", messages, signal, onDelta: () => {} });
    assert.equal(requests[3]!.body.tools, undefined);
    assert.equal(requests[3]!.body.reasoning, undefined);
    assert.equal(requests[3]!.body.reasoning_effort, undefined);
    assert.ok(!JSON.stringify(requests[3]!.body).includes("function_call_output"));
    assert.ok(requests.every(request => request.body.model === "bound-model" && request.init.credentials === "omit" && request.init.redirect === "error"));
    assert.equal(requests[0]!.url, `https://model.example/v1/${protocol === "responses" ? "responses" : "chat/completions"}`);
  });
}

for (const protocol of ["siwc", "responses", "chat-completions"] as const) {
  test(`${protocol}: Fast sends explicit effort using the protocol's field`, async () => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = createProviderAdapter({ protocol, baseUrl: "https://model.example/v1", getCredential: () => "key",
      fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return answer(protocol); } });
    const request = { model: "same", messages: [], signal: controller().signal, onDelta: () => {} };
    for (const effort of ["low", "medium", "high"] as const) {
      await adapter.request({ ...request, reasoningEffort: effort });
      const body = bodies.at(-1)!;
      assert.deepEqual(body.reasoning, protocol === "chat-completions" ? undefined : { effort });
      assert.equal(body.reasoning_effort, protocol === "chat-completions" ? effort : undefined);
      assert.equal(body.tools, undefined);
    }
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
    const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async () => responseTool("1", "read_material", args, namespace) });
    await assert.rejects(adapter.request({ model: "same", messages: [], hostedWebSearch: true, tools: [materialTool], signal: controller().signal, onDelta: () => {} }), { code });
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
    const replay = () => protocol === "chat-completions" ? chatTool("replay", "read_material") : responseTool("replay", "read_material");
    const responses = [
      replay(), replay(), answer(protocol, ""),
    ];
    const adapter = createProviderAdapter({ protocol, baseUrl: "https://model.example/v1", getCredential: () => "key", fetch: async () => responses.shift()! });
    const request = { model: "same", messages: [], tools: [materialTool], hostedWebSearch: protocol === "siwc", signal: controller().signal, onDelta: () => {} };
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
  await adapter.request({ model: "bound", messages: [{ role: "system", content: "Readonly" }], hostedWebSearch: true, tools: [materialTool], signal: controller().signal, onDelta: () => {} });
  assert.deepEqual(Object.keys(body).sort(), ["include", "input", "model", "store", "stream", "tools"]);
  assert.equal(body.input[0].role, "developer");
});

test("SIWC replays hosted actions, annotated output, reasoning and only the local result on continuation", async () => {
  const search = { type: "web_search_call", id: "ws_search", status: "completed",
    action: { type: "search", queries: ["public topic"], sources: [{ type: "url", url: "https://example.org/paper" }] } };
  const opened = { type: "web_search_call", id: "ws_open", status: "completed", action: { type: "open_page", url: "https://example.org/paper" } };
  const find = { type: "web_search_call", id: "ws_find", status: "completed", action: { type: "find_in_page", url: "https://example.org/paper", pattern: "2025" } };
  const citation = { type: "url_citation", title: "公开来源", url: "https://example.org/paper", start_index: 0, end_index: 2 };
  const message = { type: "message", id: "msg_1", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "来源。", annotations: [] }] };
  const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "encrypted" };
  const material = { type: "function_call", id: "fc_1", call_id: "c1", namespace: "page2models", name: "read_material", arguments: '{"label":"S1"}' };
  const first = sse([
    { type: "response.output_item.added", output_index: 1, item: { type: "web_search_call", id: search.id, status: "in_progress" } },
    { type: "response.web_search_call.searching", item_id: search.id, output_index: 1 },
    { type: "response.web_search_call.completed", item_id: search.id, output_index: 1 },
    { type: "response.output_item.done", output_index: 1, item: search },
    { type: "response.output_text.annotation.added", output_index: 4, content_index: 0, annotation_index: 0, item_id: message.id, annotation: citation },
    { type: "response.completed", response: { output: [reasoning, search, opened, find, message, material] } },
  ]);
  const finalCitation = { ...citation, title: "第二个来源", start_index: 0, end_index: 1 };
  const finalMessage = { ...message, id: "msg_2", phase: "final_answer", content: [{ type: "output_text", text: "完成。", annotations: [finalCitation] }] };
  const final = sse([
    { type: "response.output_text.delta", delta: "完" },
    { type: "response.output_text.annotation.added", output_index: 0, content_index: 0, annotation_index: 0, item_id: "msg_2", annotation: finalCitation },
    { type: "response.output_item.done", output_index: 0, item: finalMessage },
    { type: "response.completed", response: { status: "completed" } },
  ]);
  const bodies: any[] = [], fixtures = [first, final, answer("siwc")];
  const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "subscription-fixture",
    fetch: async (url, init) => {
      assert.equal(String(url), "https://api.openai.com/v1/responses");
      bodies.push(JSON.parse(String(init?.body))); return fixtures.shift()!;
    } });
  let output = "";
  const base = { model: "selected", messages: [{ role: "user" as const, content: "询问" }], signal: controller().signal, onDelta: (s: string) => { output += s; } };
  const request = { ...base, reasoningEffort: "medium" as const, hostedWebSearch: true, tools: [materialTool] };
  const turn = await adapter.request(request);
  assert.deepEqual(turn.calls, [{ id: "c1", name: "read_material", arguments: material.arguments }]);
  const paired = adapter.appendToolResults(turn.transcript, [{ callId: "c1", output: "本地材料" }]);
  const result = await adapter.request({ ...request, transcript: JSON.parse(JSON.stringify(paired)) });
  assert.deepEqual(result.calls, []);
  assert.equal(output, "来源。完成。");
  const expectedMessage = { ...message, content: [{ ...message.content[0], annotations: [citation] }] };
  assert.deepEqual(bodies[1].input.slice(1), [reasoning, search, opened, find, expectedMessage, material, { type: "function_call_output", call_id: "c1", output: "本地材料" }]);
  assert.deepEqual(result.transcript.items.at(-1), finalMessage);
  for (const body of bodies) {
    assert.deepEqual(body.reasoning, { effort: "medium" });
    assert.equal(body.reasoning_effort, undefined);
    assert.deepEqual(body.tools.map((tool: any) => tool.type), ["web_search", "namespace"]);
    assert.deepEqual(body.tools[0], { type: "web_search" });
    assert.equal(body.tools[1].name, "page2models");
    assert.deepEqual(body.tools[1].tools.map((fn: any) => fn.name), ["read_material"]);
    assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal(body.previous_response_id, undefined);
  }
  await adapter.request(base);
  assert.equal(bodies[2].reasoning, undefined);
  assert.equal(bodies[2].tools, undefined);
  assert.equal(bodies[2].include, undefined);
});

test("only SIWC can advertise hosted search and only advertised local functions can execute", async () => {
  const search = { type: "web_search_call", id: "ws", status: "completed" };
  const base = { model: "m", messages: [], signal: controller().signal, onDelta: () => {} };
  const siwc = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async () => responseTool("1", "web_search", "{}", "page2models") });
  await assert.rejects(siwc.request({ ...base, hostedWebSearch: true, tools }), { code: "invalid_provider_request" });
  await assert.rejects(siwc.request({ ...base, hostedWebSearch: true, tools: [materialTool] }), { code: "unsupported_tool_call" });
  const responses = createProviderAdapter({ protocol: "responses", baseUrl: "https://model.example/v1", getCredential: () => "key",
    fetch: async () => sse([{ type: "response.completed", response: { output: [search] } }]) });
  await assert.rejects(responses.request({ ...base, hostedWebSearch: true }), { code: "invalid_provider_request" });
  await assert.rejects(responses.request({ ...base, tools }), { code: "unsupported_provider_output" });
  await assert.rejects(responses.request(base), { code: "fast_tool_call_received" });
});

test("subscription streams pair unindexed items by identity and execute only completed local calls", async () => {
  const material = { type: "function_call", call_id: "material-1", name: "read_material", namespace: "page2models", arguments: '{"label":"S1"}' };
  const search = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search" } };
  const added = { type: "response.output_item.added", item: { ...material, status: "in_progress", arguments: "" } };
  const done = { type: "response.output_item.done", item: { ...material, id: "fc_1" } };
  const deltas = [
    { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"label":' },
    { type: "response.function_call_arguments.done", arguments: material.arguments },
  ];
  const request = { model: "m", messages: [], hostedWebSearch: true, tools: [materialTool], signal: controller().signal, onDelta: () => {} };
  for (const output of [undefined, null, [], [material, search]]) {
    const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async () => sse([
      added, { type: "response.output_item.added", item: { ...search, status: "in_progress" } },
      ...deltas, { type: "response.output_item.done", item: search }, done,
      { type: "response.completed", response: { status: "completed", output } },
    ]) });
    const result = await adapter.request(request);
    assert.deepEqual(result.calls, [{ name: "read_material", id: material.call_id, arguments: material.arguments }]);
    assert.deepEqual(result.transcript.items.map(item => item.type), ["function_call", "web_search_call"]);
    assert.equal(adapter.appendToolResults(result.transcript, [{ callId: material.call_id, output: "材料" }]).items.length, 3);
  }
  for (const events of [
    [added, ...deltas],
    [added, { ...done, item: { ...done.item, status: "incomplete" } }],
    [done, { type: "response.output_item.done", item: { ...done.item, id: "different-id" } }],
  ]) {
    const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async () => sse([
      ...events, { type: "response.completed", response: { output: [] } },
    ]) });
    await assert.rejects(adapter.request(request), { code: "invalid_tool_call" });
  }
  const custom = createProviderAdapter({ protocol: "responses", baseUrl: "https://example.org/v1", getCredential: () => "key",
    fetch: async () => sse([done, { type: "response.completed", response: { output: [done.item] } }]) });
  await assert.rejects(custom.request({ ...request, hostedWebSearch: false }), { code: "invalid_tool_call" });
});

test("SIWC keeps the indexed completed read_material call when the terminal response has an empty output array", async () => {
  // Reproduce the observed subscription stream shape using synthetic IDs and material arguments.
  const item = { type: "function_call", id: "fc_fixture", call_id: "call_fixture", namespace: "page2models", name: "read_material" };
  const args = '{"materialVersionId":"fixture","start":0,"length":100}';
  const index = { output_index: 0, item_id: item.id };
  const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async () => sse([
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", ...index, delta: args },
    { type: "response.function_call_arguments.done", ...index, arguments: args },
    { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: args, status: "completed" } },
    { type: "response.completed", response: { status: "completed", output: [] } },
  ]) });
  const result = await adapter.request({ model: "fixture", messages: [], hostedWebSearch: true, tools: [materialTool],
    signal: controller().signal, onDelta: () => {} });
  assert.deepEqual(result.calls, [{ id: item.call_id, name: "read_material", arguments: args }]);
  const transcript = adapter.appendToolResults(result.transcript, [{ callId: item.call_id, output: "saved material" }]);
  assert.deepEqual(transcript.items, [{ ...item, arguments: args }, { type: "function_call_output", call_id: item.call_id, output: "saved material" }]);
});

test("SIWC replays sparse hosted web actions and reasoning with their opaque continuation data", async () => {
  const reasoning = { type: "reasoning", summary: [], encrypted_content: "opaque-reasoning" };
  const search = { type: "web_search_call", action: { type: "find_in_page" }, encrypted_content: "opaque-web" };
  const material = { type: "function_call", name: "read_material", namespace: "page2models", call_id: "c1", arguments: "{}" };
  const bodies: any[] = [];
  const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return bodies.length === 1 ? sse([
      ...[reasoning, search, material].map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
      { type: "response.completed", response: { status: "completed", output: [] } },
    ]) : answer("siwc");
  } });
  const request = { model: "m", messages: [], hostedWebSearch: true, tools: [materialTool], signal: controller().signal, onDelta: () => {} };
  const result = await adapter.request(request);
  const transcript = adapter.appendToolResults(result.transcript, [{ callId: material.call_id, output: "material" }]);
  await adapter.request({ ...request, transcript });
  assert.deepEqual(bodies[1].input, [reasoning, search, material, { type: "function_call_output", call_id: material.call_id, output: "material" }]);
});

test("hosted search restores streamed URL annotations when response.completed omits output", async () => {
  const search = { type: "web_search_call", id: "ws", status: "completed", action: { type: "search" } };
  const message = { type: "message", id: "msg", role: "assistant", content: [{ type: "output_text", text: "网页", annotations: [] }] };
  const position = { output_index: 1, content_index: 0, item_id: message.id };
  const citation = { type: "url_citation", title: "依据", url: "https://example.org/page#section", start_index: 0, end_index: 2 };
  for (const includeDone of [true, false]) {
    const events = [
      { type: "response.output_item.done", output_index: 0, item: search },
      { type: "response.output_text.delta", ...position, delta: "网页" },
      { type: "response.output_text.annotation.added", ...position, annotation_index: 0, annotation: citation },
      { type: "response.output_text.annotation.added", ...position, annotation_index: 1, annotation: { ...citation, url: "javascript:bad()" } },
      ...(includeDone ? [{ type: "response.output_item.done", output_index: 1, item: message }] : []),
      { type: "response.completed", response: { status: "completed" } },
    ];
    const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async () => sse(events) });
    let text = "";
    const { transcript, calls } = await adapter.request({ model: "m", messages: [], hostedWebSearch: true, tools: [materialTool],
      signal: controller().signal, onDelta: delta => { text += delta; } });
    assert.equal(text, "网页");
    assert.deepEqual(calls, []);
    assert.deepEqual(transcript.items, [search, { ...message, content: [{ ...message.content[0], annotations: [citation] }] }]);
  }
});

test("hosted search classifies explicit HTTP/SSE capability rejections while preserving unrelated errors", async () => {
  const error = { code: "invalid_request_error", message: "Web search is disabled by workspace policy." };
  const splitError = JSON.stringify({ error });
  const http = new Response(new ReadableStream({ start(stream) {
    for (const value of [splitError.slice(0, 15), splitError.slice(15)]) stream.enqueue(new TextEncoder().encode(value));
    stream.close();
  } }), { status: 403 });
  const cases: [Response, string][] = [
    [http, "hosted_web_search_unavailable"],
    [sse([{ type: "response.failed", response: { error: { code: "subscription_sharing_unsupported_capability", param: "tools[0].type" } } }]), "hosted_web_search_unavailable"],
    [sse([{ type: "error", code: "unsupported_value", message: "This model does not support web_search." }]), "hosted_web_search_unavailable"],
    [sse([{ type: "response.failed", response: { error: { code: "server_error", message: "Web search is temporarily unavailable." } } }]), "response_failed"],
    [Response.json({ error: { message: "Web search is not available in this workspace." } }, { status: 403 }), "hosted_web_search_unavailable"],
    [Response.json({ error: { code: "subscription_sharing_unsupported_capability", param: "tools[1].type" } }, { status: 400 }), "subscription_sharing_unsupported_capability"],
    [Response.json({ error }, { status: 401 }), "responses_http_401"],
    [Response.json({ error: { code: "token_expired", message: error.message } }, { status: 403 }), "token_expired"],
    [Response.json({ error: { code: "invalid_request_error", message: "Unknown argument 'x' for web_search." } }, { status: 400 }), "responses_http_400"],
  ];
  const request = { model: "m", messages: [], hostedWebSearch: true, tools: [materialTool], signal: controller().signal, onDelta: () => {} };
  for (const [response, code] of cases) {
    const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async () => response });
    await assert.rejects(adapter.request(request), { code });
  }
  const offline = createProviderAdapter({ protocol: "siwc", getCredential: () => "key", fetch: async () => { throw new TypeError("Offline"); } });
  await assert.rejects(offline.request(request), { code: "responses_network_or_timeout" });
});

test("explicit effort rejections have an actionable error while unrelated failures keep their original code", async () => {
  const request = { model: "m", messages: [], signal: controller().signal, onDelta: () => {} };
  const error = { code: "unsupported_value", param: "reasoning.effort" };
  const cases: [ProviderProtocol, Response, boolean, string][] = [
    ["responses", Response.json({ error }, { status: 400 }), true, "reasoning_effort_unsupported"],
    ["responses", Response.json({ error }, { status: 400 }), false, "responses_http_400"],
    ["siwc", sse([{ type: "response.failed", response: { error: { message: "Unknown parameter: 'reasoning'." } } }]), true, "reasoning_effort_unsupported"],
    ["chat-completions", sse([{ error: { message: "This model does not support reasoning_effort." } }]), true, "reasoning_effort_unsupported"],
    ["responses", Response.json({ error: { ...error, code: "token_expired" } }, { status: 403 }), true, "token_expired"],
    ["responses", Response.json({ error: { ...error, param: "tools" } }, { status: 400 }), true, "responses_http_400"],
  ];
  for (const [protocol, response, explicit, code] of cases) {
    const adapter = createProviderAdapter({ protocol, baseUrl: "https://model.example/v1", getCredential: () => "key", fetch: async () => response });
    await assert.rejects(adapter.request({ ...request, reasoningEffort: explicit ? "high" : undefined }), { code });
  }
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
