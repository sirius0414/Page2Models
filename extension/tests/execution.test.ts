/** Offline state-machine coverage for ownership, durable events, cancellation races, and failures. */
import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { ExecutionOwner } from "../src/execution/owner";
import { TurnRepository } from "../src/execution/repository";
import { TaskRunner } from "../src/execution/runner";
import { type TurnEvent, type TurnInput, type TurnRecord } from "../src/execution/types";
import { ProtocolError } from "../src/auth/protocol";
import { createProviderAdapter } from "../src/providers/adapter";
import { prepareContext } from "../src/execution/context";

const binding = { connectionRevisionId: "api:one", modelId: "model-one", accountRegistrationId: "registration-one" };
const input = (requestId = crypto.randomUUID(), sessionId = "session-one"): TurnInput => ({ requestId, sessionId, binding: { ...binding }, prompt: "Explain the selected text." });
/** Pause a specific asynchronous boundary without depending on arbitrary timing. */
const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
};

// A deterministic exclusive-lock scheduler exercises ownership transitions;
// actual navigator.locks behavior remains a separate browser validation.
function lockManager(): Pick<LockManager, "request"> {
  const held = new Set<string>();
  return {
    async request(name: string, _options: unknown, callback: (lock: { name: string } | null) => Promise<unknown>) {
      if (held.has(name)) return callback(null);
      held.add(name);
      try { return await callback({ name }); } finally { held.delete(name); }
    },
  } as Pick<LockManager, "request">;
}
/** Isolate each runner with a fresh database and deterministic lock manager. */
async function setup() {
  const repository = await TurnRepository.open({ name: crypto.randomUUID(), indexedDB: new IDBFactory() });
  const owner = (await ExecutionOwner.acquire({ locks: lockManager() }))!;
  return { repository, owner, runner: new TaskRunner({ repository, owner, flushMs: 5 }) };
}
/** Construct the next valid transition, allowing tests to override one invariant at a time. */
function event(turn: TurnRecord, type: TurnEvent["type"], extra: Partial<TurnEvent> = {}): TurnEvent {
  return { protocolVersion: 1, requestId: turn.requestId, sessionId: turn.sessionId, turnId: turn.id, eventSeq: turn.eventSeq + 1, type, at: Date.now(), ...extra };
}

test("the same origin gets one execution owner, independent of any Worker", async () => {
  const locks = lockManager();
  const first = (await ExecutionOwner.acquire({ locks }))!;
  assert.equal(first.held, true);
  assert.equal(await ExecutionOwner.acquire({ locks }), null);
  await first.release();
  assert.throws(() => first.assertHeld(), /execution_owner_lost/);
  const second = (await ExecutionOwner.acquire({ locks }))!;
  assert.equal(second.held, true);
  await second.release();
});

test("commits frozen binding, prompt and turn before calling a provider", async () => {
  const { repository, owner, runner } = await setup();
  const request = input();
  request.reasoningEffort = "high";
  const seen = deferred();
  const run = runner.run(request, async ({ turn, onDelta }) => {
    const durable = await repository.getTurn(turn.id);
    assert.equal(durable?.status, "running");
    assert.equal(durable?.reasoningEffort, "high");
    assert.equal((await repository.listSessions())[0]?.binding.modelId, "model-one");
    assert.equal(turn.prompt, "Explain the selected text.");
    onDelta("你好"); onDelta(" world"); seen.resolve();
  });
  // Caller mutations after run() must not alter the input snapshot or durable binding.
  request.binding.modelId = "replaced-after-send";
  request.prompt = "mutated";
  request.reasoningEffort = "low";
  await seen.promise;
  const turn = await run;
  assert.equal(turn.output, "你好 world");
  assert.equal(turn.status, "completed");
  assert.equal(turn.binding.modelId, "model-one");
  const events = await repository.listEvents(turn.id);
  assert.deepEqual(events.map(x => x.eventSeq), [0, 1, 2, 3]);
  assert.deepEqual(events.map(x => x.type), ["created", "started", "delta", "completed"]);
  await owner.release(); repository.close();
});

