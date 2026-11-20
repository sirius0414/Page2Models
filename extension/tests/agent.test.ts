/** Offline coverage for mode switching, tool provenance, continuation budgets, and cancellation. */
import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { createProviderAdapter, type ProviderAdapter, type ToolCall } from "../src/providers/adapter";
import { type ProviderProtocol } from "../src/providers/connections";
import { ToolRunner } from "../src/tools/runner";
import { executeMode } from "../src/execution/agent";
import { prepareContext, externalManifest } from "../src/execution/context";
import { snapshotAgentState, type AgentState } from "../src/execution/agent-state";
import { TurnRepository } from "../src/execution/repository";
import { ExecutionOwner } from "../src/execution/owner";
import { TaskRunner } from "../src/execution/runner";
import { ExecutionError, type SessionBinding, type TurnInput, type TurnMode } from "../src/execution/types";
import { createMaterialSnapshot } from "../src/materials/types";

// Explicit gates make tool completion and cancellation order deterministic.
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; };
/** Give each scenario independent history and an acquired execution owner. */
async function setup(timeoutMs = 120_000) {
  const storage = { name: crypto.randomUUID(), indexedDB: new IDBFactory() };
  const repository = await TurnRepository.open(storage);
  const locks = { request: async (_name: string, _options: unknown, callback: (lock: object) => Promise<unknown>) => callback({}) } as Pick<LockManager, "request">;
  const owner = (await ExecutionOwner.acquire({ locks }))!;
  return { repository, storage, owner, runner: new TaskRunner({ repository, owner, timeoutMs, flushMs: 1 }) };
}
const binding: SessionBinding = { connectionRevisionId: "connection:v1", accountRegistrationId: "account", modelId: "fixture-model" };
const input = (mode: TurnMode = "think", prompt = "Explain the API"): TurnInput => ({ requestId: crypto.randomUUID(), sessionId: "session", binding, prompt, mode });
/** Encode provider events locally, optionally adding the Chat Completions terminator. */
function sse(values: unknown[], done = false): Response {
  return new Response(values.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : ""), { headers: { "Content-Type": "text/event-stream" } });
}
/** Express the same completed answer in each supported streaming protocol. */
function answer(protocol: ProviderProtocol, text: string): Response {
  return protocol === "chat-completions" ? sse([{ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] }], true) :
    sse([{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] } }]);
}
/** Split arguments across events so tests exercise incremental tool-call assembly. */
function call(protocol: ProviderProtocol, value: ToolCall): Response {
  if (protocol === "chat-completions") return sse([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: value.id, type: "function", function: { name: value.name, arguments: value.arguments.slice(0, 10) } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: value.arguments.slice(10) } }] }, finish_reason: "tool_calls" }] },
  ], true);
  const item = { type: "function_call", id: `item-${value.id}`, call_id: value.id, name: value.name, arguments: value.arguments, ...(protocol === "siwc" ? { namespace: "page2models" } : {}) };
  return sse([{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: value.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed", output: [item] } }]);
}
const searchCall: ToolCall = { id: "search-1", name: "web_search", arguments: JSON.stringify({ query: "API cancellation", product: "ExampleSDK", version: "2", domains: [] }) };

// Run the full conversation across protocols to verify that semantic evidence is portable
// while provider-specific tool transcripts remain confined to the Think turn.
for (const protocol of ["responses", "chat-completions"] as const) test(`${protocol}: Fast → Think search/read/answer → Fast shares actual evidence with no tool replay`, async () => {
  const { repository, owner, runner } = await setup();
  const page = await createMaterialSnapshot({ kind: "page", source: { url: "https://docs.example.com/v2/intro", title: "Current page", tabId: 1, frameId: 0, documentId: "doc", navigationEpoch: 0, documentKey: "doc" },
    capturedAt: 100, text: "The current page introduces ExampleSDK but does not explain cancellation.", scope: { kind: "main", complete: true, description: "Current main article" } });
  const requests: Record<string, any>[] = []; let searchCount = 0, readCount = 0, activeTurnId = "";
  const modelFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)); requests.push(body);
    assert.equal(body.model, binding.modelId);
    const turn = (await repository.getTurn(activeTurnId))!;
    assert.equal(turn.status, "running", "tool-bearing response completion is not turn completion");
    const state = (await repository.getAgentState(turn.id))!;
    assert.equal(state.requests.length > 0, true, "request manifest is durable before network");
    assert.equal(state.requests.at(-1)!.status, "prepared", "pre-network manifest is not proof of receipt");
    const n = requests.length;
    if (n === 1 || n === 5) {
      assert.equal(body.tools, undefined);
      if (n === 5) {
        const serialized = JSON.stringify(body);
        assert.ok(serialized.includes("BODY_EVIDENCE"));
        assert.ok(serialized.includes("search_summary"));
        assert.ok(serialized.includes("external_body"));
        assert.ok(serialized.includes("ownerTurnId"));
        assert.equal(serialized.includes('"role":"tool"'), false);
        assert.equal(serialized.includes('"type":"function_call_output"'), false);
      }
      return answer(protocol, n === 1 ? "The current page is incomplete." : "The saved evidence describes cancellation.");
    }
    assert.ok(body.tools?.length);
    if (n === 2) return call(protocol, searchCall);
    if (n === 3) {
      assert.equal(state.tools[0].status, "succeeded");
      assert.equal(state.sources[0].kind, "search_summary");
      assert.ok(JSON.stringify(body).includes("search-1"));
      return call(protocol, { id: "read-1", name: "read_source", arguments: JSON.stringify({ sourceId: state.sources[0].id, start: null, end: null }) });
    }
    assert.equal(state.tools[1].status, "succeeded");
    assert.ok(JSON.stringify(body).includes("BODY_EVIDENCE"));
    assert.ok(state.requests.at(-1)!.sources.some(source => source.kind === "external_body"));
    return answer(protocol, "BODY_EVIDENCE supports cancellation [E2].");
  };
  const toolFetch: typeof fetch = async (url, init) => {
    assert.equal(init?.credentials, "omit"); assert.equal(init?.redirect, "error");
    const state = (await repository.getAgentState(activeTurnId))!;
    assert.equal(state.tools.at(-1)!.status, "started", "tool start is durable before I/O");
    if (String(url).startsWith("https://api.search.brave.com")) { searchCount++; return Response.json({ web: { results: [{ url: "https://docs.example.com/v2/cancel", title: "Cancel requests", description: "Search summary for cancellation." }] } }); }
    readCount++; return new Response("<html><head><title>Cancellation</title></head><body><main><h1>Version 2</h1><p>BODY_EVIDENCE: AbortSignal cancels the request and preserves the prior result.</p></main></body></html>", { headers: { "Content-Type": "text/html" } });
  };
  const adapter = createProviderAdapter({ protocol, baseUrl: "https://api.example.com/v1", getCredential: () => "MODEL_SECRET", fetch: modelFetch });
  for (const [mode, prompt, reasoningEffort] of [
    ["fast", "Explain from current page", "low"],
    ["think", "Find cancellation details", "high"],
    ["fast", "Summarize the saved details", undefined],
  ] as const) {
    const prepared = await prepareContext(repository, { sessionId: "session", binding, prompt, mode, materials: [page], pageIdentity: page.source });
    const result = await runner.run({ ...input(mode, prompt), reasoningEffort, materials: prepared.materials, pageIdentity: page.source }, async context => {
      activeTurnId = context.turn.id;
      await executeMode({ repository, context, adapter, messages: prepared.messages, manifest: prepared.manifest,
        ...(mode === "think" ? { toolRunner: new ToolRunner({ turnId: context.turn.id, searchKey: "SEARCH_SECRET", materials: [page], hasPermission: async () => true, fetch: toolFetch }) } : {}) });
    });
    assert.equal(result.status, "completed"); assert.equal(result.mode, mode); assert.deepEqual(result.binding, binding);
  }
  assert.equal(requests.length, 5); assert.equal(searchCount, 1); assert.equal(readCount, 1);
  assert.deepEqual(requests.map(body => protocol === "responses" ? body.reasoning?.effort : body.reasoning_effort),
    ["low", "high", "high", "high", undefined]);
  const states = await repository.listAgentStates("session");
  assert.ok(states.every(state => state.requests.every(request => request.status === "completed")));
  assert.equal(states.find(state => state.tools.length)!.transcript!.pendingCalls.length, 0);
  assert.equal(JSON.stringify(states).includes("MODEL_SECRET"), false); assert.equal(JSON.stringify(states).includes("SEARCH_SECRET"), false);
  assert.deepEqual((await repository.listTurns()).map(turn => turn.mode), ["fast", "think", "fast"]);
  await owner.release(); repository.close();
});

