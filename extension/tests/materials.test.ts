/** Offline coverage for immutable captures, citation transactions, draft isolation, and upgrades. */
import { upgradeExistingHistory } from "../src/storage/history-store";
import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { createMaterialSnapshot, hashText, sameDocument, snapshotMaterial, type DocumentIdentity, type MaterialSnapshot } from "../src/materials/types";
import { TurnRepository } from "../src/execution/repository";
import { prepareContext } from "../src/execution/context";
import { TaskRunner } from "../src/execution/runner";
import { ExecutionOwner } from "../src/execution/owner";
import type { TurnInput } from "../src/execution/types";

const registrationId = "registered-account";
const binding = { connectionRevisionId: `siwc:${registrationId}`, accountRegistrationId: registrationId, modelId: "test-model" };
// Vary navigation identity with the page so cross-document provenance checks are meaningful.
const identity = (page = "a"): DocumentIdentity => ({
  url: `https://example.com/docs/${page}`, tabId: 17, frameId: 0, documentId: `document-${page}`, navigationEpoch: 3, documentKey: `/docs/${page}`,
});
/** Build a valid hashed capture with optional quote anchoring for reuse across scenarios. */
async function material(page = "a", text = `Actually read ${page}`, kind: "page" | "selection" = "page"): Promise<MaterialSnapshot> {
  return createMaterialSnapshot({ kind, source: { ...identity(page), title: `Document ${page}` }, capturedAt: 1000,
    text, scope: { kind: kind === "selection" ? "selection" : "main", complete: true, description: kind === "selection" ? "Exact user selection" : "Rendered main article; excludes navigation" },
    ...(kind === "selection" ? { anchor: { exact: text, prefix: "before ", suffix: " after", start: 100, end: 100 + text.length } } : {}),
  });
}
const input = (materials: MaterialSnapshot[] = [], sessionId = "session"): TurnInput => ({
  requestId: crypto.randomUUID(), sessionId, prompt: "Explain this material", binding, materials,
  pageIdentity: materials.find(item => item.kind === "page")?.source,
});
/** Use a fresh database factory so source versions cannot leak between tests. */
async function repository() { return TurnRepository.open({ name: crypto.randomUUID(), indexedDB: new IDBFactory() }); }
/** Commit a completed turn directly when the test concerns history rather than provider I/O. */
async function complete(repo: TurnRepository, request: TurnInput) {
  let turn = (await repo.startTurn(request)).turn;
  for (const type of ["started", "completed"] as const) turn = await repo.appendEvent({ protocolVersion: 1, requestId: turn.requestId,
    sessionId: turn.sessionId, turnId: turn.id, eventSeq: turn.eventSeq + 1, type, at: Date.now() });
  return turn;
}

test("capture hashes exact code whitespace and reuses unchanged versions without changing first capture", async () => {
  const first = await material("a", "function run() {\n    return 1;\n}", "selection");
  const again = await createMaterialSnapshot({ ...first, capturedAt: 2000 });
  const changed = await material("a", "function run() {\n    return 2;\n}", "selection");
  assert.equal(first.id, again.id);
  assert.equal(first.contentHash, await hashText(first.text));
  assert.notEqual(first.id, changed.id);
  assert.equal(first.materialId, changed.materialId);
  const repo = await repository();
  await repo.startTurn(input([first])); await repo.startTurn(input([again]));
  assert.equal((await repo.listMaterials("session")).length, 1);
  assert.equal((await repo.listMaterials("session"))[0].capturedAt, 1000);
  repo.close();
});

