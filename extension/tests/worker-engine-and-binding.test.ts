import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { CredentialVault } from "../src/auth/credential-vault";
import { cancelWorkerTurn, executionRequest, getExecutionStatus, startWorkerTurn, subscribeExecutionChanges,
  type ExecutionChangedEvent, type StartWorkerTurnInput } from "../src/execution/bridge";
import { TurnRepository } from "../src/execution/repository";
import { createMaterialSnapshot, type DocumentIdentity } from "../src/materials/types";
import { normalizePageUrl, pageBindingKey, resolvePageSessionTransition, type PageSessionTransitionInput } from "../src/pages/page-binding";
import { ConnectionStore, createConnectionRevision } from "../src/providers/connections";
import { harness, tick } from "./fixtures/page-worker";

const url = "https://example.test/page?q=1";
const identity: DocumentIdentity = { tabId: 7, url, documentKey: url, frameId: 0, documentId: "before", navigationEpoch: 0 };

test("page bindings normalize the route and fragment while preserving the tab, path and query", () => {
  assert.equal(normalizePageUrl("https://EXAMPLE.test:443/page?q=1#section"), url);
  for (const invalid of ["chrome://settings", "http://user:pw@example.test/", "http://127.0.0.1:4211/auth/callback?code=test", "bad"]) {
    assert.equal(normalizePageUrl(invalid), null);
    assert.equal(pageBindingKey(1, invalid), null);
  }
  assert.equal(pageBindingKey(7, url + "#b"), "7:" + url);
  for (const id of [-1, NaN, 1.5, 2 ** 53]) assert.equal(pageBindingKey(id, url), null);
  assert.notEqual(pageBindingKey(7, url), pageBindingKey(8, url));
  assert.notEqual(pageBindingKey(7, url), pageBindingKey(7, url + "2"));
});

test("page transitions respect the confirmation, route identity, shared pages and existing bindings in order", () => {
  const page = { identity, title: "Example", origin: "https://example.test", permission: "required" as const, browserPermission: false };
  const key = pageBindingKey(7, url)!;
  const base: PageSessionTransitionInput = { sidebarMode: "per-page", sendRequestOpen: false, currentPage: page, currentSessionId: "A",
    currentSharedPages: [], tabBindings: {}, hasMeaningfulHistoryOrPrevPage: false };
  const transition = (change: Partial<PageSessionTransitionInput>) => resolvePageSessionTransition({ ...base, ...change });
  assert.deepEqual(transition({ sidebarMode: "global", sendRequestOpen: true }), { action: "stay", reason: "global_mode" });
  assert.deepEqual(transition({ sendRequestOpen: true, currentPage: null }), { action: "stay", reason: "send_confirmation_open" });
  assert.deepEqual(transition({ currentPage: null }), { action: "stay", reason: "unsupported_page" });
  const reload = { ...page, identity: { ...identity, url: url + "#next", documentKey: url + "#next", navigationEpoch: 1, documentId: "after" } };
  assert.deepEqual(transition({ currentPage: reload, lastSyncedKey: key }), { action: "stay", reason: "same_page" });
  for (const currentPage of [page, reload]) assert.deepEqual(transition({ currentPage, currentSharedPages: [page], tabBindings: { [key]: "B" } }),
    { action: "stay", reason: "already_shared", bindKey: key });
  assert.deepEqual(transition({ tabBindings: { [key]: "A" } }), { action: "stay", reason: "already_bound", hideContinuation: true });
  assert.deepEqual(transition({ tabBindings: { [key]: "B" } }), { action: "switch", sessionId: "B", hideContinuation: true });
  for (const show of [false, true]) assert.deepEqual(transition({ hasMeaningfulHistoryOrPrevPage: show }),
    { action: "new_chat", bindKey: key, showContinuation: show });
});

const recipient = "https://model.example.test";
const connection = createConnectionRevision({ protocol: "responses", baseUrl: recipient + ":8443/v1", label: "Test", modelId: "model", toolsEnabled: true });
const turn = (sessionId: string): StartWorkerTurnInput => ({ sessionId, requestId: crypto.randomUUID(), connection,
  mode: "fast", prompt: sessionId, materials: [] });