test("subscription Think pairs only read_material after hosted search, restores citations and can continue in Fast", async () => {
  const { repository, storage, owner, runner } = await setup();
  const subscription = { ...binding, connectionRevisionId: "siwc:account" };
  const page = await createMaterialSnapshot({ kind: "page", source: {
    url: "https://docs.example.com/intro", title: "Introduction", tabId: 1, frameId: 0,
    documentId: "intro", navigationEpoch: 0, documentKey: "intro",
  }, capturedAt: 100, text: "Saved page about cancellation.", scope: { kind: "main", complete: true, description: "Main article" } });
  const hosted = { id: "ws_1", type: "web_search_call", status: "completed", action: { type: "search", query: "Cancellation API" } };
  const reasoning = { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "opaque" };
  const local = { id: "fc_1", type: "function_call", call_id: "local_1", namespace: "page2models", name: "read_material",
    arguments: JSON.stringify({ materialVersionId: page.id, start: null, end: null }) };
  const citation = { type: "url_citation", url: "https://example.org/guide", title: "Guide", start_index: 0, end_index: 5 };
  const message = { id: "msg_1", type: "message", role: "assistant", content: [
    { type: "output_text", text: "Guide agrees with the saved page [E1].", annotations: [citation] },
  ] };
  const requests: Record<string, any>[] = [];
  const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "fixture-subscription", fetch: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 1) return sse([
      { type: "response.output_item.done", output_index: 1, item: hosted },
      { type: "response.completed", response: { output: [reasoning, hosted, local] } },
    ]);
    if (requests.length === 2) return sse([{ type: "response.completed", response: { output: [message] } }]);
    return answer("siwc", "Fast follow-up.");
  } });
  const prepared = await prepareContext(repository, { sessionId: "session", binding: subscription, prompt: "Compare sources", mode: "think", materials: [page] });
  const turn = await runner.run({ ...input("think", "Compare sources"), binding: subscription, materials: prepared.materials }, async context => {
    const toolRunner = new ToolRunner({ turnId: context.turn.id, materials: await repository.getMaterials("session", [page.id]) });
    await executeMode({ repository, context, adapter, messages: prepared.messages, manifest: prepared.manifest, toolRunner });
    assert.deepEqual(toolRunner.usage.searches, 0);
    assert.deepEqual(toolRunner.usage.reads, 0);
  });
  assert.equal(turn.status, "completed", turn.errorCode);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.deepEqual(request.tools.map((tool: {type: string}) => tool.type).sort(), ["namespace", "web_search"]);
    const namespace = request.tools.find((tool: {type: string}) => tool.type === "namespace");
    assert.equal(namespace.name, "page2models");
    assert.deepEqual(namespace.tools.map((tool: {name: string}) => tool.name), ["read_material"]);
  }
  assert.deepEqual(requests[1].input.slice(-4, -1), [reasoning, hosted, local]);
  const result = requests[1].input.at(-1);
  assert.equal(result.type, "function_call_output");
  assert.equal(result.call_id, local.call_id);
  assert.equal(JSON.parse(result.output).source.text, page.text);
  const fast = await prepareContext(repository, { sessionId: "session", binding: subscription, prompt: "Summarize", mode: "fast" });
  const followup = await runner.run({ ...input("fast", "Summarize"), binding: subscription }, context =>
    executeMode({ repository, context, adapter, messages: fast.messages }));
  assert.equal(followup.status, "completed", followup.errorCode);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].tools, undefined);
  assert.ok(requests[2].input.every((item: {role: string}) => ["assistant", "user"].includes(item.role)));
  await owner.release(); repository.close();
  const reopened = await TurnRepository.open(storage);
  const saved = (await reopened.getAgentState(turn.id))!;
  assert.deepEqual(saved.tools.map(tool => tool.name), ["read_material"]);
  assert.deepEqual(saved.sources.map(source => source.kind), ["material_excerpt"]);
  assert.deepEqual(saved.transcript?.pendingCalls, []);
  assert.deepEqual(saved.transcript?.items.at(-1), message);
  assert.equal((await reopened.getTurn(turn.id))?.output, message.content[0].text);
  reopened.close();
});

