/** Exercise Fast against synthetic provider responses. Never contact a real service. */
import test from "node:test";
import assert from "node:assert/strict";
import { createProviderAdapter, snapshotProviderTranscript, type ProviderRequest } from "../src/providers/adapter";
import { createConnectionRevision, connectionEndpoint, isReadOnlyConnection } from "../src/providers/connections";
import { fetchModelIds } from "../src/providers/model-list";
import { THINK_TOOLS } from "../src/tools/types";

const baseUrl = "https://fixture.example/api/v1";
const key = "synthetic-key";
const model = "test-model";
const auth = { "chat-completions": "authorization", anthropic: "x-api-key", gemini: "x-goog-api-key" };
type Protocol = keyof typeof auth;
const request = (options: Partial<ProviderRequest> = {}): ProviderRequest => ({
  model, signal: new AbortController().signal, onDelta() {},
  messages: [{ role: "developer", content: "Read carefully." }, { role: "user", content: "Explain this." }], ...options,
});
function checkAuth(protocol: Protocol, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  for (const [name, field] of Object.entries(auth)) {
    assert.equal(headers.get(field), name === protocol ? (name === "chat-completions" ? "Bearer " : "") + key : null);
  }
  assert.equal(init?.credentials, "omit");
  assert.equal(init?.redirect, "error");
  assert.equal(init?.referrerPolicy, "no-referrer");
}

const gemini = (parts: object[], finishReason?: string) => ({ candidates: [{ content: { role: "model", parts }, finishReason }] });
const chat = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const events = {
  "chat-completions": [chat({ reasoning_content: "private" }), chat({ content: "原文" }), chat({ content: "。" }, "stop"), "[DONE]"],
  anthropic: [
    { type: "message_start" },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "private" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "private-signature" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "原文。" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" },
  ],
  gemini: [gemini([{ thought: true, text: "private" }]), gemini([{ text: "原文。", thoughtSignature: "private-signature" }], "STOP")],
};
function stream(items: unknown[]) {
  const bytes = new TextEncoder().encode(items.map(item =>
    "data: " + (typeof item === "string" ? item : JSON.stringify(item)) + "\r\n\r\n").join(""));
  return new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 2) controller.enqueue(bytes.slice(i, i + 2));
    controller.close();
  } }), { headers: { "content-type": "text/event-stream" } });
}

