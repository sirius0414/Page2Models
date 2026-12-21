import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { credentialVault } from "../src/auth/credential-vault";
import { ConnectionStore, createConnectionRevision, credentials } from "../src/providers/connections";
import { TurnRepository } from "../src/execution/repository";
import { getExecutionStatus } from "../src/execution/bridge";
import { getPanelState } from "../src/pages/bridge";
import { pageBindingKey } from "../src/pages/page-binding";
import { createMaterialSnapshot } from "../src/materials/types";
import { harness } from "./fixtures/page-worker";
import { sidebarFixture, until } from "./fixtures/mounted-sidebar";

type Panel = Awaited<ReturnType<Awaited<ReturnType<typeof sidebarFixture>>["openPanel"]>>;
const endpoint = "https://model.example.test";
const url = (letter: string) => "https://private.example/doc-" + letter.toLowerCase();
const chatA = "Question on A";
const chatB = "Question on B";
const bar = (panel: Panel) => panel.document.querySelector(".continuation-bar");
const key = (id: number) => pageBindingKey(id, url(String.fromCharCode(64 + id)))!;
const event = (data: object) => new TextEncoder().encode("data: " + JSON.stringify(data) + "\n\n");

async function setup(t: TestContext) {
  const factory = new IDBFactory();
  const previous = globalThis.indexedDB;
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: factory });
  t.after(() => Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: previous }));
  const h = await harness();
  for (const [id, title] of [[2, "B"], [3, "C"]] as const) {
    h.tabs.set(id, { id, title, url: url(title), windowId: 1, status: "complete", active: false });
    h.frames.set(id, { url: url(title), documentId: "doc-" + title.toLowerCase(), documentLifecycle: "active" });
  }
  const opts = t.mock.method(h.api.sidePanel, "setOptions");
  const fixture = await sidebarFixture(t, h);
  const connection = createConnectionRevision({ label: "Fixture", protocol: "responses", baseUrl: endpoint, modelId: "fixture-model", toolsEnabled: true });
  await new ConnectionStore().save(connection);
  await credentialVault.open();
  await credentials.save(connection.id, "fixture-key");
  h.local.defaultConnectionId = connection.id;
  const repo = await TurnRepository.open();
  t.after(() => repo.close());
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(
    'data: {"type":"response.output_text.delta","delta":"Fixture answer"}\n\ndata: {"type":"response.completed"}\n\n',
    { headers: { "content-type": "text/event-stream" } }));
  // Use the store's public keys to distinguish no draft row from a saved, empty draft.
  async function draftIds() {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open("page2models-history");
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<IDBValidKey[]>((resolve, reject) => {
        const query = db.transaction("drafts").objectStore("drafts").getAllKeys();
        query.onsuccess = () => resolve(query.result); query.onerror = () => reject(query.error);
      });
    } finally { db.close(); }
  }
  async function openB(panel: Panel) {
    panel.close(); h.setActive(2);
    h.api.action.onClicked.emit(h.tabs.get(2));
    assert.deepEqual(fixture.openedPanels.at(-1), { tabId: 2 });
    assert.deepEqual(opts.mock.calls.at(-1)?.arguments[0], { tabId: 2, path: "index.html", enabled: true });
    return fixture.openPanel();
  }
  return { h, fixture, repo, fetch, opts, draftIds, openB };
}

async function submit(panel: Panel, question: string) {
  await panel.fill(question); panel.submitted();
  await until(() => !!panel.button("Allow and send") ||
    [...panel.document.querySelectorAll(".prompt")].some(row => row.textContent === question), "send reached confirmation or durable history");
  panel.button("Allow and send")?.click();
}
async function complete(panel: Panel, question: string) {
  await submit(panel, question);
  await until(() => [...panel.document.querySelectorAll(".turn")].some(turn =>
    turn.querySelector(".prompt")?.textContent === question && turn.querySelector(".turn-status.completed")) && !panel.prompt().disabled, "answer committed");
}
async function sharedPageVisible(panel: Panel, letter: string) {
  await until(() => !!panel.document.querySelector('.context-page .source-preview[title^="' + letter + ' ·"]') && !panel.prompt().disabled,
    "restored shared page " + letter);
}

