/** Offline integration of credential renewal, response streaming, history, and context isolation. */
import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { ExecutionOwner } from "../src/execution/owner";
import { TurnRepository } from "../src/execution/repository";
import { TaskRunner } from "../src/execution/runner";
import { prepareContext } from "../src/execution/context";
import { TokenSession } from "../src/auth/token-session";
import { executeResponse, RESOURCE, TOKEN } from "../src/auth/protocol";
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
const identity = { clientId: "issued-fixture-client", subject: "fixture-subject", nonce: "fixture-nonce" };
const registrationId = `${identity.clientId}:${identity.subject}`;
const binding = { connectionRevisionId: `siwc:${registrationId}`, accountRegistrationId: registrationId, modelId: "fixture-model" };
const tokenResponse = {
  access_token: "fixture-access-original", refresh_token: "fixture-refresh-original", token_type: "Bearer", expires_in: 3600,
  scope: "resource.invoke chatgpt.tokens.use.direct",
};
/** Feed protocol events without closing the connection to test terminal-event handling. */
function sse(events: object[]): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(controller) {
    for (const event of events) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    // Deliberately leave the transport open: the terminal event is sufficient.
  } });
}

test("offline integration: refresh replacement authenticates inference; reload restores history but never credentials", async () => {
  const factory = new IDBFactory(), manager = locks(), name = crypto.randomUUID();
  let now = 1_000_000, refreshes = 0, inferences = 0;
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url) === TOKEN) {
      refreshes++;
      assert.equal((init!.body as URLSearchParams).get("refresh_token"), tokenResponse.refresh_token);
      assert.equal((init!.body as URLSearchParams).get("client_id"), identity.clientId);
      assert.equal((init!.body as URLSearchParams).get("resource"), RESOURCE);
      assert.equal((init!.body as URLSearchParams).has("scope"), false);
      return Response.json({ ...tokenResponse, access_token: "fixture-access-replacement", refresh_token: "fixture-refresh-replacement" });
    }
    assert.equal(String(url), `${RESOURCE}/responses`);
    const body = JSON.parse(init!.body as string);
    assert.equal(new Headers(init!.headers).get("Authorization"), "Bearer fixture-access-replacement");
    assert.equal(body.store, false); assert.equal(body.stream, true); assert.equal(body.model, binding.modelId);
    assert.equal(body.previous_response_id, undefined);
    inferences++;
    return new Response(sse([{ type: "response.output_text.delta", delta: "Fixture response" }, { type: "response.completed" }]), { headers: { "content-type": "text/event-stream" } });
  };
  const credentials = new TokenSession({ now: () => now, fetch: fetcher });
  credentials.install(tokenResponse, identity);
  // Advance into the refresh window so inference must use the replacement access token.
  now += 3_540_000;
  let repository = await TurnRepository.open({ indexedDB: factory, name });
  let owner = (await ExecutionOwner.acquire({ locks: manager }))!;
  const runner = new TaskRunner({ repository, owner });
  const prepared = await prepareContext(repository, { sessionId: "session", registrationId, modelId: binding.modelId, prompt: "Test renewal" });
  const turn = await runner.run({ requestId: "once", sessionId: "session", binding: prepared.binding, prompt: "Test renewal" }, async ({ signal, onDelta, turn }) => {
    assert.equal((await repository.getTurn(turn.id))?.status, "running");
    await executeResponse({ accessToken: await credentials.accessToken(), model: binding.modelId, input: prepared.messages, signal, onDelta, fetch: fetcher });
  });
  assert.equal(turn.status, "completed"); assert.equal(turn.output, "Fixture response");
  assert.equal(refreshes, 1); assert.equal(inferences, 1); assert.equal(credentials.status().refreshCount, 1);
  const saved = JSON.stringify({ turns: await repository.listTurns(), events: await repository.listEvents(turn.id), sessions: await repository.listSessions() });
  for (const secret of [tokenResponse.access_token, tokenResponse.refresh_token, "fixture-access-replacement", "fixture-refresh-replacement", identity.nonce]) assert.equal(saved.includes(secret), false);
  await runner.dispose(); credentials.clear(); repository.close(); await owner.release();
  // Model a new page instance: durable history survives, but credential memory does not.
  repository = await TurnRepository.open({ indexedDB: factory, name });
  owner = (await ExecutionOwner.acquire({ locks: manager }))!;
  const restored = new TaskRunner({ repository, owner });
  assert.deepEqual(await restored.recover(), []);
  assert.equal((await repository.getTurn(turn.id))?.output, "Fixture response");
  assert.equal(new TokenSession().status().state, "signed_out");
  assert.equal(inferences, 1);
  await restored.dispose(); repository.close(); await owner.release();
});

test("offline integration: destroying an execution context cancels SSE and preserves partial history without replay", async () => {
  const factory = new IDBFactory(), manager = locks(), name = crypto.randomUUID();
  const repository = await TurnRepository.open({ indexedDB: factory, name });
  const owner = (await ExecutionOwner.acquire({ locks: manager }))!;
  let durable!: () => void, networkCalls = 0, streamCancelled = false;
  const partialSaved = new Promise<void>(resolve => { durable = resolve; });
  const runner = new TaskRunner({ repository, owner, flushMs: 0, onChange: turn => { if (turn.output === "partial") durable(); } });
  const promise = runner.run({ requestId: "interrupted", sessionId: "session", binding, prompt: "Long request" }, ({ signal, onDelta }) => executeResponse({
    accessToken: "fixture-access", model: binding.modelId, input: [{ role: "user", content: "Long request" }], signal, onDelta,
    fetch: async () => { networkCalls++; return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"partial"}\n\n')); },
      cancel() { streamCancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } }); },
  }));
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
  const prepared = await prepareContext(repository, { sessionId: "B", registrationId, modelId: binding.modelId, prompt: "Follow-up B" });
  assert.deepEqual(prepared.messages.map(value => value.content), ["Question B", "Answer B", "Follow-up B"]);
  await assert.rejects(prepareContext(repository, { sessionId: "B", registrationId: "another-account", modelId: binding.modelId, prompt: "Follow-up" }), /session_binding_mismatch/);
  await assert.rejects(prepareContext(repository, { sessionId: "B", registrationId, modelId: "another-model", prompt: "Follow-up" }), /session_binding_mismatch/);
  await repository.saveDraft("B", "unsent question");
  assert.equal(await repository.getDraft("A"), ""); assert.equal(await repository.getDraft("B"), "unsent question");
  await runner.dispose(); repository.close(); await owner.release();
});

test("diagnostics export stage evidence without chat, identity or credential fields", () => {
  const diagnostics = new Diagnostics();
  diagnostics.record("refresh", "pass", "replacement_tokens_installed");
  diagnostics.record("inference", "pass", "completed");
  const value = JSON.parse(diagnostics.export());
  assert.equal(value.evidence, "interactive_development_session");
  assert.deepEqual(Object.keys(value.records[0]).sort(), ["at", "code", "result", "stage"]);
  assert.equal(value.officialSupport, "not_established_for_browser_only_flow");
});