test("material projection rejects unsafe URLs and removes incidental credential fields at every level", async () => {
  const sample = await material("a", "exact quote", "selection");
  const hostile = { ...sample, accessToken: "SECRET_ACCESS", source: { ...sample.source, refreshToken: "SECRET_REFRESH" },
    scope: { ...sample.scope, token: "SECRET_SCOPE" }, anchor: { ...sample.anchor!, token: "SECRET_ANCHOR" } };
  const projected = snapshotMaterial(hostile);
  assert.ok(!JSON.stringify(projected).includes("SECRET"));
  for (const url of ["javascript:alert(1)", "file:///private/file", "https://user:password@example.com/doc"]) {
    assert.throws(() => snapshotMaterial({ ...sample, source: { ...sample.source, url } }), /invalid_source_url/);
  }
  const repo = await repository();
  const turn = (await repo.startTurn(input([hostile]))).turn;
  assert.ok(!JSON.stringify([turn, await repo.listMaterials("session"), await repo.listSources("session"), await repo.listCitations(turn.id)]).includes("SECRET"));
  repo.close();
});

test("page, source, citations and turn commit atomically before provider execution", async () => {
  const repo = await repository();
  const locks = { request: async (_name: string, _options: unknown, callback: (lock: object) => Promise<unknown>) => callback({}) } as Pick<LockManager, "request">;
  const owner = (await ExecutionOwner.acquire({ locks }))!;
  const runner = new TaskRunner({ repository: repo, owner });
  const page = await material(); const quote = await material("old-page", "  old selection", "selection");
  const request = input([quote, page]);
  await runner.run(request, async ({ turn }) => {
    assert.equal((await repo.getTurn(turn.id))?.status, "running");
    assert.equal((await repo.listMaterials("session")).length, 2);
    assert.equal((await repo.listSources("session")).length, 2);
    const citations = await repo.listCitations(turn.id);
    assert.equal(citations[0].excerpt, quote.text);
    assert.deepEqual(citations.map(value => value.label), ["S1", "S2"]);
    assert.equal(turn.pageIdentity?.url, page.source.url);
  });
  await owner.release(); repo.close();
});

test("a citation-store quota failure rolls back all source and turn records", async () => {
  const repo = await repository(); const page = await material();
  // Citation creation occurs after material/source writes; failure must undo them all.
  const original = IDBObjectStore.prototype.add;
  IDBObjectStore.prototype.add = function (...args) {
    if (this.name === "citations") throw new DOMException("Quota", "QuotaExceededError");
    return original.apply(this, args);
  };
  try { await assert.rejects(repo.startTurn(input([page])), { name: "QuotaExceededError" }); }
  finally { IDBObjectStore.prototype.add = original; }
  assert.deepEqual(await repo.listMaterials("session"), []);
  assert.deepEqual(await repo.listSources("session"), []);
  assert.deepEqual(await repo.listTurns("session"), []);
  assert.deepEqual(await repo.listSessions(), []);
  repo.close();
});

test("reused version IDs cannot mutate history, and supplied hashes must match bytes", async () => {
  const repo = await repository(); const first = await material();
  await repo.startTurn(input([first]));
  const changed = await material("a", "changed contents");
  await assert.rejects(repo.startTurn(input([{ ...changed, id: first.id }])), /material_version_conflict/);
  await assert.rejects(repo.startTurn(input([{ ...changed, contentHash: first.contentHash }])), /material_hash_mismatch/);
  assert.equal((await repo.getMaterials("session", [first.id]))[0].text, first.text);
  repo.close();
});

test("new sessions cannot resolve another session's material IDs", async () => {
  const repo = await repository(); const first = await material();
  await repo.startTurn(input([first], "old"));
  await assert.rejects(repo.startTurn({ ...input([], "new"), materialIds: [first.id] }), /material_not_found/);
  await assert.rejects(repo.getMaterials("new", [first.id]), /material_not_found/);
  assert.deepEqual(await repo.listMaterials("new"), []);
  assert.equal((await repo.listTurns()).length, 1);
  repo.close();
});