test("editing the default API model survives reopening and only changes requests from new chats", async t => {
  const { h, fixture, fetch } = await setup(t);
  const originalId = h.local.defaultConnectionId;
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  await panel.menuAction("Settings");
  await until(() => !!panel.document.querySelector('.settings-view[data-page="home"]:not([hidden])'), "settings opened");
  const category = panel.document.querySelector<HTMLButtonElement>(".settings-category")!;
  assert.match(category.textContent!, /Connections and models/);
  assert.doesNotMatch(category.closest("nav")!.parentElement!.textContent!, /Fixture|fixture-model|Default for new chats/);
  category.click();
  const firstConnection = () => panel.document.querySelector<HTMLButtonElement>(".connection-list-item")!;
  await until(() => !!firstConnection() && !firstConnection().closest("[hidden]"), "connections opened");
  assert.match(firstConnection().textContent!, /fixture-model/);
  assert.ok(firstConnection().querySelector(".connection-tag.default"));
  firstConnection().click();
  await until(() => !!panel.button("Edit as copy"), "connection details");
  panel.button("Edit as copy").click();
  await until(() => !!panel.button("Save as new connection"), "connection editor");
  const model = panel.document.querySelector<HTMLInputElement>("#api-model")!;
  model.type = "text";
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(model, "updated-model");
  model.dispatchEvent(new window.Event("input", { bubbles: true }));
  model.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await until(() => h.local.defaultConnectionId !== originalId &&
    !!panel.document.querySelector(".connection-facts")?.textContent?.includes("updated-model"), "new model saved and selected");
  panel.button("All connections").click();
  await until(() => !!firstConnection(), "connection list restored");
  assert.match(firstConnection().textContent!, /updated-model/);
  assert.ok(firstConnection().querySelector(".connection-tag.default"));
  assert.equal(panel.document.querySelectorAll(".connection-list-item").length, 2);
  panel.close();

  const reopened = await fixture.openPanel();
  await complete(reopened, "Follow up on the original model");
  await reopened.menuAction("New chat");
  await until(() => !reopened.document.querySelector(".turn") && !reopened.prompt().disabled, "new chat ready");
  await complete(reopened, "Use the updated model");
  assert.deepEqual(fetch.mock.calls.map(call => JSON.parse(String((call.arguments[1] as RequestInit).body)).model),
    ["fixture-model", "fixture-model", "updated-model"]);
});

test("opening the extension on another site reuses the service confirmation for a single page only", async t => {
  const { h, fixture, fetch, openB } = await setup(t);
  h.origins.add(endpoint + "/*");
  const otherUrl = "https://second.example/article";
  h.tabs.get(2).url = otherUrl;
  h.frames.get(2)!.url = otherUrl;
  h.api.action.onClicked.emit(h.tabs.get(1));
  const a = await fixture.openPanel();
  await sharedPageVisible(a, "A");
  assert.equal(a.document.querySelector('[title="Allow page access"]'), null);
  await a.fill(chatA); a.submitted();
  await until(() => !!a.button("Allow and send"), "the first share names its scope");
  assert.match(a.document.querySelector(".send-disclosure")!.textContent!, /any site/);
  assert.equal(fetch.mock.calls.length, 0);
  assert.equal(h.injectionCalls, 0);
  a.button("Allow and send").click();
  await until(() => !!a.document.querySelector(".turn-status.completed") && !a.prompt().disabled, "first answer");
  const b = await openB(a);
  await sharedPageVisible(b, "B");
  assert.equal(fetch.mock.calls.length, 1);
  assert.equal(h.injectionCalls, 1);
  await b.fill(chatB); b.submitted();
  await until(() => !!b.document.querySelector(".turn-status.completed") && !b.prompt().disabled, "second site sends directly");
  assert.equal(fixture.dialogs, 1);
  assert.deepEqual(h.permissionRequests, []);
  assert.equal(fetch.mock.calls.length, 2);
  assert.ok(String((fetch.mock.calls[1].arguments[1] as RequestInit).body).includes(otherUrl));
  b.button("Think").click();
  await b.fill("First search"); b.submitted();
  await until(() => !!b.button("Allow and send"), "Think still needs a separate confirmation");
  assert.match(b.document.querySelector(".send-disclosure")!.textContent!, /search the web/);
  b.button("Cancel").click();
  b.button("Fast").click();
  await b.menuAction("Settings");
  b.document.querySelectorAll<HTMLButtonElement>(".settings-category")[1].click();
  const toggle = b.document.querySelector<HTMLInputElement>('[aria-describedby="auto-read-hint"]')!;
  assert.equal(toggle.checked, true);
  toggle.checked = false;
  toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
  await until(() => h.local.autoReadOnOpen === false && !!b.button("Allow this document"), "opt-out restores document controls");
  assert.equal((await getPanelState()).autoReadOnOpen, false);
  assert.equal(fetch.mock.calls.length, 2);
});

test("explicit toolbar open on B creates no draft and offers both ways back to A", async t => {
  const { fixture, h, repo, openB, draftIds } = await setup(t);
  const a = await fixture.openPanel();
  assert.deepEqual(await draftIds(), []);
  assert.equal(h.local.activeSessionId, undefined);
  await complete(a, chatA);
  const [session] = await repo.listSessions();
  const b = await openB(a);
  await sharedPageVisible(b, "B");
  assert.equal(b.document.querySelector(".turn"), null);
  assert.ok(b.button("Continue “" + chatA + "”"));
  assert.ok(b.button("Add previous page “A”"));
  assert.equal(h.local.activeSessionId, session.id);
  assert.deepEqual(await draftIds(), [session.id]);
  b.document.querySelector<HTMLButtonElement>('[aria-label="Dismiss suggestion"]')!.click();
  await until(() => !bar(b), "dismissed continuation");
  assert.deepEqual(await draftIds(), [session.id]);
});