test("subscription Think keeps capability, authentication and network failures distinct without running local search", async () => {
  const cases: [string, () => Response][] = [
    ["hosted_web_search_unavailable", () => Response.json({ error: {
      code: "invalid_request_error", message: "Web search is not supported by this model.",
    } }, { status: 400 })],
    ["auth_required", () => new Response(null, { status: 401 })],
    ["provider_unavailable", () => { throw new TypeError("network unavailable"); }],
    ["unsupported_tool_call", () => call("siwc", searchCall)],
  ];
  for (const [expected, respond] of cases) {
    const { repository, owner, runner } = await setup();
    let requests = 0, localCalls = 0;
    const adapter = createProviderAdapter({ protocol: "siwc", getCredential: () => "fixture",
      fetch: async () => { requests++; return respond(); } });
    const turn = await runner.run({ ...input(), binding: { ...binding, connectionRevisionId: "siwc:account" } },
      context => executeMode({ repository, context, adapter, messages: [{ role: "user", content: "Search the docs" }],
        toolRunner: { execute: async () => { localCalls++; throw new Error("unexpected local call"); } } }));
    assert.equal(turn.errorCode, expected);
    assert.equal(requests, 1);
    assert.equal(localCalls, 0);
    await owner.release(); repository.close();
  }
});