test("A question, merely browsing B, then C question supplies only A and C; a new chat supplies neither", async () => {
  const repo = await repository(); const a = await material("a", "READ_A");
  await complete(repo, input([a]));
  await material("b", "NOT_READ_B"); // A capture is not a session write.
  const c = await material("c", "READ_C");
  const context = await prepareContext(repo, { sessionId: "session", registrationId, modelId: binding.modelId, prompt: "Compare", materials: [c], pageIdentity: c.source });
  const text = context.messages.map(value => value.content).join("\n");
  assert.ok(text.includes("READ_A")); assert.ok(text.includes("READ_C")); assert.ok(!text.includes("NOT_READ_B"));
  assert.equal((await repo.listMaterials("session")).length, 1);
  await complete(repo, input([c]));
  assert.equal((await repo.listMaterials("session")).length, 2);
  const empty = await prepareContext(repo, { sessionId: "new", registrationId, modelId: binding.modelId, prompt: "Independent" });
  assert.deepEqual(empty.messages, [{ role: "user", content: "Independent" }]);
  repo.close();
});

test("A selection is distinct from current B and asynchronous document identity mismatches stop sending", async () => {
  const repo = await repository(); const a = await material("a", "QUOTED_A", "selection"); const b = await material("b", "BODY_B");
  const prepared = await prepareContext(repo, { sessionId: "session", registrationId, modelId: binding.modelId, prompt: "Question", materials: [a, b], pageIdentity: b.source });
  assert.ok(prepared.messages[0].content.includes('"currentPage":{"url":"https://example.com/docs/b"'));
  assert.ok(prepared.messages[0].content.includes("QUOTED_A"));
  await assert.rejects(repo.startTurn({ ...input([b]), pageIdentity: a.source }), /material_document_mismatch/);
  await assert.rejects(prepareContext(repo, { sessionId: "session", registrationId, modelId: binding.modelId, prompt: "Question", materials: [b], pageIdentity: a.source }), /material_document_mismatch/);
  for (const field of ["documentId", "documentKey", "url", "tabId", "navigationEpoch"] as const) {
    assert.equal(sameDocument(identity(), { ...identity(), [field]: typeof identity()[field] === "number" ? 999 : "different" }), false);
  }
  repo.close();
});

test("preparation freezes material bytes and identity before its asynchronous repository reads", async () => {
  const repo = await repository(); const page = await material("a", "FROZEN_TEXT");
  const pending = prepareContext(repo, { sessionId: "session", registrationId, modelId: binding.modelId, prompt: "Question", materials: [page], pageIdentity: page.source });
  // Mutate immediately while repository reads are pending to verify eager deep projection.
  page.text = "LATE_TEXT"; page.source.url = "https://example.com/changed";
  const prepared = await pending;
  assert.ok(prepared.messages[0].content.includes("FROZEN_TEXT"));
  assert.ok(!prepared.messages[0].content.includes("LATE_TEXT"));
  assert.ok(!prepared.messages[0].content.includes("https://example.com/changed"));
  repo.close();
});

test("incomplete scopes and input budgets stop without silently dropping content", async () => {
  const repo = await repository(); const page = await material("a", "x".repeat(100_000));
  await assert.rejects(prepareContext(repo, { sessionId: "session", registrationId, modelId: binding.modelId, prompt: "Read all", materials: [page] }), /input_budget_exceeded/);
  const partial = { ...await material(), scope: { kind: "main" as const, complete: false, description: "Truncated after 1000 characters" } };
  await assert.rejects(prepareContext(repo, { sessionId: "session", registrationId, modelId: binding.modelId, prompt: "Read all", materials: [partial] }), /material_scope_incomplete/);
  await assert.rejects(repo.startTurn(input([partial])), /material_scope_incomplete/);
  assert.deepEqual(await repo.listTurns(), []);
  repo.close();
});

test("draft quotes survive edits, reopening, and session isolation without becoming sent materials", async () => {
  const factory = new IDBFactory(); const name = crypto.randomUUID(); const quote = await material("a", "  code\n    quote", "selection");
  let repo = await TurnRepository.open({ indexedDB: factory, name });
  await repo.saveDraftState("session", { text: "unsent", materials: [quote], reasoningEffort: "medium" });
  await repo.saveDraft("session", "edited without losing reference");
  assert.deepEqual(await repo.listMaterials("session"), []);
  repo.close(); repo = await TurnRepository.open({ indexedDB: factory, name });
  assert.deepEqual(await repo.getDraftState("session"), { text: "edited without losing reference", materials: [quote], mode: "fast", reasoningEffort: "medium" });
  assert.deepEqual(await repo.getDraftState("other"), { text: "", materials: [], mode: "fast" });
  await repo.saveDraftState("session", { text: "", materials: [] });
  assert.deepEqual(await repo.getDraftState("session"), { text: "", materials: [], mode: "fast" });
  repo.close();
});