for (const phase of ["preview", "probe", "clear during page checks"]) test(`live selection at send time: ${phase}`, async t => {
  const { h, fixture, repo, fetch } = await setup(t);
  const port = h.api.runtime.connect();
  const page = await h.request("current");
  const quote = await createMaterialSnapshot({ kind: "selection", text: "Immediate selection", capturedAt: 1,
    source: { ...page.identity, title: "A" }, scope: { kind: "selection", complete: true, description: "Quote" } });
  let observing = false;
  Object.assign(port, { postMessage(message: { type: string; current?: unknown; id?: string }) {
    if (message.type === "sync") {
      if (observing && !message.current) port.onMessage.emit({ type: "selection", material: null });
      observing = !!message.current;
      port.onMessage.emit({ type: "ready" });
    }
    if (message.type === "selection_flush") {
      port.onMessage.emit({ type: "selection", material: quote });
      port.onMessage.emit({ type: "selection_flushed", id: message.id, material: quote });
    }
  } });
  t.mock.method(h.api.runtime, "connect", () => port);
  const panel = await fixture.openPanel();
  await until(() => observing, "selection observer attached");
  if (phase === "preview") {
    port.onMessage.emit({ type: "selection", material: quote });
    await until(() => !!panel.document.querySelector('[title="Pin selection"]'), "unpinned quote visible");
  }
  await panel.fill(chatA);
  if (phase === "clear during page checks") {
    let resume!: () => void;
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const send = h.api.runtime.sendMessage.bind(h.api.runtime);
    t.mock.method(h.api.runtime, "sendMessage", async (message: Record<string, unknown>) => {
      if (message.type === "page") await paused;
      return send(message);
    });
    panel.submitted();
    await until(() => !!panel.document.querySelector('[title="Pin selection"]'), "probe found a quote before page checks ended");
    port.onMessage.emit({ type: "selection", material: null });
    await until(() => !panel.document.querySelector(".context-selection"), "user cleared the quote");
    resume();
    await until(() => !!panel.button("Allow and send") || !!panel.document.querySelector(".connection-notice"), "preflight finished");
    assert.match(panel.document.querySelector(".connection-notice")?.textContent ?? "", /selection changed/);
    assert.equal(panel.document.querySelector(".context-selection"), null);
    assert.equal(panel.document.querySelector("dialog.send-disclosure"), null);
    assert.equal(panel.prompt().value, chatA);
    assert.equal(fetch.mock.calls.length, 0);
    return;
  }
  panel.submitted();
  await until(() => !!panel.button("Allow and send"), "confirmation opened");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(observing, true);
  assert.match(panel.document.querySelector("dialog.send-disclosure")!.textContent!, /Immediate selection/);
  assert.equal(panel.button("Allow and send").disabled, false);
  assert.equal(fetch.mock.calls.length, 0);
  if (phase === "preview") {
    port.onMessage.emit({ type: "selection", material: null });
    await until(() => panel.button("Allow and send").disabled, "clearing the selection invalidates this disclosure");
    panel.button("Cancel").click();
    await until(() => !panel.button("Allow and send"), "confirmation cancelled");
    assert.equal(panel.document.querySelector(".context-selection"), null);
    port.onMessage.emit({ type: "selection", material: quote });
    await until(() => !!panel.document.querySelector('[title="Pin selection"]'), "quote reselected");
    panel.submitted();
    await until(() => panel.button("Allow and send")?.disabled === false, "rechecked quote can be confirmed");
  }
  panel.button("Allow and send").click();
  await until(() => !!panel.document.querySelector(".turn-status.completed"), "confirmed selection was sent");
  const [session] = await repo.listSessions();
  const [turn] = await repo.listTurns(session.id);
  assert.deepEqual((await repo.getMaterials(session.id, turn.materialIds)).map(item => item.kind), ["selection", "page"]);
  assert.equal(fetch.mock.calls.length, 1);
});

test("continuing attaches B, carries new text and a pinned quote, and restores the same chat on either tab", async t => {
  const { fixture, h, repo, openB } = await setup(t);
  const a = await fixture.openPanel();
  await complete(a, chatA);
  const [session] = await repo.listSessions();
  const port = h.api.runtime.connect();
  t.mock.method(h.api.runtime, "connect", () => port);
  const b = await openB(a);
  await b.fill("Draft on B");
  const page = await h.request("current");
  const quote = await createMaterialSnapshot({ kind: "selection", text: "Comparison quote", capturedAt: 1,
    source: { ...page.identity, title: "B" }, scope: { kind: "selection", complete: true, description: "Quote" } });
  port.onMessage.emit({ type: "selection", material: quote });
  await until(() => !!b.document.querySelector('[title="Pin selection"]'), "live quote on B");
  b.document.querySelector<HTMLButtonElement>('[title="Pin selection"]')!.click();
  b.button("Continue “" + chatA + "”").click();
  await until(() => b.document.querySelector(".prompt")?.textContent === chatA && !b.prompt().disabled, "continued A");
  assert.equal(b.prompt().value, "Draft on B");
  assert.equal(bar(b), null);
  const draft = await repo.getDraftState(session.id);
  assert.deepEqual(draft.sharedPages?.map(p => p.identity.tabId), [1, 2]);
  assert.deepEqual(draft.materials.map(m => m.id), [quote.id]);
  assert.deepEqual((await getPanelState()).tabBindings, { [key(1)]: session.id, [key(2)]: session.id });
  for (const id of [1, 2]) {
    h.setActive(id);
    await until(() => h.session.pageAccessSessionV1.currentTrackedPage.tabId === id && !b.prompt().disabled, "same chat on tab " + id);
    assert.equal(b.document.querySelector(".prompt")?.textContent, chatA);
    assert.equal(b.prompt().value, "Draft on B");
    assert.equal(bar(b), null);
  }
});