test("request IDs are idempotent while running and after completion", async () => {
  const { repository, owner, runner } = await setup();
  const gate = deferred(); const entered = deferred(); const request = input(); let calls = 0;
  const execute = async () => { calls++; entered.resolve(); await gate.promise; };
  const first = runner.run(request, execute);
  assert.equal(runner.run(request, execute), first);
  await entered.promise;
  await assert.rejects(runner.run({ ...request, prompt: "different" }, execute), /request_id_conflict/);
  await assert.rejects(runner.run({ ...request, reasoningEffort: "medium" }, execute), /request_id_conflict/);
  gate.resolve();
  const result = await first;
  const replay = await runner.run(request, execute);
  assert.equal(replay.id, result.id); assert.equal(calls, 1);
  await assert.rejects(runner.run({ ...request, sessionId: "other" }, execute), /request_id_conflict/);
  await assert.rejects(runner.run({ ...request, reasoningEffort: "medium" }, execute), /request_id_conflict/);
  assert.equal(calls, 1);
  await owner.release(); repository.close();
});

test("another model, revision or registration cannot silently replace a session binding", async () => {
  const { repository, owner, runner } = await setup(); let calls = 0;
  await runner.run(input(), async () => { calls++; });
  for (const key of ["modelId", "connectionRevisionId", "accountRegistrationId"] as const) {
    const request = input(); request.binding[key] = "other";
    await assert.rejects(runner.run(request, async () => { calls++; }), /session_binding_mismatch/);
  }
  assert.equal(calls, 1); assert.equal((await repository.listTurns()).length, 1);
  await owner.release(); repository.close();
});

test("sessions execute concurrently, enforce global request identity, and cancel independently", async t => {
  const { repository, owner, runner } = await setup();
  t.after(async () => { await runner.dispose(); await owner.release(); repository.close(); });
  const a = input(undefined, "A"), b = input(undefined, "B");
  const enteredA = deferred(), enteredB = deferred(), release = deferred();
  const first = runner.run(a, async ({ onDelta }) => { onDelta("partial"); enteredA.resolve(); await release.promise; });
  const second = runner.run(b, async ({ onDelta }) => { enteredB.resolve(); await release.promise; onDelta("answer"); });
  await Promise.all([enteredA.promise, enteredB.promise]);
  assert.equal(runner.busy, true);
  assert.deepEqual(runner.runningSessionIds(), ["A", "B"]);
  assert.equal(runner.isRunning("A"), true);
  assert.equal(runner.isRunning("missing"), false);
  assert.equal(runner.run(b, async () => assert.fail()), second);
  await assert.rejects(runner.run(input(undefined, "B"), async () => assert.fail()), /execution_busy/);
  await assert.rejects(runner.run({ ...b, sessionId: "C" }, async () => assert.fail()), /request_id_conflict/);
  await assert.rejects(runner.recover(), /execution_busy/);
  runner.cancel("missing");
  runner.cancel("A");
  const cancelled = await first;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.output, "partial");
  assert.deepEqual(runner.runningSessionIds(), ["B"]);
  release.resolve();
  const completed = await second;
  assert.equal(completed.status, "completed");
  assert.equal(completed.output, "answer");
  assert.equal(runner.busy, false);
});

test("disposing a runner interrupts every active session and waits for their terminal writes", async () => {
  const { repository, owner, runner } = await setup();
  const entered = [deferred(), deferred()];
  const runs = entered.map((gate, i) => runner.run(input(undefined, String(i)), async () => {
    gate.resolve(); await new Promise(() => {});
  }));
  await Promise.all(entered.map(gate => gate.promise));
  await runner.dispose();
  assert.deepEqual(runner.runningSessionIds(), []);
  assert.deepEqual((await Promise.all(runs)).map(turn => turn.status), ["interrupted", "interrupted"]);
  assert.deepEqual((await repository.listTurns()).map(turn => turn.status), ["interrupted", "interrupted"]);
  await assert.rejects(runner.run(input(), async () => assert.fail()), /execution_owner_lost/);
  await owner.release(); repository.close();
});