test("Think draft mode survives reopening", async () => {
  const { repository, owner } = await setup();
  await repository.saveDraftState("session", { text: "Keep my question", materials: [], mode: "think" });
  assert.deepEqual(await repository.getDraftState("session"), { text: "Keep my question", materials: [], mode: "think" });
  await repository.saveDraft("session", "Edited question");
  assert.equal((await repository.getDraftState("session")).mode, "think");
  assert.equal((await repository.getDraftState("legacy")).mode, "fast");
  assert.deepEqual(await repository.listTurns(), []);
  await owner.release(); repository.close();
});

test("request id replay cannot change frozen mode", async () => {
  const { repository, owner, runner } = await setup(); const request = input("fast");
  await runner.run(request, async () => {});
  await assert.rejects(runner.run({ ...request, mode: "think" }, async () => { assert.fail("must not execute"); }), /request_id_conflict/);
  assert.equal((await repository.listTurns())[0].mode, "fast");
  await owner.release(); repository.close();
});

test("Fast rejects unexpected tool calls without invoking the tool executor", async () => {
  const { repository, owner, runner } = await setup(); let toolCalls = 0;
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://api.example.com/v1", getCredential: () => "SECRET", fetch: async () => call("responses", searchCall) });
  const turn = await runner.run(input("fast"), context => executeMode({ repository, context, adapter, messages: [{ role: "user", content: "Hello" }],
    toolRunner: { execute: async () => { toolCalls++; return { status: "succeeded", sources: [], output: "unused" }; } } }));
  assert.equal(turn.status, "failed"); assert.equal(turn.errorCode, "fast_tool_call_received"); assert.equal(toolCalls, 0);
  await owner.release(); repository.close();
});