test("the continuation dropdown attaches C to the chosen older conversation", async t => {
  const { fixture, h, repo } = await setup(t);
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  const [a] = await repo.listSessions();
  h.setActive(2); await sharedPageVisible(panel, "B");
  await complete(panel, chatB);
  h.setActive(3); await sharedPageVisible(panel, "C");
  assert.ok(panel.button("Continue “" + chatB + "”"));
  panel.document.querySelector<HTMLButtonElement>('[aria-label="Choose another chat"]')!.click();
  await until(() => !!bar(panel)?.querySelector('[role="menuitem"]'), "other conversations opened");
  const choice = bar(panel)!.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
  assert.equal(choice.textContent, chatA); choice.click();
  await until(() => panel.document.querySelector(".prompt")?.textContent === chatA && !panel.prompt().disabled, "older conversation restored");
  assert.deepEqual((await repo.getSharedPages(a.id))?.map(p => p.identity.tabId), [1, 3]);
  assert.equal((await getPanelState()).tabBindings[key(3)], a.id);
});

for (const primary of [true, false]) test(`the continuation ${primary ? "button" : "dropdown"} carries files through disclosure and model input`, async t => {
  const { fixture, h, repo, fetch } = await setup(t);
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  const [a] = await repo.listSessions();
  h.setActive(2); await sharedPageVisible(panel, "B");
  if (!primary) {
    await complete(panel, chatB);
    h.setActive(3); await sharedPageVisible(panel, "C");
  }
  await panel.fill("Read the attached file");
  const picker = panel.document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(picker, "files", { configurable: true, value: [new File(["CONTINUATION_FILE_BODY"], "notes.ts")] });
  picker.dispatchEvent(new window.Event("change", { bubbles: true }));
  await until(() => !!panel.document.querySelector(".context-text") && !panel.prompt().disabled, "file attached");
  const sourceId = h.local.activeSessionId;
  const original = await repo.getDraftState(sourceId);
  assert.notEqual(sourceId, a.id);
  if (primary) panel.button("Continue “" + chatA + "”").click();
  else {
    panel.document.querySelector<HTMLButtonElement>('[aria-label="Choose another chat"]')!.click();
    await until(() => !!bar(panel)?.querySelector('[role="menuitem"]'), "continuation choices");
    bar(panel)!.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click();
  }
  await until(() => panel.document.querySelector(".prompt")?.textContent === chatA && !panel.prompt().disabled, "attached draft continued");
  assert.equal(panel.prompt().value, "Read the attached file");
  assert.match(panel.document.querySelector(".context-text")!.textContent!, /notes\.ts/);
  const before = fetch.mock.calls.length;
  panel.submitted();
  await until(() => !!panel.button("Allow and send"), "attachment requires confirmation");
  assert.match(panel.document.querySelector(".send-disclosure")!.textContent!, /notes\.ts/);
  assert.equal(fetch.mock.calls.length, before);
  panel.button("Allow and send").click();
  await until(() => panel.document.querySelectorAll(".turn-status.completed").length === 2, "sent to original conversation");
  const request = fetch.mock.calls.at(-1)!.arguments[1] as RequestInit;
  assert.match(String(request.body), /CONTINUATION_FILE_BODY/);
  assert.deepEqual(await repo.getDraftState(sourceId), original);
});

test("including a previous page persists two pages in the new draft and keeps A bound to its own conversation", async t => {
  const { fixture, repo, h, openB } = await setup(t);
  const a = await fixture.openPanel();
  await complete(a, chatA);
  const [session] = await repo.listSessions();
  const b = await openB(a);
  b.button("Add previous page “A”").click();
  await until(() => !bar(b) && !!b.document.querySelector(".sharing-summary") && b.focused === b.prompt(), "two pages with prompt focused");
  assert.equal(b.document.querySelector(".turn"), null);
  const id = h.local.activeSessionId;
  assert.notEqual(id, session.id);
  assert.deepEqual((await repo.getSharedPages(id))?.map(p => p.identity.tabId), [2, 1]);
  assert.deepEqual((await getPanelState()).tabBindings, { [key(1)]: session.id, [key(2)]: id });
  await complete(b, chatB);
  h.setActive(1);
  await until(() => b.document.querySelector(".prompt")?.textContent === chatA, "A returns to A after comparison was sent");
  assert.equal((await getPanelState()).tabBindings[key(1)], session.id);
});

test("A to empty B to empty C preserves the last conversation and restores A on return", async t => {
  const { fixture, repo, h, draftIds } = await setup(t);
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  const [a] = await repo.listSessions();
  for (const [id, title, previous] of [[2, "B", "A"], [3, "C", "B"]] as const) {
    h.setActive(id);
    await sharedPageVisible(panel, title);
    assert.ok(panel.button("Continue “" + chatA + "”"));
    assert.ok(panel.button("Add previous page “" + previous + "”"));
    assert.deepEqual(await draftIds(), [a.id]);
    assert.equal(h.local.activeSessionId, a.id);
  }
  h.setActive(1);
  await until(() => panel.document.querySelector(".prompt")?.textContent === chatA && !panel.prompt().disabled, "original tab restored");
  assert.equal(bar(panel), null);
});