test("quota failure aborts session and turn transaction and prevents a network call", async () => {
  const { repository, owner, runner } = await setup(); let calls = 0;
  // Inject quota failure inside the transaction so session and turn writes must roll back.
  const original = IDBObjectStore.prototype.add;
  IDBObjectStore.prototype.add = function (...args) {
    if (this.name === "turns") throw new DOMException("Quota exceeded", "QuotaExceededError");
    return original.apply(this, args);
  };
  try {
    await assert.rejects(runner.run(input(), async () => { calls++; }), { name: "QuotaExceededError" });
  } finally { IDBObjectStore.prototype.add = original; }
  assert.equal(calls, 0);
  assert.deepEqual(await repository.listSessions(), []);
  assert.deepEqual(await repository.listTurns(), []);
  await owner.release(); repository.close();
});

test("cancel aborts immediately, preserves prior text and ignores late executor events", async () => {
  const { repository, owner, runner } = await setup();
  const entered = deferred(); const finish = deferred();
  let emit!: (text: string) => void; let signal!: AbortSignal;
  const running = runner.run(input(), async context => {
    emit = context.onDelta; signal = context.signal;
    emit("saved before cancellation"); entered.resolve();
    await finish.promise;
    emit("LATE");
  });
  await entered.promise; runner.cancel();
  assert.equal(signal.aborted, true); emit("ALSO LATE");
  const turn = await running;
  assert.equal(turn.status, "cancelled"); assert.equal(turn.output, "saved before cancellation");
  finish.resolve(); await Promise.resolve();
  const stored = await repository.getTurn(turn.id);
  assert.equal(stored?.status, "cancelled"); assert.equal(stored?.output, turn.output);
  await owner.release(); repository.close();
});

test("an executor ignoring abort cannot hold the runner forever", async () => {
  const { repository, owner, runner } = await setup(); const entered = deferred();
  const running = runner.run(input(), async () => { entered.resolve(); await new Promise(() => {}); });
  await entered.promise; await runner.dispose();
  assert.equal((await running).status, "interrupted"); assert.equal(runner.busy, false);
  await assert.rejects(runner.run(input(), async () => {}), /execution_owner_lost/);
  await owner.release(); repository.close();
});

test("cancellation while the started record commits never invokes the provider", async () => {
  const { repository, owner } = await setup(); let calls = 0;
  const runner = new TaskRunner({ repository, owner, onChange(turn) { if (turn.status === "running") runner.cancel(); } });
  const turn = await runner.run(input(), async () => { calls++; });
  assert.equal(calls, 0); assert.equal(turn.status, "cancelled");
  await owner.release(); repository.close();
});

test("executor output is sealed before the final database writes finish", async () => {
  const { repository, owner, runner } = await setup();
  const flushing = deferred(); const releaseWrite = deferred(); let emit!: (text: string) => void;
  const original = repository.appendEvent.bind(repository);
  // Hold the final delta write after the executor settles, then attempt another callback.
  repository.appendEvent = async event => {
    if (event.type === "delta") { flushing.resolve(); await releaseWrite.promise; }
    return original(event);
  };
  const running = runner.run(input(), async ({ onDelta }) => { emit = onDelta; emit("final text"); });
  await flushing.promise; emit("late after provider settled"); releaseWrite.resolve();
  const turn = await running;
  assert.equal(turn.output, "final text"); assert.equal(turn.status, "completed");
  await owner.release(); repository.close();
});