const sse = (...events: object[]) => new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
const answer = () => sse({ type: "response.output_text.delta", delta: "Answer" }, { type: "response.completed" });
async function until(check: () => boolean, message: string) {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await tick();
  assert.ok(check(), message);
}
async function workerFixture(t: TestContext) {
  const previous = globalThis.indexedDB;
  Object.defineProperty(globalThis, "indexedDB", { value: new IDBFactory(), configurable: true });
  t.after(() => Object.defineProperty(globalThis, "indexedDB", { value: previous, configurable: true }));
  const h = await harness();
  if (!globalThis.navigator?.locks) {
    const held = new Set<string>();
    Object.defineProperty(navigator, "locks", { configurable: true, value: {
      async request(name: string, options: object | (() => unknown), callback: (lock: object | null) => unknown) {
        if (typeof options === "function") return options();
        if (held.has(name)) return callback(null);
        held.add(name);
        try { return await callback({ name }); } finally { held.delete(name); }
      },
    } });
    t.after(() => { Reflect.deleteProperty(navigator, "locks"); });
  }
  const repo = await TurnRepository.open();
  await new ConnectionStore().save(connection);
  const vault = new CredentialVault(() => h.api.storage);
  await vault.open();
  const dispose = () => h.request("dispose", { channel: "page2models.execution" });
  t.after(async () => { await dispose(); repo.close(); vault.dispose(); });
  const events: ExecutionChangedEvent[] = [];
  const unsubscribe = subscribeExecutionChanges(event => events.push(event));
  t.after(unsubscribe);
  return { h, repo, vault, events, dispose };
}

test("the worker acknowledges durable drafts, runs two sessions, coalesces retries and selectively cancels", async t => {
  const { h, repo, vault, events } = await workerFixture(t);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const reads = t.mock.method(h.api.storage.session, "get");
  const keepalives = () => reads.mock.calls.filter(call => call.arguments[0] === "__p2m_keepalive__").length;
  assert.deepEqual(await getExecutionStatus(), { ready: true, runningSessionIds: [] });
  t.mock.timers.tick(20_000);
  assert.equal(keepalives(), 0);
  await vault.set("api:" + connection.id, "first");
  h.origins.add(recipient + "/*");
  const pending = new Map<string, () => void>();
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const session = body.input[0].content === "B" ? "B" : "A";
    await new Promise<void>((resolve, reject) => {
      pending.set(session, resolve);
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
    return answer();
  });
  const material = await createMaterialSnapshot({ kind: "page", source: { ...identity, title: "Source" }, text: "Source body",
    capturedAt: 100, scope: { kind: "main", complete: true, description: "Main" } });
  const a = { ...turn("A"), reasoningEffort: "high" as const, materials: [material], pageIdentities: [identity],
    sharedPages: [{ identity, title: "Source" }, { identity: { ...identity, tabId: 8 }, title: "Saved", snapshotId: "old" }] };
  const b = turn("B");
  await repo.saveDraft("A", "original A");
  const [startA, duplicate, startB] = await Promise.all([startWorkerTurn(a), startWorkerTurn(a), startWorkerTurn(b)]);
  assert.deepEqual(startA, duplicate);
  assert.equal(startB.started, true);
  assert.deepEqual(await repo.getDraftState("A"), startA.nextDraft);
  assert.deepEqual(startA.nextDraft.sharedPages?.map(page => page.snapshotId), [material.id, "old"]);
  assert.equal(startA.nextDraft.reasoningEffort, "high");
  assert.deepEqual(new Set((await getExecutionStatus()).runningSessionIds), new Set(["A", "B"]));
  assert.deepEqual(events.filter(e => e.type === "draft_cleared").map(e => e.sessionId).sort(), ["A", "B"]);
  await assert.rejects(startWorkerTurn(turn("A")), { code: "execution_busy" });
  await assert.rejects(startWorkerTurn({ ...a, sessionId: "C" }), { code: "request_id_conflict" });
  await until(() => pending.size === 2, "both streams opened");
  t.mock.timers.tick(20_000);
  assert.equal(keepalives(), 1);
  await cancelWorkerTurn("A");
  await until(() => events.some(e => e.type === "turn_finished" && e.sessionId === "A"), "cancelled turn committed");
  assert.deepEqual((await getExecutionStatus()).runningSessionIds, ["B"]);
  t.mock.timers.tick(20_000);
  assert.equal(keepalives(), 2);
  pending.get("B")!();
  await until(() => events.some(e => e.type === "turn_finished" && e.sessionId === "B"), "second turn committed");
  t.mock.timers.tick(20_000);
  assert.equal(keepalives(), 2);
  for (const [sessionId, status] of [["A", "cancelled"], ["B", "completed"]]) {
    const [record] = await repo.listTurns(sessionId);
    const event = events.find(e => e.type === "turn_finished" && e.sessionId === sessionId);
    assert.ok(event?.type === "turn_finished");
    assert.equal(event.turnId, record.id);
    assert.equal(event.status, status);
    assert.equal(record.status, status);
    assert.ok(!event.runningSessionIds.includes(sessionId));
  }
});