test("hash and reload preserve the chat, unsupported tabs stay put, and navigation waits for the open disclosure", async t => {
  const { fixture, repo, h, draftIds } = await setup(t);
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  const [a] = await repo.listSessions();
  await h.navigate(url("A") + "#section");
  await until(() => panel.document.querySelector(".context-page")?.textContent?.includes("Snapshot") === true, "hash changes the read identity");
  await h.navigate(url("A") + "#section", "reloaded", "onCommitted");
  h.tabs.set(4, { id: 4, url: "chrome://settings", title: "Settings", windowId: 1 });
  h.setActive(4);
  await panel.menuAction("Settings");
  await until(() => !!panel.document.querySelector(".chat-view[hidden]") && !panel.document.querySelector(".site-permission"), "unsupported active tab has no permission controls");
  panel.document.querySelector<HTMLButtonElement>(".settings-view .back-button")!.click();
  assert.equal(panel.document.querySelector(".prompt")?.textContent, chatA);
  h.setActive(1);
  await until(() => panel.document.querySelector(".site-permission p")?.textContent?.startsWith("A") === true, "reloaded A is active again");
  assert.equal(panel.document.querySelector(".prompt")?.textContent, chatA);
  await panel.fill("Guarded send"); panel.submitted();
  await until(() => !!panel.button("Allow and send") && !panel.button("Allow and send").disabled, "snapshot confirmation opened");
  await h.navigate(url("A") + "?new=1", "next", "onCommitted");
  await until(() => panel.button("Allow and send")?.disabled && panel.focused === panel.button("Cancel"), "stale approval disabled");
  assert.equal(panel.document.querySelector(".prompt")?.textContent, chatA);
  panel.button("Cancel").click();
  await until(() => !!bar(panel) && !panel.document.querySelector(".turn") && !panel.prompt().disabled, "new URL gets fresh chat");
  assert.equal(panel.prompt().value, "");
  assert.equal(await repo.getDraft(a.id), "Guarded send");
  assert.deepEqual(await draftIds(), [a.id]);
  assert.ok(panel.button("Continue “" + chatA + "”"));
});