test("Stop during the success transaction rolls it back and commits cancelled instead", async () => {
  const { repository, owner, runner } = await setup();
  // Cancel during the uncommitted success write to test rollback rather than a late Stop.
  let materializedUpdates = 0;
  const original = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (...args) {
    const request = original.apply(this, args);
    // Encrypted rows expose only indexes. Updates are started, flushed delta, then completed.
    if (this.name === "turns" && ++materializedUpdates === 3) runner.cancel();
    return request;
  };
  let turn: TurnRecord;
  try { turn = await runner.run(input(), async ({ onDelta }) => { onDelta("already streamed"); }); }
  finally { IDBObjectStore.prototype.put = original; }
  assert.equal(turn.status, "cancelled");
  assert.equal(turn.output, "already streamed");
  assert.equal((await repository.getTurn(turn.id))?.status, "cancelled");
  const events = await repository.listEvents(turn.id);
  assert.equal(events.some(event => event.type === "completed"), false);
  assert.deepEqual(events.map(event => event.eventSeq), [0, 1, 2, 3]);
  await owner.release(); repository.close();
});

test("reopening the database recovers partial output as interrupted without any replay", async () => {
  const factory = new IDBFactory(); const name = crypto.randomUUID();
  const first = await TurnRepository.open({ name, indexedDB: factory });
  let turn = (await first.startTurn(input())).turn;
  turn = await first.appendEvent(event(turn, "started"));
  turn = await first.appendEvent(event(turn, "delta", { delta: "durable partial answer" }));
  await first.saveDraft(turn.sessionId, "draft survived");
  first.close();
  const repository = await TurnRepository.open({ name, indexedDB: factory });
  const owner = (await ExecutionOwner.acquire({ locks: lockManager() }))!;
  const runner = new TaskRunner({ repository, owner });
  assert.equal((await runner.recover()).length, 1);
  const saved = (await repository.getTurn(turn.id))!;
  assert.equal(saved.status, "interrupted"); assert.equal(saved.output, "durable partial answer");
  assert.deepEqual(saved.binding, binding); assert.equal(await repository.getDraft(turn.sessionId), "draft survived");
  assert.equal((await runner.recover()).length, 0);
  let calls = 0;
  await runner.run({ requestId: saved.requestId, sessionId: saved.sessionId, binding, prompt: saved.prompt, materialIds: saved.materialIds }, async () => { calls++; });
  assert.equal(calls, 0);
  await owner.release(); repository.close();
});

test("event identity, ordering and terminal state reject foreign or late output", async () => {
  const { repository, owner } = await setup();
  let turn = (await repository.startTurn(input())).turn;
  await assert.rejects(repository.appendEvent(event(turn, "started", { sessionId: "foreign" })), /identity_mismatch/);
  await assert.rejects(repository.appendEvent(event(turn, "started", { eventSeq: 5 })), /sequence_gap/);
  turn = await repository.appendEvent(event(turn, "started"));
  const delta = event(turn, "delta", { delta: "once" });
  turn = await repository.appendEvent(delta);
  assert.equal((await repository.appendEvent(delta)).output, "once");
  await assert.rejects(repository.appendEvent({ ...delta, delta: "different" }), /sequence_conflict/);
  turn = await repository.appendEvent(event(turn, "completed"));
  await assert.rejects(repository.appendEvent(event(turn, "delta", { delta: "late" })), /already_terminal/);
  assert.equal((await repository.getTurn(turn.id))?.output, "once");
  await owner.release(); repository.close();
});

test("incidental credential and diagnostic fields never enter history schemas", async () => {
  const { repository, owner } = await setup();
  const request = { ...input(), access_token: "fixture-secret", binding: { ...binding, refresh_token: "fixture-secret" } };
  let turn = (await repository.startTurn(request)).turn;
  turn = await repository.appendEvent({ ...event(turn, "started"), id_token: "fixture-secret" } as TurnEvent);
  await assert.rejects(repository.appendEvent(event(turn, "failed", { errorCode: "fixture-secret" })), /invalid_turn_error/);
  assert.equal(JSON.stringify(await repository.listTurns()).includes("fixture-secret"), false);
  assert.equal(JSON.stringify(await repository.listSessions()).includes("fixture-secret"), false);
  assert.equal(JSON.stringify(await repository.listEvents(turn.id)).includes("fixture-secret"), false);
  await owner.release(); repository.close();
});

