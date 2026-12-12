import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { requestValue, committed, deviceKey, seal } from "../src/storage/device-key";
import { TurnRepository } from "../src/execution/repository";
import { prepareContext } from "../src/execution/context";
import { executeMode } from "../src/execution/agent";
import { ExecutionOwner } from "../src/execution/owner";
import { TaskRunner } from "../src/execution/runner";
import { createProviderAdapter } from "../src/providers/adapter";
import { createMaterialSnapshot, type DocumentIdentity } from "../src/materials/types";
import { MAX_ATTACHMENT_BYTES, readAttachmentFile, type AttachmentRef } from "../src/materials/attachments";
import { ToolRunner } from "../src/tools/runner";

const sessionId = "chat";
const binding = { connectionRevisionId: "rev", accountRegistrationId: "account", modelId: "model" };
const page = (id: number): DocumentIdentity => ({
  url: "https://example.com/" + id, tabId: id, frameId: 0, documentId: "d" + id, documentKey: "k" + id, navigationEpoch: 1,
});
const material = (id: number, body: string) => createMaterialSnapshot({ kind: "page", source: { ...page(id), title: "Page " + id },
  capturedAt: id, text: body, scope: { kind: "main", complete: true, description: "main" } });
const openOptions = () => ({ name: crypto.randomUUID(), indexedDB: new IDBFactory() });
const pngFile = () => new File([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6rWQAAAAASUVORK5CYII=", "base64")], "页面.png", { type: "image/png" });

test("continuation merges both drafts once and copies independently sealed files, including screenshot provenance", async t => {
  const options = openOptions();
  const repo = await TurnRepository.open(options);
  const db = await requestValue(options.indexedDB.open(options.name));
  t.after(() => { db.close(); repo.close(); });
  const current = { identity: page(2), title: "B" };
  const source = (await repo.addAttachmentsToDraft("new", {
    text: "Incoming question", materials: [], mode: "think", reasoningEffort: "high", sharedPages: [current],
  }, [pngFile(), new File(["const body = 'merged'"], "notes.ts")], current)).draft!;
  const target = (await repo.addAttachmentsToDraft("old", {
    text: "Unsent question", materials: [], sharedPages: [{ ...current, referenceOnly: true }],
  }, [new File(["%PDF-1.4"], "kept.pdf")])).draft!;
  await repo.continueDraft("new", "old", source, current);
  const draft = await repo.getDraftState("old");
  assert.equal(draft.text, "Unsent question\n\nIncoming question");
  assert.equal(draft.mode, "think");
  assert.equal(draft.reasoningEffort, "high");
  assert.deepEqual(draft.sharedPages, [current]);
  assert.deepEqual(draft.attachments?.map(item => item.name), ["kept.pdf", "页面.png", "notes.ts"]);
  assert.deepEqual(draft.attachments![0], target.attachments![0]);
  for (const [i, original] of source.attachments!.entries()) {
    const copy: AttachmentRef = draft.attachments![i + 1];
    assert.notEqual(copy.id, original.id);
    assert.deepEqual({ ...copy, id: original.id }, original);
    assert.equal(await repo.getAttachmentDataUrl("old", copy), await repo.getAttachmentDataUrl("new", original));
    await assert.rejects(repo.getAttachmentDataUrl("old", original), /attachment_not_found/);
    const row = await requestValue(db.transaction("attachments").objectStore("attachments").get(["old", copy.id]));
    assert.deepEqual(Object.keys(row).sort(), ["id", "sealed", "sessionId"]);
  }
  await repo.continueDraft("new", "old", source, current);
  assert.deepEqual(await repo.getDraftState("old"), draft);
  assert.deepEqual(await repo.getDraftState("new"), source);
  await repo.saveDraftState("old", target);
  await assert.rejects(repo.getAttachmentDataUrl("old", draft.attachments![1]), /attachment_not_found/);
  assert.match(await repo.getAttachmentDataUrl("new", source.attachments![0]), /^data:image\/png/);
});

test("continuation refuses missing, mismatched or excess files and never commits a partial draft", async t => {
  const options = openOptions();
  const repo = await TurnRepository.open(options);
  const db = await requestValue(options.indexedDB.open(options.name));
  t.after(() => { db.close(); repo.close(); });
  const source = (await repo.addAttachmentsToDraft("new", { text: "Use both", materials: [] },
    [pngFile(), new File(["two"], "notes.txt")])).draft!;
  const [first, last] = source.attachments!;
  const target = { text: "Keep", materials: [], mode: "fast" as const };
  await repo.saveDraftState("old", target);
  const keys = () => requestValue(db.transaction("attachments").objectStore("attachments").getAllKeys());
  const before = await keys();
  for (const bad of [{ ...last, id: "missing" }, { ...last, name: "not-my-file.txt" }]) {
    await assert.rejects(repo.continueDraft("new", "old", { ...source, attachments: [first, bad] }), /attachment_not_found/);
  }
  const large = { ...first, size: MAX_ATTACHMENT_BYTES };
  await assert.rejects(repo.continueDraft("new", "old", { ...source, attachments: [large, { ...last, size: MAX_ATTACHMENT_BYTES }, {
    ...last, id: "extra", name: "extra.txt",
  }] }), /attachment_budget_exceeded/);
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (...args) {
    if (this.name === "drafts") throw new DOMException("Quota exceeded", "QuotaExceededError");
    return put.apply(this, args);
  };
  try { await assert.rejects(repo.continueDraft("new", "old", source), { name: "QuotaExceededError" }); }
  finally { IDBObjectStore.prototype.put = put; }
  assert.deepEqual(await keys(), before);
  assert.deepEqual(await repo.getDraftState("old"), target);
  assert.deepEqual(await repo.getDraftState("new"), source);
});

test("continuation budgets destination draft and completed history before copying bytes", async t => {
  const repo = await TurnRepository.open(openOptions());
  t.after(() => repo.close());
  const source = (await repo.addAttachmentsToDraft("new", { text: "Incoming", materials: [] },
    [new File(["a"], "a.txt"), new File(["b"], "b.txt")])).draft!;
  const atLimit = { ...source, attachments: source.attachments!.map(file => ({ ...file, size: MAX_ATTACHMENT_BYTES })) };
  const target = (await repo.addAttachmentsToDraft("old", { text: "Existing", materials: [] }, [pngFile()])).draft!;
  await assert.rejects(repo.continueDraft("new", "old", atLimit), /attachment_budget_exceeded/);
  assert.deepEqual(await repo.getDraftState("old"), target);

  const { turn } = await repo.startTurn({ sessionId: "old", binding, requestId: "previous", prompt: "First", attachments: target.attachments });
  const identity = { protocolVersion: 1 as const, sessionId: "old", requestId: turn.requestId, turnId: turn.id, at: Date.now() };
  await repo.appendEvent({ ...identity, type: "started", eventSeq: 1 });
  await repo.appendEvent({ ...identity, type: "completed", eventSeq: 2 });
  await repo.saveDraftState("old", { text: "Next", materials: [] });
  await assert.rejects(repo.continueDraft("new", "old", atLimit), /attachment_budget_exceeded/);
  assert.equal((await repo.getDraftState("old")).text, "Next");
  assert.deepEqual(await repo.getDraftState("new"), source);
});

test("mixed attachments survive reopening with separately sealed bytes and unreferenced drafts release their bytes", async () => {
  const options = openOptions();
  let repo = await TurnRepository.open(options);
  const picture = await repo.addAttachment(sessionId, pngFile(), { identity: page(1), title: "original" });
  const csv = await repo.addAttachment(sessionId, new File(["a,b\n1,2"], "table.csv"));
  assert.equal(csv.mimeType, "text/csv");
  assert.equal(picture.source?.documentId, "d1");
  await repo.saveDraftState(sessionId, { text: "compare", attachments: [csv, picture], materials: [], sharedPages: [] });
  const db = await requestValue(options.indexedDB.open(options.name));
  const stored = await requestValue(db.transaction("attachments").objectStore("attachments").get([sessionId, picture.id]));
  assert.deepEqual(Object.keys(stored).sort(), ["id", "sealed", "sessionId"]);
  assert.ok(stored.sealed.ciphertext.byteLength);
  db.close();
  repo.close(); repo = await TurnRepository.open(options);
  assert.deepEqual((await repo.getDraftState(sessionId)).attachments, [csv, picture]);
  assert.deepEqual(await repo.getSharedPages(sessionId), []);
  await assert.rejects(repo.getAttachmentDataUrl("other", picture), /attachment_not_found/);
  await assert.rejects(repo.getAttachmentDataUrl(sessionId, { ...picture, name: "altered.png" }), /attachment_not_found/);
  const turn = await repo.startTurn({ sessionId, binding, prompt: "picture", requestId: "image", attachments: [picture], pageIdentities: [] });
  await repo.saveDraftState(sessionId, { text: "", materials: [], sharedPages: [] });
  await assert.rejects(repo.getAttachmentDataUrl(sessionId, csv), /attachment_not_found/);
  await repo.releaseAttachment(sessionId, picture.id);
  assert.equal((await repo.getTurn(turn.turn.id))?.attachments?.[0].name, "页面.png");
  assert.match(await repo.getAttachmentDataUrl(sessionId, picture), /^data:image\/png;base64,/);
  repo.close();
});

test("explicit pages are checked as a set and empty sharing survives restart; legacy pages rebuild from latest versions", async () => {
  const repo = await TurnRepository.open(openOptions());
  const a = await material(1, "First A"), b = await material(2, "B"), newer = await material(1, "Latest A");
  for (const [index, snapshot] of [a, b, newer].entries()) {
    await repo.startTurn({ sessionId, binding, prompt: "legacy", requestId: "old" + index, materials: [snapshot], pageIdentity: snapshot.source }, index + 1);
  }
  assert.deepEqual((await repo.getSharedPages(sessionId))?.map(item => item.snapshotId), [newer.id, b.id]);
  const input = { sessionId, binding, prompt: "both", materials: [a,b], pageIdentities: [page(1), page(2)] };
  const prepared = await prepareContext(repo, input);
  assert.deepEqual(prepared.manifest.map(ref => ref.label), ["S1", "S2"]);
  assert.match(prepared.messages[0].content, /First A/);
  assert.match(prepared.messages[0].content, /"sharedPages":\[/);
  await assert.rejects(prepareContext(repo, { ...input, materials: [a] }), /material_document_mismatch/);
  await assert.rejects(repo.startTurn({ ...input, pageIdentities: [], requestId: "mismatch" }), /material_document_mismatch/);
  await repo.startTurn({ ...input, requestId: "multi" });
  await repo.saveDraftState(sessionId, { text: "", materials: [], sharedPages: [] });
  assert.deepEqual(await repo.getSharedPages(sessionId), []);
  repo.close();
});

test("Responses sends mixed file content in Fast and replays completed inputs in Think", async () => {
  const repo = await TurnRepository.open(openOptions());
  const image = await repo.addAttachment(sessionId, pngFile());
  const pdf = await repo.addAttachment(sessionId, new File(["%PDF-1.7\nfixture\n%%EOF"], "label.pdf"));
  const code = await repo.addAttachment(sessionId, new File(["const pi = 3.14;"], "example.ts"));
  const quote = await createMaterialSnapshot({ kind: "selection", source: { ...page(3), title: "Quoted page" },
    capturedAt: 1, text: "selected passage", scope: { kind: "selection", complete: true, description: "quote" } });
  const bodies: any[] = [];
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://model.example/v1", getCredential: () => "fixture", fetch: async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const response = { type: "response.completed", response: { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Seen [A1]." }] }] } };
    return new Response("data: " + JSON.stringify(response) + "\n\n", { headers: { "content-type": "text/event-stream" } });
  } });
  const locks = { request: async (_n: string, _o: unknown, cb: (lock: object) => Promise<unknown>) => cb({}) } as Pick<LockManager,"request">;
  const owner = (await ExecutionOwner.acquire({ locks }))!;
  const runner = new TaskRunner({ repository: repo, owner, flushMs: 1 });
  try {
    for (const mode of ["fast", "think"] as const) {
      const request = { sessionId, binding, requestId: mode, mode, prompt: mode, materials: mode === "fast" ? [quote] : [],
        attachments: mode === "fast" ? [image, code, pdf] : [], pageIdentities: [] };
      const prepared = await prepareContext(repo, request);
      const turn = await runner.run(request, context => executeMode({ repository: repo, context, adapter,
        messages: prepared.messages, manifest: prepared.manifest, toolRunner: new ToolRunner({turnId: context.turn.id, materials: []}) }));
      assert.equal(turn.status, "completed", turn.errorCode);
      const state = await repo.getAgentState(turn.id);
      assert.deepEqual(state?.requests[0].sources.filter(source => source.label.startsWith("A")).map(source => source.label), ["A1", "A2", "A3"]);
    }
    const parts = bodies[0].input[0].content;
    assert.deepEqual(parts.map((part: any) => part.type), ["input_text", "input_image", "input_file"]);
    assert.match(parts[0].text, /selected passage/);
    assert.match(parts[0].text, /const pi = 3\.14/);
    assert.match(parts[1].image_url, /^data:image\/png;base64,/);
    assert.equal(parts[2].filename, pdf.name);
    assert.equal(parts[2].file_data, await repo.getAttachmentDataUrl(sessionId, pdf));
    assert.equal(bodies[1].input[0].content[1].image_url, parts[1].image_url);
    assert.ok(bodies[1].tools.length);
    const restored = (await repo.listTurns(sessionId))[0];
    assert.deepEqual(restored.attachments, [image, code, pdf]);
  } finally { await owner.release(); repo.close(); }
});

