/** Use the sidebar's actual permission and execution bridges with an offline provider. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import "fake-indexeddb/auto";
import { CredentialVault } from "../src/auth/credential-vault";
import { startWorkerTurn, subscribeExecutionChanges, type StartWorkerTurnInput } from "../src/execution/bridge";
import { authorizeSend } from "../src/execution/preflight";
import { TurnRepository } from "../src/execution/repository";
import { getCurrentPage } from "../src/pages/bridge";
import { captureSelectedPage } from "../src/pages/sidebar-bridge";
import { ConnectionStore, createConnectionRevision, type ConnectionRevision } from "../src/providers/connections";
import { harness } from "./fixtures/page-worker";
import { until } from "./fixtures/mounted-sidebar";

const origin = "https://models.example.test";
const settings = { baseUrl: origin + "/v1", label: "Fixture", modelId: "test-model" };
const prompt = "What does the document say?";
const submission = (connection: ConnectionRevision, mode: "fast" | "think"): StartWorkerTurnInput => ({
  requestId: crypto.randomUUID(), sessionId: connection.id, connection, mode, prompt, materials: [],
});

async function fixture(t: TestContext, reply: () => Response) {
  const h = await harness();
  const calls: { url: string; body: string; headers: Headers }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body), headers: new Headers(init.headers) });
    return reply();
  });
  if (!navigator.locks) {
    Object.defineProperty(navigator, "locks", { configurable: true, value: {
      request: async (name: string, options: object | (() => unknown), callback: (lock: object) => unknown) =>
        typeof options === "function" ? options() : callback({ name }),
    } });
    t.after(() => { Reflect.deleteProperty(navigator, "locks"); });
  }
  const repo = await TurnRepository.open();
  const vault = new CredentialVault(() => h.api.storage);
  await vault.open();
  const finished = new Set<string>();
  const unsubscribe = subscribeExecutionChanges(event => {
    if (event.type === "turn_finished") finished.add(event.turnId);
  });
  t.after(async () => {
    unsubscribe();
    await h.request("dispose", { channel: "page2models.execution" });
    vault.dispose();
    repo.close();
  });
  const send = async (input: StartWorkerTurnInput) => {
    const before = finished.size;
    await startWorkerTurn(input);
    await until(() => finished.size > before, "worker completed the request");
    const saved = (await repo.listTurns(input.sessionId)).at(-1)!;
    assert.equal(saved.status, "completed", saved.errorCode);
    assert.ok(finished.has(saved.id));
    return saved;
  };
  return { h, repo, vault, calls, send };
}

const replies = {
  "chat-completions": { choices: [{ message: { role: "assistant", content: "Chat reply" }, finish_reason: "stop" }] },
  anthropic: { type: "message", role: "assistant", content: [{ type: "text", text: "Claude reply" }], stop_reason: "end_turn" },
  gemini: { candidates: [{ content: { role: "model", parts: [{ text: "Gemini reply" }] }, finishReason: "STOP" }] },
};

for (const [protocol, route, header, expected] of [
  ["chat-completions", "/chat/completions", "authorization", "Chat reply"],
  ["anthropic", "/messages", "x-api-key", "Claude reply"],
  ["gemini", "/models/test-model:generateContent", "x-goog-api-key", "Gemini reply"],
] as const) {
  test(protocol + " rejects Think before authorization or dispatch, then sends a Fast page once", async t => {
    const { h, repo, vault, calls, send } = await fixture(t, () => Response.json(replies[protocol]));
    const connection = createConnectionRevision({ ...settings, protocol, toolsEnabled: false, stream: false });
    if (protocol === "chat-completions") assert.equal(connection.chatVersion, 1);
    await new ConnectionStore().save(connection);
    await vault.set("api:" + connection.id, "offline-key");
    await repo.saveDraft(connection.id, prompt);
    const page = (await getCurrentPage())!;
    for (const revision of [connection, { ...connection, toolsEnabled: true }]) {
      // Test the worker independently of the UI check, including a forged capability.
      const blocked = /think_tools_unavailable|hosted_web_search_unavailable/;
      await assert.rejects(authorizeSend([page], revision, "think", true), blocked);
      await assert.rejects(startWorkerTurn(submission(revision, "think")), blocked);
    }
    assert.deepEqual(h.permissionRequests, []);
    assert.equal(h.injectionCalls, 0);
    assert.equal(await repo.getDraft(connection.id), prompt);
    assert.deepEqual(await repo.listTurns(connection.id), []);
    assert.equal(calls.length, 0);

    await authorizeSend([page], connection, "fast", true);
    assert.deepEqual(h.permissionRequests, [[page.origin + "/*", origin + "/*"]]);
    const material = await captureSelectedPage(page.identity, { recipient: origin, mode: "fast", confirmed: true, rememberSite: false });
    const saved = await send({ ...submission(connection, "fast"), materials: [material], pageIdentities: [page.identity] });
    assert.equal(saved.output, expected);
    assert.equal(saved.mode, "fast");
    const audit = await repo.getAgentState(saved.id);
    assert.equal(audit?.transcript?.protocol, protocol);
    assert.deepEqual(audit?.tools, []);
    assert.equal(audit?.requests.length, 1);
    assert.equal(audit?.requests[0].sources[0].materialVersionId, material.id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, settings.baseUrl + route);
    assert.equal(calls[0].headers.get(header), (protocol === "chat-completions" ? "Bearer " : "") + "offline-key");
    assert.match(calls[0].body, /Document A body/);
    assert.equal(JSON.parse(calls[0].body).tools, undefined);
    assert.equal(JSON.parse(calls[0].body).stream, protocol === "gemini" ? undefined : false);

    h.origins.delete(origin + "/*");
    await assert.rejects(startWorkerTurn(submission(connection, "fast")), /api_permission_required/);
    assert.equal(calls.length, 1);
  });
}

test("legacy Chat cannot authorize or dispatch even with a key, site permission and a saved draft", async t => {
  const { h, repo, vault, calls } = await fixture(t, () => assert.fail("legacy request"));
  const { chatVersion: _version, ...legacy } = createConnectionRevision({ ...settings, protocol: "chat-completions", toolsEnabled: false });
  // Simulate an actual pre-migration revision. New saves always have a version.
  h.local["page2models.connectionRevisions"] = [legacy];
  assert.deepEqual(await new ConnectionStore().list(), [legacy]);
  h.origins.add(origin + "/*");
  await vault.set("api:" + legacy.id, "old-key");
  const keyReads = t.mock.method(CredentialVault.prototype, "get");
  await repo.saveDraft(legacy.id, prompt);
  for (const mode of ["fast", "think"] as const) {
    await assert.rejects(authorizeSend([(await getCurrentPage())!], legacy, mode, true), /legacy_connection_read_only/);
    await assert.rejects(startWorkerTurn(submission(legacy, mode)), /legacy_connection_read_only/);
  }
  await assert.rejects(startWorkerTurn(submission({ ...legacy, chatVersion: 1 }, "fast")), /connection_unavailable/);
  assert.equal(keyReads.mock.callCount(), 0);
  assert.deepEqual(h.permissionRequests, []);
  assert.equal(calls.length, 0);
  assert.equal(await repo.getDraft(legacy.id), prompt);
  assert.deepEqual(await repo.listTurns(legacy.id), []);
});

test("changing the saved protocol, route, model or streaming mode cannot reuse a connection key", async t => {
  const { h, repo, vault, calls } = await fixture(t, () => assert.fail("unexpected provider request"));
  const connection = createConnectionRevision({ ...settings, protocol: "anthropic", toolsEnabled: false });
  const store = new ConnectionStore();
  await store.save(connection);
  await vault.set("api:" + connection.id, "offline-key");
  h.origins.add(origin + "/*");
  const keyReads = t.mock.method(CredentialVault.prototype, "get");
  for (const changes of [{ protocol: "gemini" }, { protocol: "chat-completions", chatVersion: 1 },
    { baseUrl: origin + "/v2" }, { modelId: "other-model" }, { stream: false }] as const) {
    await assert.rejects(startWorkerTurn(submission({ ...connection, ...changes }, "fast")), /connection_unavailable/);
  }
  const forged = { ...connection, protocol: "responses" as const, toolsEnabled: true };
  await assert.rejects(startWorkerTurn(submission(forged, "think")), /connection_unavailable/);
  await store.remove(connection.id);
  await assert.rejects(startWorkerTurn(submission(connection, "fast")), /connection_unavailable/);
  assert.equal(keyReads.mock.callCount(), 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(await repo.listTurns(connection.id), []);
});

test("Responses still offers hosted search and local reads only when sending in Think", async t => {
  const { vault, calls, send } = await fixture(t, () => new Response([
    { type: "response.output_text.delta", delta: "Responses reply" }, { type: "response.completed" },
  ].map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } }));
  const connection = createConnectionRevision({ ...settings, protocol: "responses", toolsEnabled: true });
  await new ConnectionStore().save(connection);
  await vault.set("api:" + connection.id, "responses-key");
  for (const mode of ["fast", "think"] as const) {
    await authorizeSend([], connection, mode, true);
    const saved = await send(submission(connection, mode));
    assert.equal(saved.output, "Responses reply");
    assert.equal(calls.at(-1)!.url, settings.baseUrl + "/responses");
  }
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[0].body).tools, undefined);
  const { tools } = JSON.parse(calls[1].body);
  assert.deepEqual(tools.map((tool: { name?: string; type: string }) => tool.name ?? tool.type), ["web_search", "read_material"]);
});