test("a closed panel leaves A streaming; B runs concurrently with visible indicators and can be stopped independently", async t => {
  const { fixture, repo, openB, h, fetch } = await setup(t);
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  fetch.mock.mockImplementation(async (_url: RequestInfo | URL, options?: RequestInit) => new Response(new ReadableStream({
    start(controller) {
      streams.push(controller);
      controller.enqueue(event({ type: "response.output_text.delta", delta: "Partial " }));
      options?.signal?.addEventListener("abort", () => controller.error(options.signal?.reason), { once: true });
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  const a = await fixture.openPanel();
  await submit(a, chatA);
  await until(() => streams.length === 1 && !a.prompt().disabled, "A streaming in background");
  const [first] = await repo.listSessions();
  const b = await openB(a);
  assert.deepEqual((await getExecutionStatus()).runningSessionIds, [first.id]);
  assert.ok(bar(b)?.querySelector('[aria-label="Answering"]'));
  await submit(b, chatB);
  await until(() => streams.length === 2 && !b.prompt().disabled, "both streaming");
  const second = (await repo.listSessions()).find(item => item.id !== first.id)!;
  assert.deepEqual(new Set((await getExecutionStatus()).runningSessionIds), new Set([first.id, second.id]));
  b.document.querySelector<HTMLButtonElement>('[aria-label="More chat options"]')!.click();
  await until(() => b.document.querySelectorAll('.chat-menu [aria-label="Answering"]').length === 2, "both running in chat menu");
  b.button("All history").click();
  await until(() => !!b.document.querySelector(".chat-view[hidden]"), "history open");
  assert.equal(b.document.querySelectorAll('.history-item [aria-label="Answering"]').length, 2);
  b.document.querySelector<HTMLButtonElement>(".library-view .back-button")!.click();
  b.document.querySelector<HTMLButtonElement>('button[aria-label="Stop generating"]')!.click();
  await until(() => !!b.document.querySelector(".turn-status.cancelled"), "B cancelled");
  assert.deepEqual((await getExecutionStatus()).runningSessionIds, [first.id]);
  await b.menuAction("Settings");
  await until(() => b.document.querySelector(".running-notice")?.textContent === "Another chat is still generating an answer.", "settings indicate background A");
  assert.equal(b.document.querySelector(".running-notice button"), null);
  streams[0].enqueue(event({ type: "response.output_text.delta", delta: "complete" }));
  streams[0].enqueue(event({ type: "response.completed" })); streams[0].close();
  await until(() => !b.document.querySelector(".running-notice"), "background A finished");
  h.setActive(1);
  const [turnA] = await repo.listTurns(first.id);
  assert.equal(turnA.status, "completed"); assert.equal(turnA.output, "Partial complete");
  assert.equal((await repo.listTurns(second.id))[0].status, "cancelled");
});

test("advanced settings keep the conversation in global mode and restore tab-scoped opening in per-page mode", async t => {
  const { fixture, h, opts, repo, draftIds } = await setup(t);
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  const [a] = await repo.listSessions();
  await panel.menuAction("Settings");
  const help = [...panel.document.querySelectorAll<HTMLButtonElement>(".settings-category")].find(el => el.textContent?.includes("Help and advanced"))!;
  help.click();
  async function choose(value: "global" | "per-page") {
    const input = panel.document.querySelector<HTMLInputElement>(`input[name="sidebarMode"][value="${value}"]`)!;
    await until(() => !input.disabled && !input.closest("[hidden]"), "side panel setting available");
    input.checked = true; input.click();
    await until(() => h.local.sidebarMode === value && !input.disabled, "sidebar mode persisted");
  }
  await choose("global");
  assert.deepEqual(opts.mock.calls.at(-1)!.arguments[0], { path: "index.html", enabled: true });
  h.setActive(3);
  await until(() => panel.document.querySelector(".site-permission")?.textContent?.includes("C") === true, "global mode saw C");
  assert.equal(panel.document.querySelector(".prompt")?.textContent, chatA);
  assert.deepEqual(await draftIds(), [a.id]);
  await choose("per-page");
  assert.deepEqual(opts.mock.calls.slice(-2).map(call => call.arguments[0]), [{ tabId: 3, path: "index.html", enabled: true }, { enabled: false }]);
  await until(() => !panel.document.querySelector(".turn") && !!bar(panel), "per-page mode routes current unbound C");
});

test("a cached tab panel reloads the shared draft and honors a binding changed in another panel", async t => {
  const { fixture, h, repo } = await setup(t);
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  const [a] = await repo.listSessions();
  const visibility = (visible: boolean) => {
    Object.defineProperties(panel.document, {
      visibilityState: { configurable: true, value: visible ? "visible" : "hidden" },
      hidden: { configurable: true, value: !visible },
    });
    panel.document.dispatchEvent(new window.Event("visibilitychange"));
  };
  visibility(false);
  await until(() => panel.prompt().disabled, "hidden panel paused");
  h.setActive(2);
  const before = await repo.getDraftState(a.id);
  await repo.addAttachmentsToDraft(a.id, { ...before, text: "New draft from B" }, [new File(["example"], "shared.ts")]);
  h.setActive(1);
  visibility(true);
  await until(() => !panel.prompt().disabled && panel.prompt().value === "New draft from B", "same session re-read");
  assert.match(panel.document.querySelector(".context-text")!.textContent!, /shared\.ts/);
  visibility(false);
  await until(() => panel.prompt().disabled, "paused again");
  await repo.saveDraft("second", "Temporary shared session");
  await h.request("bind_page_session", { pages: [{ tabId: 1, url: url("A") }], sessionId: "second", temporary: true });
  visibility(true);
  await until(() => panel.prompt().value === "Temporary shared session" && !panel.prompt().disabled, "new binding takes precedence");
  visibility(false);
  await until(() => panel.prompt().disabled, "paused before removal");
  await h.request("unbind_page", { tabId: 1, url: url("A"), sharedSessionId: "second" });
  visibility(true);
  await until(() => panel.prompt().value === "New draft from B" && !panel.prompt().disabled, "previous binding restored");
});

test("a draft-only conversation is restored across tabs and remains in history after explicitly starting over", async t => {
  const { fixture, h, repo, draftIds } = await setup(t);
  const panel = await fixture.openPanel();
  await panel.fill("Unsent draft from A");
  h.setActive(2);
  await sharedPageVisible(panel, "B");
  await until(() => !!panel.button("Continue “Unsent draft from A”"), "draft-only continuation offered");
  const id = h.local.activeSessionId;
  assert.equal(await repo.getDraft(id), "Unsent draft from A");
  assert.deepEqual(await repo.listSessions(), []);
  panel.button("Continue “Unsent draft from A”").click();
  await until(() => panel.prompt().value === "Unsent draft from A" && !panel.prompt().disabled, "draft-only A continued");
  assert.deepEqual((await repo.getSharedPages(id))?.map(page => page.identity.tabId), [1, 2]);
  await panel.menuAction("New chat");
  await sharedPageVisible(panel, "B");
  assert.equal(panel.prompt().value, "");
  assert.equal(bar(panel), null);
  assert.equal((await getPanelState()).tabBindings[key(2)], undefined);
  assert.equal(h.local.activeSessionId, id);
  assert.deepEqual(await draftIds(), [id]);
  await panel.menuAction("All history");
  await until(() => !!panel.document.querySelector(".history-item") && !panel.document.querySelector(".history-item")?.closest("[hidden]"), "draft in history");
  const row = panel.document.querySelector<HTMLButtonElement>(".history-item")!;
  assert.match(row.textContent!, /Unsent draft from A.*Unsent draft/);
  row.click();
  await until(() => panel.prompt().value === "Unsent draft from A" && !panel.prompt().disabled, "history restored unsent draft");
});

test("the plus menu binds a selected tab and starts a fresh chat without saving a placeholder", async t => {
  const { fixture, h, repo, draftIds } = await setup(t);
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  const [session] = await repo.listSessions();
  const plus = panel.document.querySelector<HTMLButtonElement>('[aria-label="Add context"]')!;
  plus.click();
  await until(() => !!panel.document.querySelector(`[role="menuitemcheckbox"][title="${url("B")}"]`), "B listed");
  panel.document.querySelector<HTMLButtonElement>(`[role="menuitemcheckbox"][title="${url("B")}"]`)!.click();
  await until(() => h.session.pageAccessSessionV1.tabBindings[key(2)] === session.id, "picker bound B");
  h.setActive(2);
  await until(() => h.session.pageAccessSessionV1.currentTrackedPage.tabId === 2 && !panel.prompt().disabled, "B remained in A");
  assert.equal(panel.document.querySelector(".prompt")?.textContent, chatA);
  if (plus.getAttribute("aria-expanded") !== "true") plus.click();
  await until(() => !!panel.button("New chat"), "new chat available in plus menu");
  panel.button("New chat").click();
  await sharedPageVisible(panel, "B");
  assert.deepEqual((await getPanelState()).tabBindings, { [key(1)]: session.id });
  assert.deepEqual(await draftIds(), [session.id]);
  assert.equal(bar(panel), null);
});

for (const removeBy of ["checkbox", "chip"]) test(`removing shared B via ${removeBy} restores B's own chat and draft`, async t => {
  const { fixture, h, repo } = await setup(t);
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  const [a] = await repo.listSessions();
  h.setActive(2); await sharedPageVisible(panel, "B");
  await complete(panel, chatB);
  await panel.fill("Original B draft");
  const b = (await repo.listSessions()).find(item => item.id !== a.id)!;
  h.setActive(1); await sharedPageVisible(panel, "A");
  const plus = panel.document.querySelector<HTMLButtonElement>('[aria-label="Add context"]')!;
  plus.click();
  const checkbox = () => panel.document.querySelector<HTMLButtonElement>(`[role="menuitemcheckbox"][title="${url("B")}"]`)!;
  await until(() => !!checkbox(), "B available");
  checkbox().click();
  await until(() => h.session.pageAccessSessionV1.tabBindings[key(2)] === a.id, "B is temporarily shared with A");
  if (removeBy === "checkbox") checkbox().click();
  else {
    plus.click();
    panel.document.querySelector<HTMLButtonElement>("button.sharing-summary")!.click();
    const remove = () => panel.document.querySelector<HTMLButtonElement>('[aria-label="Remove page B"]')!;
    await until(() => !!remove(), "B can be removed from the page list");
    remove().click();
  }
  await until(() => h.session.pageAccessSessionV1.tabBindings[key(2)] === b.id, "B restored");
  assert.deepEqual((await repo.getSharedPages(a.id))?.map(page => page.identity.tabId), [1]);
  h.setActive(2);
  await until(() => panel.prompt().value === "Original B draft" && !panel.prompt().disabled, "B draft visible");
  assert.equal(panel.document.querySelector(".prompt")?.textContent, chatB);
});

test("Settings can retry worker initialization and restore the panel credentials", async t => {
  const { fixture, h } = await setup(t);
  const send = h.api.runtime.sendMessage.bind(h.api.runtime);
  let unavailable = true;
  t.mock.method(h.api.runtime, "sendMessage", async (message: Record<string, unknown>) => {
    if (unavailable && message.channel === "page2models.execution" && message.type === "status") return { ok: false, error: "execution_owner_lost" };
    return send(message);
  });
  const repo = await TurnRepository.open();
  t.after(() => repo.close());
  const connections = await new ConnectionStore().list();
  const [connection] = connections;
  h.local.activeSessionId = "retry-history";
  const { turn } = await repo.startTurn({ sessionId: "retry-history", requestId: crypto.randomUUID(), prompt: chatA, binding: {
    accountRegistrationId: connection.accountRegistrationId, connectionRevisionId: connection.id, modelId: connection.modelId,
  } });
  await repo.appendEvent({ type: "started", protocolVersion: 1, turnId: turn.id, sessionId: turn.sessionId,
    requestId: turn.requestId, eventSeq: turn.eventSeq + 1, at: Date.now() });
  const panel = await fixture.openPanel(true);
  await panel.menuAction("Settings");
  await until(() => !!panel.button("Check connection"), "retry shown in Settings");
  unavailable = false;
  panel.button("Check connection").click();
  await until(() => !panel.button("Check connection") && !panel.prompt().disabled, "execution and draft restored");
  assert.equal((await repo.getTurn(turn.id))?.status, "interrupted");
  panel.document.querySelector<HTMLButtonElement>(".settings-view .back-button")!.click();
  await panel.fill("Credentials restored");
});

function pressKey(target: Element, key: string, composing = false) {
  const keyboard = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key, isComposing: composing });
  target.dispatchEvent(keyboard);
}

test("suggestions and reusing question text only edit drafts, and never overwrite a follow-up", async t => {
  const { fixture, fetch } = await setup(t);
  const panel = await fixture.openPanel();
  await sharedPageVisible(panel, "A");
  panel.button("Explain key ideas").click();
  await until(() => panel.prompt().value.includes("key ideas") && panel.focused === panel.prompt(), "suggestion entered");
  assert.equal(fixture.dialogs, 0);
  assert.equal(fetch.mock.callCount(), 0);
  await complete(panel, chatA);
  const reuse = panel.document.querySelector<HTMLButtonElement>('button[aria-label="Reuse question"]')!;
  reuse.click();
  await until(() => panel.prompt().value === chatA, "previous question became a draft");
  await panel.fill("Keep this follow-up");
  assert.equal(reuse.disabled, true);
  reuse.click();
  assert.equal(panel.prompt().value, "Keep this follow-up");
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(panel.document.querySelectorAll(".turn").length, 1);
});

test("history search clears before closing, opens a result by keyboard and preserves the other draft", async t => {
  const { fixture, fetch } = await setup(t);
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  panel.document.querySelector<HTMLButtonElement>('.chat-header-actions [aria-label="New chat"]')!.click();
  await until(() => !panel.document.querySelector(".turn") && !panel.prompt().disabled, "new chat restored");
  await panel.fill("Draft B");
  panel.document.querySelector<HTMLButtonElement>('.chat-header-actions [aria-label="Chat history"]')!.click();
  await until(() => panel.document.querySelectorAll(".history-item").length === 2, "draft and saved session listed");
  const field = panel.document.querySelector<HTMLInputElement>(".history-search input")!;
  assert.equal(panel.focused, field, "history is ready to search as soon as it opens");
  function search(value: string) {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  }
  search("No results");
  await until(() => !panel.document.querySelector(".history-item"), "no search results");
  pressKey(field, "Escape");
  await until(() => field.value === "" && panel.document.querySelectorAll(".history-item").length === 2, "search cleared");
  search("QUESTION fixture-model");
  await until(() => panel.document.querySelectorAll(".history-item").length === 1, "one title + model match");
  pressKey(field, "Enter", true);
  assert.ok(panel.document.querySelector(".chat-view[hidden]"));
  pressKey(field, "Enter");
  await until(() => panel.document.querySelector(".prompt")?.textContent === chatA && !panel.prompt().disabled, "result reopened");
  await panel.menuAction("All history");
  await until(() => !!panel.document.querySelector(".history-item"), "library reopened");
  panel.document.querySelector<HTMLButtonElement>('.history-item[aria-current="true"]')!.click();
  await until(() => panel.focused === panel.prompt() && !panel.prompt().disabled, "reselecting the current chat focuses the composer");
  await panel.menuAction("All history");
  panel.document.querySelector<HTMLButtonElement>(".history-item")!.click();
  await until(() => panel.prompt().value === "Draft B", "preserved draft restored");
  assert.equal(fetch.mock.callCount(), 1);
});

test("jumping to the latest message hides the button throughout scrolling and respects reader input", async t => {
  const { fixture } = await setup(t);
  const panel = await fixture.openPanel();
  await complete(panel, chatA);
  const viewport = panel.document.querySelector<HTMLElement>(".messages-scroll")!;
  const latest = () => panel.document.querySelector<HTMLButtonElement>(".jump-latest");
  // Linkedom has no layout engine. Drive a viewport through the same intermediate
  // scroll events as Chrome and let the component handle the final position.
  const oldMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false }) });
  t.after(() => { if (oldMedia) Object.defineProperty(window, "matchMedia", oldMedia); else Reflect.deleteProperty(window, "matchMedia"); });
  const moves: ScrollToOptions[] = [];
  let offset = 0;
  Object.defineProperties(viewport, {
    scrollHeight: { value: 1400, writable: true }, clientHeight: { value: 400 }, onscrollend: { value: null },
    scrollTop: { get: () => offset, set: (value: number) => { offset = Math.min(value, viewport.scrollHeight - viewport.clientHeight); } },
    scrollTo: { value: (options: ScrollToOptions) => moves.push(options) },
  });
  function scroll(top: number) {
    viewport.scrollTop = top;
    viewport.dispatchEvent(new window.Event("scroll"));
  }
  scroll(120);
  await until(() => !!latest(), "reader has scrolled away");
  latest()!.click();
  await until(() => !latest(), "jump begins");
  assert.deepEqual(moves.at(-1), { top: 1000, behavior: "smooth" });
  scroll(420);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(latest(), null);
  viewport.dispatchEvent(new window.Event("wheel"));
  await until(() => !!latest(), "wheel input interrupts the jump");
  assert.deepEqual(moves.at(-1), { top: 420, behavior: "instant" });
  latest()!.click();
  await until(() => !latest(), "second jump begins");
  scroll(1000);
  Object.defineProperty(viewport, "scrollHeight", { value: 1460 });
  viewport.dispatchEvent(new window.Event("scrollend"));
  assert.equal(viewport.scrollTop, 1060, "new content during the jump is followed on completion");
});

