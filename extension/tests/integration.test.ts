/** Offline integration of API key authentication, response streaming, history, and context isolation. */
import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { ExecutionOwner } from "../src/execution/owner";
import { TurnRepository } from "../src/execution/repository";
import { TaskRunner } from "../src/execution/runner";
import { prepareContext } from "../src/execution/context";
import { createProviderAdapter } from "../src/providers/adapter";
import { Diagnostics } from "../src/diagnostics";

/** Simulate one exclusive origin owner across page teardown and reacquisition. */
function locks(): Pick<LockManager, "request"> {
  let occupied = false;
  return { async request(_name: string, _options: unknown, callback: (lock: object | null) => Promise<void>) {
    if (occupied) return callback(null);
    occupied = true;
    try { return await callback({}); } finally { occupied = false; }
  } } as Pick<LockManager, "request">;
}
const binding = { connectionRevisionId: "api:revision", accountRegistrationId: "api:account", modelId: "fixture-model" };
const baseUrl = "https://models.example.test/v1";
/** Feed protocol events without closing the connection to test terminal-event handling. */
function sse(events: object[]): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(controller) {
    for (const event of events) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    // Deliberately leave the transport open: the terminal event is sufficient.
  } });
}

test("an API key authenticates a Responses request and reopening history never replays it", async () => {
  const factory = new IDBFactory(), manager = locks(), name = crypto.randomUUID();
  let inferences = 0;
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl, getCredential: () => "fixture-api-key",
    fetch: async (url, init) => {
      assert.equal(String(url), baseUrl + "/responses");
      const body = JSON.parse(String(init?.body));
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture-api-key");
      assert.equal(body.store, false); assert.equal(body.stream, true); assert.equal(body.model, binding.modelId);
      assert.deepEqual(body.input, [{ role: "user", content: "Read the page" }]);
      inferences++;
      return new Response(sse([{ type: "response.output_text.delta", delta: "Fixture response" }, { type: "response.completed" }]),
        { headers: { "content-type": "text/event-stream" } });
    },
  });
  const repository = await TurnRepository.open({ indexedDB: factory, name });
  const owner = (await ExecutionOwner.acquire({ locks: manager }))!;
  const runner = new TaskRunner({ repository, owner });
  const input = { requestId: "once", sessionId: "session", binding, prompt: "Read the page" };
  const prepared = await prepareContext(repository, input);
  const turn = await runner.run(input, async ({ signal, onDelta, turn }) => {
    assert.equal((await repository.getTurn(turn.id))?.status, "running");
    await adapter.request({ model: binding.modelId, messages: prepared.messages, signal, onDelta });
  });
  assert.equal(turn.status, "completed");
  const saved = JSON.stringify([await repository.listTurns(), await repository.listEvents(turn.id), await repository.listSessions()]);
  assert.ok(!saved.includes("fixture-api-key"));
  await runner.dispose(); repository.close(); await owner.release();
  const reopened = await TurnRepository.open({ indexedDB: factory, name });
  const nextOwner = (await ExecutionOwner.acquire({ locks: manager }))!;
  const restored = new TaskRunner({ repository: reopened, owner: nextOwner });
  assert.deepEqual(await restored.recover(), []);
  assert.equal((await reopened.getTurn(turn.id))?.output, "Fixture response");
  assert.equal(inferences, 1);
  await restored.dispose(); reopened.close(); await nextOwner.release();
});

test("offline integration: destroying an execution context cancels SSE and preserves partial history without replay", async () => {
  const factory = new IDBFactory(), manager = locks(), name = crypto.randomUUID();
  const repository = await TurnRepository.open({ indexedDB: factory, name });
  const owner = (await ExecutionOwner.acquire({ locks: manager }))!;
  let durable!: () => void, networkCalls = 0, streamCancelled = false;
  const partialSaved = new Promise<void>(resolve => { durable = resolve; });
  const runner = new TaskRunner({ repository, owner, flushMs: 0, onChange: turn => { if (turn.output === "partial") durable(); } });
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl, getCredential: () => "fixture-key",
    fetch: async () => { networkCalls++; return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"partial"}\n\n')); },
      cancel() { streamCancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } }); },
  });
  const promise = runner.run({ requestId: "interrupted", sessionId: "session", binding, prompt: "Long request" }, async ({ signal, onDelta }) => {
    await adapter.request({ model: binding.modelId, messages: [{ role: "user", content: "Long request" }], signal, onDelta });
  });
  // Tear down only after the partial answer is durable, while its network stream stays open.
  await partialSaved;
  await runner.dispose();
  assert.equal((await promise).status, "interrupted"); assert.equal(streamCancelled, true);
  repository.close(); await owner.release();
  const reopened = await TurnRepository.open({ indexedDB: factory, name });
  const nextOwner = (await ExecutionOwner.acquire({ locks: manager }))!;
  const recovered = new TaskRunner({ repository: reopened, owner: nextOwner });
  await recovered.recover();
  const [turn] = await reopened.listTurns();
  assert.equal(turn?.output, "partial"); assert.equal(turn?.status, "interrupted"); assert.equal(networkCalls, 1);
  await recovered.dispose(); reopened.close(); await nextOwner.release();
});

test("context preparation uses only the selected session and refuses account or model replacement", async () => {
  const repository = await TurnRepository.open({ indexedDB: new IDBFactory(), name: crypto.randomUUID() });
  const owner = (await ExecutionOwner.acquire({ locks: locks() }))!;
  const runner = new TaskRunner({ repository, owner });
  for (const id of ["A", "B"]) await runner.run({ requestId: id, sessionId: id, binding, prompt: `Question ${id}` }, async ({ onDelta }) => { onDelta(`Answer ${id}`); });
  const prepared = await prepareContext(repository, { sessionId: "B", binding, prompt: "Follow-up B" });
  assert.deepEqual(prepared.messages.map(value => value.content), ["Question B", "Answer B", "Follow-up B"]);
  await assert.rejects(prepareContext(repository, { sessionId: "B", binding: { ...binding, accountRegistrationId: "another-account" }, prompt: "Follow-up" }), /session_binding_mismatch/);
  await assert.rejects(prepareContext(repository, { sessionId: "B", binding: { ...binding, modelId: "another-model" }, prompt: "Follow-up" }), /session_binding_mismatch/);
  await repository.saveDraft("B", "unsent question");
  assert.equal(await repository.getDraft("A"), ""); assert.equal(await repository.getDraft("B"), "unsent question");
  await runner.dispose(); repository.close(); await owner.release();
});

test("diagnostics export stage evidence without chat, identity or credential fields", () => {
  const diagnostics = new Diagnostics();
  diagnostics.record("storage", "pass", "keys_restored");
  diagnostics.record("inference", "pass", "completed");
  const value = JSON.parse(diagnostics.export());
  assert.equal(value.records.length, 2);
  assert.deepEqual(Object.keys(value.records[0]).sort(), ["at", "code", "result", "stage"]);
});