test("draft restoration waits for queued writes that have not opened their IDB transactions", async () => {
  const repo = await repository(); const quote = await material("a", "Latest selected code", "selection");
  await repo.saveDraftState("A", { text: "old", materials: [] });
  let writes = Promise.resolve();
  const queue = (text: string, materials: MaterialSnapshot[]) => {
    const write = writes.catch(() => {}).then(() => repo.saveDraftState("A", { text, materials }));
    writes = write;
  };
  queue("first keystroke", []);
  queue("latest unsent question", [quote]);
  // Capture the pending queue when switching back to A. A read issued directly
  // now can overtake the second queued write even though IDB itself is ordered.
  const restored = await repo.getDraftState("A", writes);
  assert.deepEqual(restored, { text: "latest unsent question", materials: [quote], mode: "fast" });
  assert.deepEqual(await repo.getDraftState("B", writes), { text: "", materials: [], mode: "fast" });
  await assert.rejects(repo.getDraftState("A", Promise.reject(new Error("draft_write_failed"))), /draft_write_failed/);
  repo.close();
});

test("reused material metadata in model input equals the immutable saved turn source", async () => {
  const repo = await repository(); const original = await material("a", "Stable page text");
  await complete(repo, input([original]));
  const recaptured = await createMaterialSnapshot({ ...original, capturedAt: 9000 });
  assert.equal(recaptured.id, original.id);
  const prepared = await prepareContext(repo, {
    sessionId: "session", registrationId, modelId: binding.modelId, prompt: "Follow-up",
    materials: [recaptured], pageIdentity: recaptured.source,
  });
  const envelope = JSON.parse(prepared.messages.at(-1)!.content.split("\n").slice(1).join("\n"));
  const turn = (await repo.startTurn({ ...input(prepared.materials), prompt: "Follow-up" })).turn;
  const saved = (await repo.getMaterials("session", turn.materialIds))[0];
  assert.equal(envelope.sources[0].capturedAt, original.capturedAt);
  assert.equal(envelope.sources[0].capturedAt, saved.capturedAt);
  assert.deepEqual(prepared.materials[0], saved);
  assert.equal(recaptured.capturedAt, 9000, "normalization must not mutate caller capture");
  repo.close();
});

test("material normalization cannot borrow a version from another session or replace a stored version", async () => {
  const repo = await repository(); const original = await material();
  await repo.startTurn(input([original], "old"));
  const recaptured = await createMaterialSnapshot({ ...original, capturedAt: 9000 });
  const fresh = await repo.canonicalizeMaterials("new", [recaptured]);
  assert.equal(fresh[0].capturedAt, 9000);
  const changed = await material("a", "Changed bytes");
  await assert.rejects(repo.canonicalizeMaterials("old", [{ ...changed, id: original.id }]), /material_version_conflict/);
  assert.equal((await repo.getMaterials("old", [original.id]))[0].text, original.text);
  repo.close();
});

async function seedLegacyHistory(factory: IDBFactory, name: string, version: number) {
  // Recreate the historical schema explicitly so opening the current repository runs migration.
  const old = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, version);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("sessions", { keyPath: "id" });
      const turns = db.createObjectStore("turns", { keyPath: "id" });
      turns.createIndex("sessionId", "sessionId"); turns.createIndex("requestId", "requestId", { unique: true });
      db.createObjectStore("events", { keyPath: ["turnId", "eventSeq"] }).createIndex("turnId", "turnId");
      db.createObjectStore("drafts", { keyPath: "sessionId" });
    };
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = old.transaction(["sessions", "drafts", "turns"], "readwrite");
    tx.objectStore("sessions").put({ id: "legacy", binding, title: "Old chat", createdAt: 1, updatedAt: 2 });
    tx.objectStore("drafts").put({ sessionId: "legacy", text: "Original unsent draft" });
    tx.objectStore("turns").put({ id: "old-turn", requestId: "old-request", sessionId: "legacy", binding,
      prompt: "Old question", materialIds: [], output: "Old answer", status: "completed", eventSeq: 2, createdAt: 1, updatedAt: 2 });
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
  });
  old.close();
}