test("cancelling a pending tool closes its persisted status and prevents late continuation", async () => {
  const { repository, owner, runner } = await setup(); const started = deferred(), release = deferred(); let requests = 0;
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://api.example.com/v1", getCredential: () => "SECRET", fetch: async () => { requests++; return call("responses", searchCall); } });
  const task = runner.run(input(), context => executeMode({ repository, context, adapter, messages: [{ role: "user", content: "Question" }], toolRunner: {
    execute: async () => { started.resolve(); await release.promise; return { status: "succeeded", sources: [], output: "late result" }; },
  } }));
  await started.promise; runner.cancel(); const turn = await task;
  assert.equal(turn.status, "cancelled");
  assert.equal((await repository.getAgentState(turn.id))!.tools[0].status, "cancelled");
  // Let the ignored-abort tool resolve after cancellation to expose late continuation bugs.
  release.resolve(); await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(requests, 1); assert.equal((await repository.getAgentState(turn.id))!.tools[0].output, undefined);
  const next = await prepareContext(repository, { sessionId: "session", binding, prompt: "Next", mode: "fast" });
  assert.deepEqual(next.messages, [{ role: "user", content: "Next" }]);
  await owner.release(); repository.close();
});

test("tool result persistence failure prevents model continuation and keeps failed state", async () => {
  const { repository, owner, runner } = await setup(); let requests = 0;
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://api.example.com/v1", getCredential: () => "SECRET", fetch: async () => { requests++; return call("responses", searchCall); } });
  // Fail the result write, after the tool has already started, at the persistence boundary.
  const original = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, ...rest) {
    if (this.name === "agentStates" && value.tools?.some((tool: { output?: string }) => tool.output)) throw new DOMException("Quota", "QuotaExceededError");
    return original.call(this, value, ...rest);
  };
  let turn;
  try { turn = await runner.run(input(), context => executeMode({ repository, context, adapter, messages: [{ role: "user", content: "Question" }],
    toolRunner: { execute: async () => ({ status: "succeeded", sources: [], output: "Must not reach model" }) } })); }
  finally { IDBObjectStore.prototype.put = original; }
  assert.equal(turn.status, "failed"); assert.equal(turn.errorCode, "history_write_failed"); assert.equal(requests, 1);
  assert.equal((await repository.getAgentState(turn.id))!.tools[0].status, "failed");
  await owner.release(); repository.close();
});

test("Think can answer directly without forcing search", async () => {
  const { repository, owner, runner } = await setup(); let tools = 0;
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://api.example.com/v1", getCredential: () => "SECRET", fetch: async () => answer("responses", "Sufficient evidence.") });
  const turn = await runner.run(input(), context => executeMode({ repository, context, adapter, messages: [{ role: "user", content: "Question" }],
    toolRunner: { execute: async () => { tools++; throw new Error(); } } }));
  assert.equal(turn.status, "completed"); assert.equal(turn.mode, "think"); assert.equal(tools, 0);
  assert.deepEqual((await repository.getAgentState(turn.id))!.tools, []);
  await owner.release(); repository.close();
});

test("round and total-call budgets remain cumulative across model continuation", async () => {
  // Small batches exhaust rounds; a larger batch exhausts the independent total-call cap.
  for (const batch of [1, 7]) {
    const { repository, owner, runner } = await setup(); let requests = 0, executed = 0;
    const adapter: ProviderAdapter = {
      async request(request) {
        requests++;
        const calls = Array.from({ length: batch }, (_, index) => ({ ...searchCall, id: `round-${requests}-${index}` }));
        const transcript = { protocol: "responses" as const, items: [...(request.transcript?.items ?? []),
          ...calls.map(call => ({ type: "function_call" as const, call_id: call.id, name: call.name, arguments: call.arguments }))], pendingCalls: calls };
        return { calls, transcript };
      },
      appendToolResults: createProviderAdapter({ protocol: "responses", baseUrl: "https://api.example.com/v1", getCredential: () => "unused" }).appendToolResults,
    };
    const turn = await runner.run(input(), context => executeMode({ repository, context, adapter, messages: [{ role: "user", content: "Question" }],
      toolRunner: { execute: async () => { executed++; return { status: "failed", sources: [], errorCode: "search_budget_exceeded", output: '{"error":"search_budget_exceeded"}' }; } } }));
    assert.equal(turn.status, "failed");
    assert.equal(turn.errorCode, batch === 1 ? "agent_round_budget_exceeded" : "agent_tool_budget_exceeded");
    assert.equal(executed, batch === 1 ? 6 : 7); assert.equal(requests, batch === 1 ? 7 : 2);
    await owner.release(); repository.close();
  }
});