test("invalid file types, text encoding, binary sizes and provider capability rejections are actionable", async () => {
  await assert.rejects(readAttachmentFile(new File(["not a PDF"], "wrong.pdf")), /attachment_type_unsupported/);
  await assert.rejects(readAttachmentFile(new File(["text"], "word.docx")), /attachment_type_unsupported/);
  await assert.rejects(readAttachmentFile(new File([new Uint8Array([0xff])], "bad.txt")), /attachment_text_encoding/);
  await assert.rejects(readAttachmentFile(new File([new Uint8Array(MAX_ATTACHMENT_BYTES + 1)], "big.pdf")), /attachment_size_invalid/);
  const repo = await TurnRepository.open(openOptions());
  const attachment = await repo.addAttachment(sessionId, pngFile());
  const prepared = await prepareContext(repo, { sessionId, binding, prompt: "explain", attachments: [attachment] });
  const adapter = createProviderAdapter({ protocol: "responses", baseUrl: "https://model.example/v1", getCredential: () => "fixture",
    fetch: async () => new Response(JSON.stringify({error:{code:"unsupported_value", message:"This model does not support image input."}}), { status: 400 }) });
  await assert.rejects(adapter.request({ model: "model", messages: prepared.messages, signal: new AbortController().signal, onDelta: () => {} }), /attachment_input_unsupported/);
  repo.close();
});

