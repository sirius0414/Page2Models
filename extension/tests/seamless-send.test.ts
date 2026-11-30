import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { build } from "esbuild";
import { parseHTML } from "linkedom";
import { TurnRepository } from "../src/execution/repository";
import type { TurnEvent, TurnRecord, TurnStatus } from "../src/execution/types";
import { createMaterialSnapshot } from "../src/materials/types";
import { credentialVault } from "../src/auth/credential-vault";
import { ConnectionStore, createConnectionRevision, credentials } from "../src/providers/connections";
import type { PageInfo } from "../src/pages/policy";
import { clearConsentForDocument, clearConsentForPermissions, clearConsentForSite, hasSendConsent, recordSendConsent } from "../src/pages/send-consent";
import { harness, tick } from "./fixtures/page-worker";

const recipient = "https://models.example.test";
const origin = "https://private.example";
const url = origin + "/doc-a";
const page: PageInfo = { origin, title: "A", permission: "document", browserPermission: true,
  identity: { tabId: 1, frameId: 0, documentKey: url, url, documentId: "doc-a", navigationEpoch: 12 } };

test("document disclosures bind the entire navigation identity and recipient and escalate once for Think", () => {
  const fast = recordSendConsent([], page, recipient, "fast");
  assert.ok(hasSendConsent(fast, page, recipient, "fast"));
  for (const identity of [{ tabId: 2 }, { documentId: "reloaded" }, { navigationEpoch: 13 }, { url: url + "#new" }, { documentKey: url + "?new" }]) {
    assert.equal(hasSendConsent(fast, { ...page, identity: { ...page.identity, ...identity } }, recipient, "fast"), false);
  }
  assert.equal(hasSendConsent(fast, page, recipient + ":4433", "fast"), false);
  assert.equal(hasSendConsent(fast, page, recipient, "think"), false);
  const think = recordSendConsent(recordSendConsent(fast, page, recipient, "think"), page, recipient, "fast");
  assert.equal(think.length, 1);
  assert.ok(hasSendConsent(think, page, recipient, "think"));
  for (const blocked of [{ ...page, browserPermission: false }, { ...page, permission: "required" as const }]) {
    assert.equal(hasSendConsent(think, blocked, recipient, "fast"), false);
  }
  assert.deepEqual(clearConsentForDocument(think, page.identity), []);
});

test("site consent covers only remembered pages on the exact origin, and revocation clears affected scopes", () => {
  const site = { ...page, permission: "site" as const };
  const other = { ...site, identity: { ...site.identity, url: origin + "/b", documentKey: origin + "/b", documentId: "b" } };
  const state = recordSendConsent(recordSendConsent([], page, recipient, "think"), site, recipient, "fast");
  assert.ok(hasSendConsent(state, other, recipient, "fast"));
  assert.equal(hasSendConsent(state, other, recipient, "think"), false, "document Think approval must never expand to the site");
  assert.equal(hasSendConsent(state, { ...other, permission: "public" }, recipient, "fast"), false);
  assert.equal(hasSendConsent(state, { ...other, origin: origin + ":444" }, recipient, "fast"), false);
  assert.equal(hasSendConsent(clearConsentForDocument(state, page.identity), site, recipient, "think"), false);
  assert.deepEqual(clearConsentForSite(state, origin), []);
  assert.deepEqual(clearConsentForPermissions(state, ["https://*.example.test/*"]), []);
  assert.deepEqual(clearConsentForPermissions(state, ["<all_urls>"]), []);
  assert.deepEqual(clearConsentForPermissions(state, ["https://unrelated.test/*"]), state);
});