test("Escape dismisses open controls and ignores composition before stopping a running answer", async t => {
  const { fixture, fetch } = await setup(t);
  fetch.mock.mockImplementation(async (_url: RequestInfo | URL, options?: RequestInit) =>
    new Response(new ReadableStream({
      start(controller) { options?.signal?.addEventListener("abort", () => controller.error(options.signal?.reason), { once: true }); },
    }), { headers: { "content-type": "text/event-stream" } }));
  const panel = await fixture.openPanel();
  await submit(panel, chatA);
  await until(() => !!panel.document.querySelector(".turn-status.running") && !panel.prompt().disabled, "running");
  assert.ok(panel.document.querySelector(".answer-skeleton"));
  const trigger = panel.document.querySelector<HTMLButtonElement>(".chat-menu-trigger")!;
  trigger.click();
  await until(() => trigger.getAttribute("aria-expanded") === "true", "menu opened");
  pressKey(panel.button("Settings"), "Escape");
  await until(() => trigger.getAttribute("aria-expanded") === "false", "menu dismissed");
  assert.equal(panel.focused, trigger);
  pressKey(panel.prompt(), "Escape", true);
  await panel.menuAction("Settings");
  await until(() => !!panel.document.querySelector(".running-notice"), "settings kept the turn alive");
  pressKey(panel.document.querySelector(".settings-header .back-button")!, "Escape");
  await until(() => !panel.document.querySelector(".chat-view[hidden]"), "back in chat");
  assert.ok(panel.document.querySelector(".turn-status.running"));
  pressKey(panel.prompt(), "Escape");
  await until(() => !!panel.document.querySelector(".turn-status.cancelled"), "answer stopped");
  assert.equal(panel.document.querySelector(".answer-skeleton"), null);
  assert.equal(fetch.mock.callCount(), 1);
});