test("schema v1 upgrades preserve original history and legacy text drafts", async () => {
  const factory = new IDBFactory(), name = crypto.randomUUID();
  await seedLegacyHistory(factory, name, 1);
  const repo = await TurnRepository.open({ indexedDB: factory, name });
  assert.equal((await repo.listSessions())[0].title, "Old chat");
  assert.deepEqual(await repo.getDraftState("legacy"), { text: "Original unsent draft", materials: [], mode: "fast" });
  assert.equal((await repo.getTurn("old-turn"))!.mode, "fast");
  assert.equal((await repo.listTurns("legacy"))[0].mode, "fast");
  await repo.startTurn(input([await material()], "legacy"));
  assert.equal((await repo.listMaterials("legacy")).length, 1);
  repo.close();
});

test("history seals all user content on disk with fresh IVs and rejects modified ciphertext", async () => {
  const factory = new IDBFactory(), name = crypto.randomUUID();
  const history = await TurnRepository.open({ indexedDB: factory, name });
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name);
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  const raw = (id: string) => new Promise<any>((resolve, reject) => {
    const request = db.transaction("drafts").objectStore("drafts").get(id);
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  const draft = { text: "private question", materials: [await material("page", "private document body")] };
  await history.saveDraftState("session", draft);
  const first = await raw("session");
  assert.deepEqual(Object.keys(first).sort(), ["sealed", "sessionId"]);
  assert.equal(first.sealed.iv.byteLength, 12);
  assert.equal(Buffer.from(first.sealed.ciphertext).includes(Buffer.from("private")), false);
  await history.saveDraftState("session", draft);
  const second = await raw("session");
  assert.notDeepEqual(second.sealed.iv, first.sealed.iv);
  new Uint8Array(second.sealed.ciphertext)[0] ^= 1;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("drafts", "readwrite"); tx.objectStore("drafts").put(second);
    tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
  });
  await assert.rejects(history.getDraftState("session"), { name: "OperationError" });
  db.close(); history.close();
});

test("two open sidebars agree on one committed submission and both decrypt its records", async () => {
  const indexedDB = new IDBFactory(), name = crypto.randomUUID();
  const [a, b] = await Promise.all([TurnRepository.open({ indexedDB, name }), TurnRepository.open({ indexedDB, name })]);
  const request = input([await material("shared", "shared material")], "shared-session");
  const results = await Promise.all([a.startTurn(request), b.startTurn(request)]);
  assert.equal(results[0].turn.id, results[1].turn.id);
  assert.equal(results.filter(entry => entry.created).length, 1);
  assert.equal((await a.listMaterials("shared-session"))[0].text, "shared material");
  assert.deepEqual(await a.listTurns(), await b.listTurns());
  a.close(); b.close();
});


test("extension updates encrypt existing history before opening a sidebar and skip unused databases", async () => {
  const factory = new IDBFactory(), name = crypto.randomUUID();
  await upgradeExistingHistory(factory, name);
  assert.deepEqual(await factory.databases(), []);
  await seedLegacyHistory(factory, name, 3);
  await upgradeExistingHistory(factory, name);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name);
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  const row = await new Promise<{ text?: string; sealed?: { ciphertext: ArrayBuffer } }>((resolve, reject) => {
    const request = db.transaction("drafts").objectStore("drafts").get("legacy");
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  assert.equal(row.text, undefined);
  assert.ok(row.sealed?.ciphertext.byteLength);
  db.close();
  const repo = await TurnRepository.open({ indexedDB: factory, name });
  assert.equal((await repo.getDraftState("legacy")).text, "Original unsent draft");
  repo.close();
});