test("a reclaimed worker restores session consent and removes it on document, site or browser permission revocation", async () => {
  const origins = [origin + "/*", recipient + "/*"];
  let h = await harness({ origins });
  const initial: PageInfo = await h.request("current");
  await h.request("grant", { identity: initial.identity });
  const disclosure = { recipient, mode: "fast", confirmed: true, rememberSite: false };
  await h.request("capture", { identity: initial.identity, disclosure });
  h = await harness({ session: h.session, local: h.local, origins });
  const reopened: PageInfo = await h.request("current");
  assert.ok(hasSendConsent(reopened.sendConsents!, reopened, recipient, "fast"));
  await h.request("capture", { identity: reopened.identity, disclosure: { ...disclosure, confirmed: false } });
  await h.request("revoke_document", { identity: reopened.identity });
  await h.request("grant", { identity: reopened.identity });
  await assert.rejects(h.request("capture", { identity: reopened.identity, disclosure: { ...disclosure, confirmed: false } }), /page_permission_revoked/);
  await h.request("remember", { identity: reopened.identity });
  await h.request("capture", { identity: reopened.identity, disclosure: { ...disclosure, rememberSite: true } });
  await h.navigate(origin + "/doc-b");
  const next: PageInfo = await h.request("current");
  assert.ok(hasSendConsent(next.sendConsents!, next, recipient, "fast"));
  await h.api.permissions.remove({ origins: [recipient + "/*"] });
  assert.deepEqual((await h.request("current")).sendConsents, []);
  h.origins.add(recipient + "/*");
  await h.request("capture", { identity: next.identity, disclosure: { ...disclosure, rememberSite: true } });
  await h.request("revoke", { origin });
  await assert.rejects(h.request("capture", { identity: next.identity, disclosure: { ...disclosure, confirmed: false } }), /page_permission/);
  assert.deepEqual((await h.request("current")).sendConsents, []);
});

test("missing session storage retains disclosure in worker memory only", async () => {
  const origins = [origin + "/*", recipient + "/*"];
  const h = await harness({ origins, noSessionStorage: true });
  const { identity } = await h.request("current");
  await h.request("remember", { identity });
  const disclosure = { recipient, mode: "fast", confirmed: true, rememberSite: true };
  await h.request("capture", { identity, disclosure });
  assert.equal((await h.request("current")).sendConsents.length, 1);
  assert.deepEqual(h.session, {});
  const restarted = await harness({ origins, local: h.local, noSessionStorage: true });
  const current = await restarted.request("current");
  assert.equal(current.permission, "site");
  assert.deepEqual(current.sendConsents, []);
});

test("recipient revocation during a capture survives an immediate regrant", async () => {
  const h = await harness({ origins: [origin + "/*", recipient + "/*"] });
  const { identity } = await h.request("current");
  await h.request("grant", { identity });
  const disclosure = { recipient, mode: "fast", confirmed: true, rememberSite: false };
  h.setBeforeInjectionReturn(async () => {
    await h.api.permissions.remove({ origins: [recipient + "/*"] });
    h.origins.add(recipient + "/*");
  });
  await assert.rejects(h.request("capture", { identity, disclosure }), /page_permission_revoked/);
  assert.deepEqual((await h.request("current")).sendConsents, []);
});

const binding = { connectionRevisionId: "api:test", accountRegistrationId: "account", modelId: "model" };
function advance(repo: TurnRepository, turn: TurnRecord, type: TurnEvent["type"]) {
  return repo.appendEvent({ protocolVersion: 1, sessionId: turn.sessionId, requestId: turn.requestId,
    turnId: turn.id, eventSeq: turn.eventSeq + 1, type, at: Date.now() });
}