test("tool output and growing input budgets stop before another model request", async () => {
  // The Unicode case distinguishes UTF-8 output bytes from JavaScript character counts.
  for (const { output, question, error } of [
    { output: "x".repeat(12_001), question: "Question", error: "tool_output_budget_exceeded" },
    { output: "汉".repeat(4001), question: "Question", error: "tool_output_budget_exceeded" },
    { output: "x".repeat(8000), question: "q".repeat(94_000), error: "agent_input_budget_exceeded" },
  ]) {
    const { repository, owner, runner } = await setup(); let requests = 0;
    const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://api.example.com/v1", getCredential: () => "SECRET", fetch: async () => { requests++; return call("responses", searchCall); } });
    const turn = await runner.run(input(), context => executeMode({ repository, context, adapter,
      messages: [{ role: "user", content: question }],
      toolRunner: { execute: async () => ({ status: "succeeded", sources: [], output }) } }));
    assert.equal(turn.status, "failed"); assert.equal(turn.errorCode, error);
    assert.equal(requests, 1); assert.equal((await repository.getAgentState(turn.id))!.tools[0].status, "succeeded");
    await owner.release(); repository.close();
  }
});

test("recovery closes persisted running tools as interrupted without provider replay", async () => {
  const { repository, owner, runner } = await setup();
  let turn = (await repository.startTurn(input())).turn;
  turn = await repository.appendEvent({ protocolVersion: 1, requestId: turn.requestId, sessionId: turn.sessionId, turnId: turn.id, eventSeq: 1, type: "started", at: 100 });
  await repository.saveAgentState({ turnId: turn.id, sessionId: turn.sessionId, requests: [], sources: [], tools: [{ callId: "pending", name: "web_search", arguments: "{}", status: "started", startedAt: 100 }] });
  await runner.recover();
  assert.equal((await repository.getTurn(turn.id))!.status, "interrupted");
  assert.equal((await repository.getAgentState(turn.id))!.tools[0].status, "interrupted");
  let executions = 0;
  await runner.run({ ...input(), requestId: turn.requestId }, async () => { executions++; });
  assert.equal(executions, 0);
  await assert.rejects(repository.saveAgentState({ turnId: turn.id, sessionId: turn.sessionId, requests: [], sources: [], tools: [] }), /turn_already_terminal/);
  await owner.release(); repository.close();
});

test("tool failure is preserved while Think may answer the supported portion", async () => {
  const { repository, owner, runner } = await setup(); let requests = 0;
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://api.example.com/v1", getCredential: () => "SECRET", fetch: async (_url, init) => {
    requests++;
    if (requests === 1) return call("responses", searchCall);
    assert.ok(String(init?.body).includes("external_permission_required"));
    return answer("responses", "Search failed; I can only explain the current material.");
  } });
  const turn = await runner.run(input(), context => executeMode({ repository, context, adapter, messages: [{ role: "user", content: "Question" }],
    toolRunner: { execute: async () => ({ status: "failed", sources: [], errorCode: "external_permission_required", output: '{"error":"external_permission_required"}' }) } }));
  assert.equal(turn.status, "completed"); assert.equal(turn.mode, "think");
  assert.equal((await repository.getAgentState(turn.id))!.tools[0].status, "failed");
  assert.deepEqual((await repository.getAgentState(turn.id))!.sources, []);
  await owner.release(); repository.close();
});