test("the worker rejects startup failures before contacting the provider or clearing the draft", async t => {
  const { h, vault, repo, events } = await workerFixture(t);
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected provider call"));
  const request = turn("failed-start");
  await repo.saveDraft(request.sessionId, "keep me");
  await assert.rejects(startWorkerTurn(request), { code: "api_key_required" });
  await vault.set("api:" + connection.id, "synthetic");
  await assert.rejects(startWorkerTurn(request), { code: "api_permission_required" });
  h.origins.add(recipient + "/*");
  await assert.rejects(startWorkerTurn({ ...request, prompt: "" }), { code: "invalid_turn_input" });
  await assert.rejects(startWorkerTurn({ ...request, pageIdentities: [identity] }), { code: "material_document_mismatch" });
  const failStart = t.mock.method(TurnRepository.prototype, "startTurn", async () => { throw new Error("private details"); });
  await assert.rejects(startWorkerTurn(request), { code: "execution_failed" });
  failStart.mock.restore();
  t.mock.method(TurnRepository.prototype, "saveDraftState", async () => { throw new Error("quota"); });
  await assert.rejects(startWorkerTurn(request), { code: "history_write_failed" });
  assert.equal(await repo.getDraft(request.sessionId), "keep me");
  assert.equal(events.some(e => e.type === "draft_cleared"), false);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual((await getExecutionStatus()).runningSessionIds, []);
});

test("cancellation during draft persistence rejects startup and leaves the draft intact", async t => {
  const { h, vault, repo, events } = await workerFixture(t);
  const request = turn("cancel-start");
  h.origins.add(recipient + "/*");
  await vault.set("api:" + connection.id, "synthetic");
  await repo.saveDraft(request.sessionId, "keep me");
  let resume!: () => void;
  const pause = new Promise<void>(resolve => { resume = resolve; });
  const save = TurnRepository.prototype.saveDraftState;
  let attempted = false, settled = false;
  t.mock.method(TurnRepository.prototype, "saveDraftState", async function(this: TurnRepository, ...args: Parameters<typeof save>) {
    attempted = true;
    await pause;
    try { await save.apply(this, args); } finally { settled = true; }
  });
  const rejected = assert.rejects(startWorkerTurn(request), { code: "execution_aborted" });
  await until(() => attempted, "draft write started");
  await cancelWorkerTurn(request.sessionId);
  await rejected;
  resume();
  await until(() => settled, "cancelled draft write returned");
  assert.equal(await repo.getDraft(request.sessionId), "keep me");
  assert.equal(events.some(e => e.type === "draft_cleared"), false);
});

test("Think reads the current vault key and origin permission again on every model round", async t => {
  const { h, vault, events } = await workerFixture(t);
  const seen: string[] = [];
  const call = { type: "function_call", call_id: "call-1", name: "read_material", arguments: JSON.stringify({ materialVersionId: "missing", start: null, end: null }) };
  let revoke = false;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    seen.push(new Headers(init.headers).get("Authorization")!);
    if (seen.length === 2) return answer();
    await vault.set("api:" + connection.id, "rotated");
    if (revoke) h.origins.delete(recipient + "/*");
    return sse({ type: "response.completed", response: { status: "completed", output: [call] } });
  });
  h.origins.add(recipient + "/*");
  await vault.set("api:" + connection.id, "initial");
  await startWorkerTurn({ ...turn("rotation"), mode: "think" });
  await until(() => events.some(e => e.type === "turn_finished" && e.status === "completed"), "tool continuation completed");
  assert.deepEqual(seen, ["Bearer initial", "Bearer rotated"]);
  revoke = true;
  await startWorkerTurn({ ...turn("revocation"), mode: "think" });
  await until(() => events.some(e => e.type === "turn_finished" && e.errorCode === "api_permission_required"), "next round saw the revoked permission");
  assert.equal(seen.length, 3);
});

test("a fresh worker recovers abandoned turns only on its first trusted execution RPC", async t => {
  const { repo, dispose } = await workerFixture(t);
  await getExecutionStatus();
  await dispose();
  const input = { requestId: "pending", sessionId: "recovery", prompt: "question",
    binding: { connectionRevisionId: connection.id, modelId: connection.modelId, accountRegistrationId: connection.accountRegistrationId } };
  const { turn: orphan } = await repo.startTurn(input);
  const h = await harness();
  t.after(() => executionRequest("dispose"));
  const message = { channel: "page2models.execution" };
  assert.equal(h.api.runtime.onMessage.listeners.length, 1);
  await assert.rejects(h.request("status", { ...message, version: 2 }), /page_invalid_message/);
  await assert.rejects(h.request("status", message, { id: h.api.runtime.id, url: h.api.runtime.getURL("index.html?tabId=1") }), /page_invalid_message/);
  await h.request("get_panel_state");
  assert.equal((await repo.getTurn(orphan.id))?.status, "queued");
  const events: ExecutionChangedEvent[] = [];
  t.after(subscribeExecutionChanges(e => events.push(e)));
  await Promise.all([getExecutionStatus(), getExecutionStatus()]);
  assert.equal((await repo.getTurn(orphan.id))?.status, "interrupted");
  assert.equal(events.filter(e => e.type === "turn_changed" && e.turn.id === orphan.id).length, 1);
});