test("a sealed v4 database upgrades additively without rewriting its encrypted draft", async () => {
  const options = openOptions(), factory = options.indexedDB, request = factory.open(options.name, 4);
  request.onupgradeneeded = () => {
    const db = request.result;
    db.createObjectStore("protection");
    db.createObjectStore("drafts", { keyPath: "sessionId" });
    db.createObjectStore("sessions", { keyPath: "id" });
    const turns = db.createObjectStore("turns", { keyPath: "id" });
    turns.createIndex("sessionId", "sessionId"); turns.createIndex("requestId", "requestId", { unique: true });
    db.createObjectStore("events", { keyPath: ["turnId","eventSeq"] }).createIndex("turnId","turnId");
  };
  const old = await requestValue(request);
  const key = await deviceKey(factory);
  const sealed = await seal(key, JSON.stringify([options.name, "drafts", { sessionId }]), { sessionId, text: "v4 private draft", materials: [] });
  const tx = old.transaction(["protection", "drafts"], "readwrite"), done = committed(tx);
  tx.objectStore("protection").put(true, "encrypted");
  tx.objectStore("drafts").put({ sessionId, sealed });
  await done;
  old.close();
  const repo = await TurnRepository.open(options);
  assert.equal((await repo.getDraftState(sessionId)).text, "v4 private draft");
  const ref = await repo.addAttachment(sessionId, pngFile());
  assert.match(await repo.getAttachmentDataUrl(sessionId, ref), /image\/png/);
  repo.close();
});