test("replayed call IDs return the persisted result without new tool I/O", async () => {
  // Cached successes and saved failures must both avoid repeating external tool I/O.
  for (const failed of [false, true]) {
    const { repository, owner, runner } = await setup(); let requests = 0, tools = 0;
    const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://api.example.com/v1", getCredential: () => "SECRET", fetch: async (_url, init) => {
      requests++;
      if (requests <= 2) return call("responses", searchCall);
      const body = JSON.parse(String(init?.body));
      assert.equal(body.input.filter((item: { type?: string }) => item.type === "function_call").length, 1, "protocol transcript is paired and deduplicated");
      return answer("responses", "Finished with the saved result.");
    } });
    const turn = await runner.run(input(), context => executeMode({ repository, context, adapter, messages: [{ role: "user", content: "Question" }],
      toolRunner: { execute: async () => { tools++; return failed ? { status: "failed", sources: [], output: '{"error":"tool_network_error"}', errorCode: "tool_network_error" } :
        { status: "succeeded", sources: [], output: '{"ok":true}' }; } } }));
    assert.equal(turn.status, "completed"); assert.equal(tools, 1); assert.equal(requests, 3);
    assert.deepEqual((await repository.getAgentState(turn.id))!.tools.map(tool => tool.status), failed ? ["failed", "failed"] : ["succeeded", "cached"]);
    await owner.release(); repository.close();
  }
});

test("a continuation rejected by credential or permission checks leaves fetched sources unconfirmed", async () => {
  const { repository, owner, runner } = await setup(); let credentials = 0, network = 0;
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://api.example.com/v1",
    getCredential: () => { if (++credentials === 2) throw new ExecutionError("api_permission_required"); return "SECRET"; },
    fetch: async () => { network++; return call("responses", searchCall); },
  });
  const turn = await runner.run(input(), context => executeMode({ repository, context, adapter, messages: [{ role: "user", content: "Question" }],
    toolRunner: new ToolRunner({ turnId: context.turn.id, searchKey: "SEARCH_SECRET", materials: [], hasPermission: async () => true,
      fetch: async () => Response.json({ web: { results: [{ url: "https://docs.example.com/v2/cancel", title: "Cancellation", description: "FETCHED_BUT_NOT_RECEIVED summary." }] } }),
    }) }));
  assert.equal(turn.status, "failed"); assert.equal(turn.errorCode, "api_permission_required");
  assert.equal(credentials, 2); assert.equal(network, 1);
  const state = (await repository.getAgentState(turn.id))!;
  assert.equal(state.requests.length, 2); assert.deepEqual(state.requests.map(request => request.status), ["completed", "prepared"]);
  assert.equal(state.sources.length, 1); assert.equal(state.tools[0].status, "succeeded");
  assert.equal(state.requests[1].sources.length, 1, "prepared request retains its intended source manifest for audit");
  assert.deepEqual(state.requests.filter(request => request.status === "completed").flatMap(request => request.sources), []);

  // Also guard historical data: a completed turn with only a prepared (or old
  // status-less) manifest must not claim its fetched sources reached the model.
  let legacyTurn = (await repository.startTurn(input("think", "Legacy question"))).turn;
  legacyTurn = await repository.appendEvent({ protocolVersion: 1, requestId: legacyTurn.requestId, sessionId: legacyTurn.sessionId,
    turnId: legacyTurn.id, eventSeq: 1, type: "started", at: Date.now() });
  const source = { ...state.sources[0], id: `${legacyTurn.id}:E1`, sourceId: `${legacyTurn.id}:E1`, turnId: legacyTurn.id };
  const legacyState = snapshotAgentState({ turnId: legacyTurn.id, sessionId: legacyTurn.sessionId, tools: [], sources: [source],
    requests: [{ index: 0, at: Date.now(), inputChars: 20, sources: [externalManifest(source)] }] } as unknown as AgentState);
  assert.equal(legacyState.requests[0].status, "prepared");
  await repository.saveAgentState(legacyState);
  await repository.appendEvent({ protocolVersion: 1, requestId: legacyTurn.requestId, sessionId: legacyTurn.sessionId,
    turnId: legacyTurn.id, eventSeq: 2, type: "completed", at: Date.now() });
  const next = await prepareContext(repository, { sessionId: "session", binding, prompt: "Next", mode: "fast" });
  assert.equal(JSON.stringify(next.messages).includes("FETCHED_BUT_NOT_RECEIVED"), false);
  assert.equal(next.manifest.some(entry => entry.sourceId === source.id), false);
  await owner.release(); repository.close();
});