test("provider failures preserve partial output and expose only a safe application code", async () => {
  const { repository, owner, runner } = await setup();
  const turn = await runner.run(input(), async ({ onDelta }) => { onDelta("partial"); throw new Error("Bearer fixture-secret"); });
  assert.equal(turn.status, "failed"); assert.equal(turn.output, "partial"); assert.equal(turn.errorCode, "execution_failed");
  assert.equal(JSON.stringify(await repository.listEvents(turn.id)).includes("fixture-secret"), false);
  await owner.release(); repository.close();
});

test("typed auth, quota, availability and stream failures stay distinct without raw diagnostics", async () => {
  const { repository, owner, runner } = await setup();
  const cases: [Error, string][] = [
    [new ProtocolError("responses_http_401", 401), "auth_required"],
    [new ProtocolError("responses_http_429", 429), "usage_limited"],
    [new ProtocolError("responses_http_503", 503), "provider_unavailable"],
    [new ProtocolError("stream_ended_without_response_completed"), "stream_ended_without_response_completed"],
    [new ProtocolError("responses_http_403", 403), "provider_rejected"],
    [new ProtocolError("arbitrary-server-fixture-secret"), "execution_failed"],
    [Object.assign(new Error("responses_http_401"), { code: "responses_http_401" }), "execution_failed"],
  ];
  for (const [failure, expected] of cases) {
    const turn = await runner.run(input(), async () => { throw failure; });
    assert.equal(turn.status, "failed"); assert.equal(turn.errorCode, expected);
  }
  assert.equal(JSON.stringify(await repository.listTurns()).includes("fixture-secret"), false);
  await owner.release(); repository.close();
});

test("real response parsing persists format, server failure and transport failures distinctly without raw bodies", async () => {
  const { repository, owner, runner } = await setup();
  const encoder = new TextEncoder();
  const delta = 'data: {"type":"response.output_text.delta","delta":"partial answer"}\n\n';
  const bytes = (...chunks: (string | Uint8Array)[]) => new ReadableStream<Uint8Array>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
    controller.close();
  } });
  const sse = (body: ReadableStream<Uint8Array> | null) => new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  // Exercise real parsing, including malformed UTF-8 and transport loss after partial text.
  const fixtures: { response: () => Response; code: string; output: string }[] = [
    { response: () => new Response('{"private":"Bearer fixture-secret"}', { status: 200, headers: { "Content-Type": "application/json" } }), code: "responses_unexpected_content_type", output: "" },
    { response: () => sse(null), code: "missing_response_stream", output: "" },
    { response: () => sse(bytes(delta, 'data: {"secret":"fixture-secret", invalid}\n\n')), code: "invalid_sse_json", output: "partial answer" },
    { response: () => sse(bytes(delta, new Uint8Array([0xc3, 0x28]))), code: "invalid_sse_encoding", output: "partial answer" },
    { response: () => sse(bytes(delta, 'data: {"type":"response.failed","response":{"error":{"code":"unknown_code","message":"Bearer fixture-secret"}}}\n\n')), code: "response_failed", output: "partial answer" },
    { response: () => sse(bytes(delta, 'data: {"type":"error","message":"Bearer fixture-secret"}\n\n')), code: "response_error", output: "partial answer" },
    { response: () => sse(bytes(delta, 'data: {"type":"response.incomplete","private":"fixture-secret"}\n\n')), code: "response_incomplete", output: "partial answer" },
    { response: () => sse(bytes(delta)), code: "stream_ended_without_response_completed", output: "partial answer" },
    { response: () => {
      let chunk = 0;
      return sse(new ReadableStream<Uint8Array>({ pull(controller) {
        if (chunk++ === 0) controller.enqueue(encoder.encode(delta));
        else controller.error(new Error("raw transport fixture-secret"));
      } }));
    }, code: "responses_stream_interrupted", output: "partial answer" },
  ];
  for (const fixture of fixtures) {
    const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://models.example.test/v1",
      getCredential: () => "fixture-api-key", fetch: async () => fixture.response() });
    const turn = await runner.run(input(), async ({ signal, onDelta }) => {
      await adapter.request({ model: binding.modelId, messages: [{ role: "user", content: "Question" }], signal, onDelta });
    });
    assert.equal(turn.status, "failed", fixture.code);
    assert.equal(turn.errorCode, fixture.code);
    assert.equal(turn.output, fixture.output);
    const events = await repository.listEvents(turn.id);
    assert.equal(events.at(-1)?.errorCode, fixture.code);
    assert.equal(events.at(-1)?.type, "failed");
    assert.equal(JSON.stringify({ turn, events }).includes("fixture-secret"), false);
    assert.equal(JSON.stringify({ turn, events }).includes("fixture-api-key"), false);
  }
  await owner.release(); repository.close();
});