test("completed history counts toward the binary request limit before preparing another model request", async () => {
  const repo = await TurnRepository.open(openOptions());
  const png = await repo.addAttachment(sessionId, pngFile());
  const turn = (await repo.startTurn({ sessionId, binding, prompt: "previous", requestId: "old" })).turn;
  const original = repo.listTurns.bind(repo);
  const large = { ...png, size: MAX_ATTACHMENT_BYTES };
  repo.listTurns = async () => [{ ...turn, status: "completed", attachments: [large, { ...large, id: "second" }] }];
  await assert.rejects(prepareContext(repo, { sessionId, binding, prompt: "new", attachments: [png] }), /attachment_budget_exceeded/);
  repo.listTurns = original;
  const badRef = { ...png, name: "also.png" };
  await assert.rejects(repo.startTurn({ sessionId, binding, prompt: "false attribution", requestId: "wrong", attachments: [badRef] }), /attachment_not_found/);
  assert.equal((await repo.listTurns()).length, 1);
  repo.close();
});

test("old account sessions with attachments remain readable and never acquire credentials or send", async () => {
  const repo = await TurnRepository.open(openOptions());
  try {
    const image = await repo.addAttachment(sessionId, pngFile());
    const old = { ...binding, connectionRevisionId: "siwc:old-account" };
    await repo.startTurn({ sessionId, binding: old, prompt: "archived", requestId: "old", attachments: [image] });
    assert.deepEqual((await repo.listTurns(sessionId))[0].attachments, [image]);
    assert.match(await repo.getAttachmentDataUrl(sessionId, image), /^data:image\/png/);
    await assert.rejects(prepareContext(repo, { sessionId, binding: old, prompt: "retry", attachments: [image] }), /legacy_connection_read_only/);
    assert.throws(() => createProviderAdapter({ protocol: "siwc", getCredential: assert.fail, fetch: () => assert.fail("retired transport fetched") }), /legacy_connection_read_only/);
  } finally { repo.close(); }
});