test("deleting a retryable turn removes its own rows atomically and preserves shared evidence and protected turns", async t => {
  const repo = await TurnRepository.open({ name: crypto.randomUUID() });
  t.after(() => repo.close());
  const quote = await createMaterialSnapshot({ kind: "selection", text: "shared quote", capturedAt: 1,
    source: { ...page.identity, title: "A" }, scope: { kind: "selection", complete: true, description: "Selected text" } });
  for (const status of ["completed", "queued", "running", "failed", "cancelled", "interrupted"] as const satisfies readonly TurnStatus[]) {
    let { turn } = await repo.startTurn({ sessionId: "s", requestId: crypto.randomUUID(), prompt: status, binding, materials: [quote] });
    if (status !== "queued") {
      turn = await advance(repo, turn, "started");
      await repo.saveAgentState({ turnId: turn.id, sessionId: "s", tools: [], requests: [], sources: [] });
      if (status !== "running") turn = await advance(repo, turn, status);
    }
    assert.equal((await repo.listCitations(turn.id)).length, 1);
    if (status === "completed" || status === "queued" || status === "running") {
      await assert.rejects(repo.deleteIncompleteTurn("s", turn.id), /turn_not_retryable/);
      assert.equal((await repo.getTurn(turn.id))?.status, status);
      continue;
    }
    await assert.rejects(repo.deleteIncompleteTurn("other", turn.id), /turn_not_retryable/);
    await repo.saveDraft("s", "newer typing");
    await assert.rejects(repo.deleteIncompleteTurn("s", turn.id, { text: status, materials: [quote] }), /draft_in_use/);
    assert.ok(await repo.getTurn(turn.id));
    await repo.deleteIncompleteTurn("s", turn.id);
    assert.equal(await repo.getTurn(turn.id), undefined);
    assert.deepEqual(await repo.listEvents(turn.id), []);
    assert.deepEqual(await repo.listCitations(turn.id), []);
    assert.equal(await repo.getAgentState(turn.id), undefined);
  }
  const [completed] = (await repo.listTurns("s")).filter(turn => turn.status === "completed");
  assert.equal((await repo.listCitations(completed.id))[0].materialVersionId, quote.id);
  assert.equal((await repo.listSources("s"))[0].id, quote.id);
  assert.deepEqual(await repo.getMaterials("s", [quote.id]), [quote]);
});

async function until(check: () => boolean, description: string) {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await tick();
  assert.ok(check(), description);
}

async function sidebarFixture(t: TestContext, h: Awaited<ReturnType<typeof harness>>, storeEdition: boolean) {
  // Node versions without Web Locks still exercise the panel owner and its release on close.
  if (!globalThis.navigator?.locks) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    let ownerHeld = false;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: {
      async request(name: string, options: { ifAvailable?: boolean } | (() => unknown), callback: (lock: object | null) => unknown) {
        if (typeof options === "function") return options();
        if (!options.ifAvailable) return callback({ name });
        if (ownerHeld) return callback(null);
        ownerHeld = true;
        try { return await callback({ name }); } finally { ownerHeld = false; }
      },
    } } });
    t.after(() => { if (previous) Object.defineProperty(globalThis, "navigator", previous); else Reflect.deleteProperty(globalThis, "navigator"); });
  }
  // Run the shipped React entry point with the real worker and IDB. Only the DOM, Chrome and model I/O are synthetic.
  const bundle = await build({ entryPoints: ["extension/src/app.tsx"], bundle: true, write: false, format: "iife",
    loader: { ".css": "empty" }, define: { __STORE_EDITION__: String(storeEdition), "process.env.NODE_ENV": '"production"' } });
  const launch = new Function(bundle.outputFiles[0].text);
  let dialogs = 0, opened = 0;
  h.api.sidePanel.open = async () => { opened++; };
  async function openPanel(readOnly = false) {
    const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node });
    document.oninput = null;
    let focused: Element | undefined;
    window.HTMLElement.prototype.focus = function() { focused = this; };
    Object.getPrototypeOf(document.createElement("dialog")).showModal = function(this: Element) { dialogs++; this.setAttribute("open", ""); };
    launch();
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      window.dispatchEvent(new window.Event("pagehide"));
      // Simulate Chrome destroying the side-panel context and its runtime listeners.
      h.api.runtime.onMessage.listeners.splice(1);
    }
    t.after(close);
    const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent === text && !el.closest("[hidden]"))!;
    const prompt = () => document.querySelector<HTMLTextAreaElement>("#prompt")!;
    const submitted = () => document.querySelector("form.composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    async function fill(text: string) {
      const field = prompt();
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
      field.dispatchEvent(new window.Event("input", { bubbles: true }));
      await until(() => document.querySelector<HTMLButtonElement>('button[type="submit"].send-button')?.disabled === false, "typed question is sendable");
    }
    if (readOnly) await until(() => !!document.querySelector(".turn") && !!prompt()?.disabled, "historical turn restored");
    else await until(() => !!prompt() && !prompt().disabled && !!document.querySelector(".page-context") &&
      (!prompt().value || document.querySelector<HTMLButtonElement>("button.send-button")?.disabled === false), "panel restored");
    return { button, prompt, submitted, fill, document, close, get focused() { return focused; } };
  }
  return { openPanel, get dialogs() { return dialogs; }, get opened() { return opened; } };
}