test("only fixed typed response failure codes enter the persisted error schema", async () => {
  const { repository, owner, runner } = await setup();
  for (const code of ["response_event_budget_exceeded", "response_output_budget_exceeded", "reasoning_effort_unsupported"]) {
    const turn = await runner.run(input(), async () => { throw new ProtocolError(code); });
    assert.equal(turn.errorCode, code); assert.equal(turn.status, "failed");
  }
  for (const error of [new ProtocolError("response_failed:fixture-secret"), Object.assign(new Error("fixture-secret"), { code: "invalid_sse_json" })]) {
    const turn = await runner.run(input(), async () => { throw error; });
    assert.equal(turn.errorCode, "execution_failed");
  }
  let turn = (await repository.startTurn(input())).turn;
  turn = await repository.appendEvent(event(turn, "started"));
  await assert.rejects(repository.appendEvent(event(turn, "failed", { errorCode: "response_failed:fixture-secret" })), /invalid_turn_error/);
  await owner.release(); repository.close();
});

test("output budget and request deadline stop an unbounded executor", async () => {
  const { repository, owner } = await setup();
  const runner = new TaskRunner({ repository, owner, timeoutMs: 10 });
  const huge = await runner.run(input(), async ({ onDelta }) => { onDelta("x".repeat(1_000_001)); });
  assert.equal(huge.status, "failed"); assert.equal(huge.errorCode, "output_budget_exceeded"); assert.equal(huge.output, "");
  const timeout = await runner.run(input(), async () => { await new Promise(() => {}); });
  assert.equal(timeout.status, "failed"); assert.equal(timeout.errorCode, "request_timeout");
  await owner.release(); repository.close();
});

test("legacy account bindings cannot start another turn or replace the historical connection", async () => {
  const { repository, owner, runner } = await setup();
  for (const connectionRevisionId of ["siwc", "siwc:account"]) {
    const record = { ...input(), sessionId: connectionRevisionId, binding: { ...binding, connectionRevisionId } };
    const { turn } = await repository.startTurn(record);
    await repository.saveDraft(turn.sessionId, "saved draft");
    const before = await repository.listTurns(turn.sessionId);
    await assert.rejects(prepareContext(repository, record), { code: "legacy_connection_read_only" });
    await assert.rejects(prepareContext(repository, { ...record, binding }), { code: "session_binding_mismatch" });
    await assert.rejects(runner.run({ ...record, requestId: crypto.randomUUID() }, async () => assert.fail("unexpected execution")),
      { code: "legacy_connection_read_only" });
    assert.deepEqual(await repository.listTurns(turn.sessionId), before);
    assert.equal(await repository.getDraft(turn.sessionId), "saved draft");
  }
  await owner.release(); repository.close();
});