test("retry transfers attachment ownership atomically, protects file-only drafts and releases only unowned bytes", async () => {
  const repo = await TurnRepository.open(openOptions());
  try {
    const shared = await repo.addAttachment(sessionId, pngFile());
    const original = await repo.addAttachment(sessionId, new File(["original"], "original.txt"));
    const newer = await repo.addAttachment(sessionId, new File(["newer"], "newer.txt"));
    const retry = async (requestId: string) => {
      const { turn } = await repo.startTurn({ sessionId, binding, requestId, prompt: "retry", attachments: [shared, original] });
      await repo.appendEvent({ protocolVersion: 1, requestId, sessionId, turnId: turn.id, eventSeq: 1, at: 2, type: "failed" });
      return turn;
    };
    const first = await retry("first"), second = await retry("second");
    await repo.startTurn({ sessionId, binding, requestId: "other", prompt: "shared file", attachments: [shared] });
    const restore = { text: first.prompt, materials: [] };
    await repo.saveDraftState(sessionId, { text: "", materials: [], attachments: [newer], sharedPages: [] });
    await assert.rejects(repo.deleteIncompleteTurn(sessionId, first.id, restore), /draft_in_use/);
    assert.ok(await repo.getTurn(first.id));
    assert.deepEqual((await repo.getDraftState(sessionId)).attachments, [newer]);
    await repo.saveDraftState(sessionId, { text: "", materials: [], sharedPages: [] });
    await assert.rejects(repo.getAttachmentDataUrl(sessionId, newer), /attachment_not_found/);
    await repo.deleteIncompleteTurn(sessionId, first.id, restore);
    assert.deepEqual((await repo.getDraftState(sessionId)).attachments, [shared, original]);
    assert.deepEqual(await repo.listEvents(first.id), []);
    await repo.saveDraftState(sessionId, { text: "", materials: [] });
    assert.ok(await repo.getAttachmentDataUrl(sessionId, original), "the second failed turn still owns the bytes");
    await repo.deleteIncompleteTurn(sessionId, second.id);
    await assert.rejects(repo.getAttachmentDataUrl(sessionId, original), /attachment_not_found/);
    assert.ok(await repo.getAttachmentDataUrl(sessionId, shared));
  } finally { repo.close(); }
});

test("import commits only bytes owned by a valid draft", async t => {
  const options = openOptions();
  const repo = await TurnRepository.open(options);
  const db = await requestValue(options.indexedDB.open(options.name));
  t.after(() => { db.close(); repo.close(); });
  const result = await repo.addAttachmentsToDraft(sessionId, { text: "saved", materials: [] }, [pngFile()]);
  const draft = result.draft!;
  const imported = draft.attachments![0];
  assert.match(await repo.getAttachmentDataUrl(sessionId, imported), /^data:image\/png;base64,/);
  assert.deepEqual(await repo.getDraftState(sessionId), draft);
  const next = new File(["test"], "notes.txt");
  await assert.rejects(repo.addAttachmentsToDraft(sessionId, {
    ...draft, attachments: [{ ...imported, id: "missing" }],
  }, [next]), /attachment_not_found/);
  const large = { ...imported, size: MAX_ATTACHMENT_BYTES };
  await assert.rejects(repo.addAttachmentsToDraft(sessionId, {
    ...draft, attachments: [large, { ...large, id: "second" }],
  }, [next]), /attachment_budget_exceeded/);
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (...args) {
    if (this.name === "drafts") throw new DOMException("Quota exceeded", "QuotaExceededError");
    return put.apply(this, args);
  };
  try {
    await assert.rejects(repo.addAttachmentsToDraft(sessionId, draft, [next]), { name: "QuotaExceededError" });
  } finally { IDBObjectStore.prototype.put = put; }
  assert.deepEqual(await requestValue(db.transaction("attachments").objectStore("attachments").getAllKeys()), [[sessionId, imported.id]]);
  assert.deepEqual(await repo.getDraftState(sessionId), draft);
});