for (const protocol of ["chat-completions", "anthropic", "gemini"] as const) {
  const settings = { protocol, baseUrl, label: "API", modelId: model, toolsEnabled: false };
  test(protocol + " discovers models on the selected API root with scoped authentication", async () => {
    const ids = await fetchModelIds(baseUrl, key, new AbortController().signal, async (url, init) => {
      checkAuth(protocol, init);
      assert.equal(init?.method, "GET");
      assert.equal(url, baseUrl + "/models");
      return Response.json(protocol === "gemini" ? { models: [
        { name: "models/" + model, supportedGenerationMethods: ["generateContent"] },
        { name: "models/embedding", supportedGenerationMethods: ["embedContent"] }, { name: "models/../../invalid" },
      ] } : { data: [{ id: model }, { id: model }] });
    }, protocol);
    assert.deepEqual(ids, [model]);
  });

  for (const streaming of [true, false]) test(protocol + (streaming ? " SSE" : " JSON") + " authenticates once and keeps private reasoning out of history", async () => {
    const revision = createConnectionRevision({ ...settings, stream: streaming });
    assert.equal(isReadOnlyConnection(revision), false);
    assert.equal(revision.chatVersion, protocol === "chat-completions" ? 1 : undefined);
    const endpoint = baseUrl + ({
      "chat-completions": "/chat/completions", anthropic: "/messages",
      gemini: "/models/" + model + (streaming ? ":streamGenerateContent?alt=sse" : ":generateContent"),
    })[protocol];
    assert.equal(connectionEndpoint(revision), endpoint);
    let count = 0, text = "";
    const adapter = createProviderAdapter({ ...revision, getCredential: () => key, fetch: async (url, init) => {
      count++;
      checkAuth(protocol, init);
      assert.equal(url, endpoint);
      assert.equal(init?.method, "POST");
      const body = JSON.parse(String(init?.body));
      assert.doesNotMatch(JSON.stringify(body), /synthetic-key|web_search|tools|read_material/);
      assert.equal(body.stream, protocol === "gemini" ? undefined : streaming);
      if (protocol !== "gemini") assert.equal(body.model, model);
      assert.equal(body.reasoning_effort ?? body.output_config?.effort ?? body.generationConfig?.thinkingConfig?.thinkingLevel,
        protocol === "gemini" ? "MEDIUM" : "medium");
      assert.equal(body.system ?? body.systemInstruction?.parts[0].text ?? body.messages[0].content, "Read carefully.");
      assert.equal(body.contents?.[0].parts[0].text ?? body.messages.at(-1).content, "Explain this.");
      if (streaming) return stream(events[protocol]);
      return Response.json({
        "chat-completions": { choices: [{ message: { role: "assistant", content: "原文。", reasoning_content: "private" }, finish_reason: "stop" }] },
        anthropic: { type: "message", role: "assistant", content: [{ type: "thinking", thinking: "private", signature: "private" }, { type: "text", text: "原文。" }], stop_reason: "end_turn" },
        gemini: gemini([{ thought: true, text: "private" }, { text: "原文。" }], "STOP"),
      }[protocol]);
    } });
    const result = await adapter.request(request({ reasoningEffort: "medium", onDelta: delta => { text += delta; } }));
    assert.equal(count, 1);
    assert.equal(text, "原文。");
    assert.deepEqual(result.calls, []);
    assert.equal(result.transcript.protocol, protocol);
    assert.deepEqual(snapshotProviderTranscript(result.transcript), result.transcript);
    assert.doesNotMatch(JSON.stringify(result), /private|synthetic-key/);
  });

  test(protocol + " rejects Think before authentication and stops on unsolicited tools", async () => {
    let acquired = 0, requests = 0;
    const adapter = createProviderAdapter({ ...createConnectionRevision(settings), getCredential: () => { acquired++; return key; },
      fetch: async () => {
        requests++;
        return Response.json({
          "chat-completions": { choices: [{ message: { role: "assistant", tool_calls: [{ id: "id", type: "function", function: { name: "read_material", arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
          anthropic: { type: "message", role: "assistant", content: [{ type: "tool_use", id: "id", name: "read_material", input: {} }], stop_reason: "tool_use" },
          gemini: gemini([{ functionCall: { name: "read_material", args: {} } }], "STOP"),
        }[protocol]);
      } });
    for (const flag of [THINK_TOOLS, { hostedWebSearch: true }, { tools: THINK_TOOLS.tools }]) await assert.rejects(adapter.request(request(flag)));
    assert.equal(acquired, 0);
    assert.equal(requests, 0);
    await assert.rejects(adapter.request(request()), /fast_tool_call_received/);
    assert.equal(requests, 1);
  });
}

test("an old Chat Completions revision stays read-only even with Fast selected", () => {
  const { chatVersion, ...old } = createConnectionRevision({ protocol: "chat-completions", baseUrl, label: "Old", modelId: model, toolsEnabled: false });
  assert.equal(chatVersion, 1);
  assert.equal(isReadOnlyConnection(old), true);
  assert.throws(() => connectionEndpoint(old), /legacy_connection_read_only/);
  assert.throws(() => createProviderAdapter({ ...old, getCredential: () => assert.fail("unexpected key lookup") }), /legacy_connection_read_only/);
});

test("Gemini model IDs cannot redirect a request or embed query parameters", async () => {
  const adapter = createProviderAdapter({ protocol: "gemini", baseUrl, getCredential: () => assert.fail("unexpected key lookup") });
  for (const id of ["models/../other", "escape?alt=other", "/path", "a#fragment", "%2f"]) {
    await assert.rejects(adapter.request(request({ model: id })), /invalid_model_id/);
  }
});