test("the mounted sidebar confirms first send, directly submits follow-ups on reopen, and escalates Think", async t => {
  const h = await harness();
  const fixture = await sidebarFixture(t, h, true);
  const { openPanel } = fixture;
  const connection = createConnectionRevision({ label: "Offline API", protocol: "responses", modelId: "model",
    baseUrl: recipient, toolsEnabled: true });
  await new ConnectionStore().save(connection);
  await credentialVault.open();
  await credentials.save(connection.id, "synthetic-key");
  h.local.defaultConnectionId = connection.id;
  h.local.activeSessionId = "ui-session";
  const repo = await TurnRepository.open();
  t.after(() => repo.close());
  await repo.saveDraftState("ui-session", { text: "First question", materials: [], reasoningEffort: "high" });
  let requests = 0, failNext = false;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    assert.equal(input, recipient + "/responses");
    requests++;
    if (failNext) { failNext = false; return new Response(null, { status: 503 }); }
    return new Response('data: {"type":"response.output_text.delta","delta":"Answer"}\n\ndata: {"type":"response.completed"}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  });

  let panel = await openPanel();
  panel.submitted();
  await until(() => !!panel.button("同意并发送"), "first-send dialog");
  assert.equal(panel.focused, panel.button("同意并发送"));
  assert.equal(requests, 0);
  assert.equal(h.injectionCalls, 0);
  assert.equal(h.permissionRequests.length, 0);
  panel.button("同意并发送").click();
  assert.deepEqual(h.permissionRequests, [[origin + "/*", recipient + "/*"]], "both missing origins requested in the confirming click");
  await until(() => !!panel.document.querySelector(".turn-status.completed") && !panel.prompt().disabled, "first answer completed");
  assert.match(panel.document.querySelector(".page-context")!.textContent!, /已授权 · 后续追问免弹窗/);
  panel.close();
  await until(() => !h.api.runtime.onMessage.listeners[1], "panel detached");
  panel = await openPanel();
  await panel.fill("Second question");
  panel.submitted();
  await until(() => panel.document.querySelectorAll(".turn-status.completed").length === 2 && !panel.prompt().disabled, "follow-up completed after reopen");
  assert.equal(fixture.dialogs, 1);
  assert.equal(requests, 2);

  panel.document.querySelector<HTMLButtonElement>('[aria-label="打开设置"]')!.click();
  await until(() => !!panel.document.querySelector(".chat-view[hidden]"), "settings opened");
  h.api.commands.onCommand.emit("focus-composer", h.tabs.get(1));
  assert.equal(fixture.opened, 1, "sidePanel.open must run during the command");
  await until(() => panel.focused === panel.prompt(), "shortcut returns to the chat composer");
  panel.button("Think").click();
  panel.button("Think").focus();
  h.api.commands.onCommand.emit("add-selection", h.tabs.get(1));
  await until(() => !!panel.document.querySelector(".draft-materials"), "selection delivered");
  assert.equal(panel.focused, panel.prompt());
  await panel.fill("Think question");
  panel.submitted();
  await until(() => !!panel.button("同意并发送"), "first Think needs search disclosure");
  assert.match(panel.document.querySelector("dialog")!.textContent!, /搜索网页/);
  failNext = true;
  panel.button("同意并发送").click();
  await until(() => !!panel.button("将问题放回输入框") && !panel.prompt().disabled, "failed Think turn can be restored");
  panel.button("将问题放回输入框").click();
  await until(() => !panel.document.querySelector(".turn-status.failed") && panel.prompt().value === "Think question" && !panel.prompt().disabled, "retry turn moved to draft");
  assert.equal(panel.button("Think").getAttribute("aria-pressed"), "true");
  assert.ok(panel.document.querySelector(".draft-materials"));
  assert.equal((await repo.getDraftState("ui-session")).reasoningEffort, "high");
  panel.submitted();
  await until(() => panel.document.querySelectorAll(".turn-status.completed").length === 3 && !panel.prompt().disabled, "retry completed");
  assert.equal(fixture.dialogs, 2);
  assert.equal(panel.document.querySelectorAll(".user-message").length, 3);

  await h.api.permissions.remove({ origins: [recipient + "/*"] });
  await panel.fill("Permission removed");
  panel.submitted();
  await until(() => !!panel.button("同意并发送"), "API host removal requires a fresh confirming click");
  await h.navigate(origin + "/new");
  await until(() => !!panel.button("同意并发送")?.disabled && panel.focused === panel.button("取消"), "navigation disables approval and focuses Cancel");
  assert.equal(requests, 4);
});

for (const storeEdition of [false, true]) test(`legacy account history is read-only in the ${storeEdition ? "store" : "dev"} sidebar`, async t => {
  const h = await harness();
  const fixture = await sidebarFixture(t, h, storeEdition);
  const repo = await TurnRepository.open();
  t.after(() => repo.close());
  const sessionId = crypto.randomUUID();
  const connectionRevisionId = storeEdition ? "siwc" : "siwc:old-account";
  const { turn } = await repo.startTurn({ sessionId, requestId: crypto.randomUUID(), prompt: "Historical question",
    binding: { ...binding, connectionRevisionId } });
  await advance(repo, await advance(repo, turn, "started"), "interrupted");
  await repo.saveDraft(sessionId, "Historical draft");
  const api = createConnectionRevision({ label: "Available API", protocol: "responses", modelId: "new-model", baseUrl: recipient, toolsEnabled: true });
  await new ConnectionStore().save(api);
  await credentialVault.open();
  await credentials.save(api.id, "synthetic-key");
  h.local.activeSessionId = sessionId;
  h.local.defaultConnectionId = "siwc";
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; throw new Error("unexpected request"); });

  const panel = await fixture.openPanel(true);
  await until(() => panel.prompt().value === "Historical draft", "original draft restored");
  assert.match(panel.document.querySelector(".user-message")!.textContent!, /Historical question/);
  assert.match(panel.document.querySelector(".connection-notice")!.textContent!, /此旧连接仅支持查看历史。请添加 Responses API 连接并新建对话。/);
  for (const button of [panel.button("Think"), panel.button("将问题放回输入框"), panel.document.querySelector<HTMLButtonElement>("button.send-button")!]) {
    assert.ok(button.disabled);
  }
  panel.submitted();
  panel.document.querySelector<HTMLButtonElement>('[aria-label="新建对话"]')!.click();
  await until(() => !panel.prompt().disabled && !panel.document.querySelector(".turn"), "new conversation accepts a draft");
  assert.match(panel.document.querySelector(".connection-notice")!.textContent!, /请在设置中添加 Responses API 连接。/);
  assert.equal(panel.prompt().value, "");
  assert.deepEqual((await repo.listTurns(sessionId)).map(turn => turn.prompt), ["Historical question"]);
  assert.equal(await repo.getDraft(sessionId), "Historical draft");
  assert.equal(requests, 0);
  assert.equal(h.permissionRequests.length, 0);

  panel.document.querySelector<HTMLButtonElement>('[aria-label="打开设置"]')!.click();
  await until(() => !!panel.document.querySelector(".chat-view[hidden]"), "settings opened");
  assert.match(panel.document.querySelector(".settings-overview")!.textContent!, /尚未设置/);
  assert.match(panel.document.querySelector(".settings-categories")!.textContent!, /API Key、服务地址与默认模型/);
  panel.document.querySelector<HTMLButtonElement>(".settings-category")!.click();
  await until(() => !panel.document.querySelector(".connections-manager")!.closest("[hidden]"), "API connections available");
  assert.equal(!!panel.document.querySelector(".credential-settings"), !storeEdition);
  assert.doesNotMatch(panel.document.querySelector(".settings-view")!.textContent!, /使用 ChatGPT 登录|账号授权|退出并撤销会话|令牌与续期/);
});
