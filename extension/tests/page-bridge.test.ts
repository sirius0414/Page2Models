/** Exercise page-worker consent, document identity, selection delivery, and restart behavior. */
import test from "node:test";
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { isKnownPublicDocument, isTrustedPageSender, pageUrl, permissionPattern, sameDocument } from "../src/pages/policy";
import type { PageInfo } from "../src/pages/policy";
import { authorizePageForSend, capturePage, getCurrentPage } from "../src/pages/bridge";
import { authorizeSend } from "../src/execution/preflight";
import { createConnectionRevision } from "../src/providers/connections";
import type { DocumentIdentity } from "../src/materials/types";

/** Minimal event bus lets tests inject browser lifecycle events in a controlled order. */
function event() {
  const listeners: ((...args: any[]) => any)[] = [];
  return { addListener: (fn: (...args: any[]) => any) => listeners.push(fn), removeListener: (fn: (...args: any[]) => any) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }, emit: (...args: any[]) => listeners.map(fn => fn(...args)), listeners };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let harnessSequence = 0;
/** Create isolated browser/storage doubles and load a fresh worker module per scenario. */
async function harness(seed: { session?: Record<string, any>; local?: Record<string, any>; origins?: string[]; selectionText?: string; denyHostRequest?: boolean } = {}) {
  const session: Record<string, any> = structuredClone(seed.session ?? {});
  const local: Record<string, any> = structuredClone(seed.local ?? {});
  const origins = new Set<string>(seed.origins);
  const permissionRequests: string[][] = [];
  const frames = new Map<number, { url: string; documentId: string; documentLifecycle: string }>([[1, { url: "https://private.example/doc-a", documentId: "doc-a", documentLifecycle: "active" }]]);
  const tabs = new Map<number, any>([[1, { id: 1, url: "https://private.example/doc-a", title: "A", status: "complete", windowId: 1 }]]);
  const onMessage = event();
  let active = 1;
  let injectionCalls = 0;
  let beforeInjectionReturn: (() => Promise<void>) | undefined;
  let beforeFrameRead: (() => Promise<void>) | undefined;
  const nav = { onBeforeNavigate: event(), onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event(), getFrame: async ({ tabId }: { tabId: number }) => { const before = beforeFrameRead; beforeFrameRead = undefined; if (before) await before(); return frames.get(tabId); } };
  const permissions = {
    getAll: async () => ({ origins: [...origins] }), onRemoved: event(), contains: async ({ origins: requested }: { origins: string[] }) => requested.every(value => origins.has(value)),
    request: async ({ origins: requested }: { origins: string[] }) => {
      permissionRequests.push(requested);
      if (seed.denyHostRequest) return false;
      requested.forEach(value => origins.add(value));
      return true;
    },
    remove: async ({ origins: requested }: { origins: string[] }) => { requested.forEach(value => origins.delete(value)); permissions.onRemoved.emit({ origins: requested }); return true; },
  };
  const storage = (data: Record<string, any>) => ({ remove: async (key: string) => { delete data[key]; }, setAccessLevel: async () => {}, get: async (key: string) => ({ [key]: structuredClone(data[key]) }), set: async (input: Record<string, any>) => { Object.assign(data, structuredClone(input)); } });
  const api = {
    runtime: { id: "extension-test", getURL: (path: string) => `chrome-extension://extension-test/${path}`, onMessage, onInstalled: event(), onStartup: event(), sendMessage: async (message: Record<string, unknown>) => {
      if (message.channel !== "page2models.pages") return;
      try { return { ok: true, value: await request(String(message.type), message) }; }
      catch (error) { return { ok: false, error: (error as Error).message }; }
    } },
    storage: { session: storage(session), local: storage(local) },
    permissions, webNavigation: nav,
    tabs: { get: async (id: number) => { if (!tabs.has(id)) throw new Error("no tab"); return tabs.get(id); }, query: async (query: { active?: boolean }) => query.active ? [tabs.get(active)] : [...tabs.values()], update: async (id: number) => { active = id; return tabs.get(id); }, create: async ({ url }: { url: string }) => ({ id: 99, url }), onRemoved: event(), onUpdated: event(), onActivated: event() },
    windows: { update: async () => {}, onFocusChanged: event() },
    sidePanel: { open: async () => {} }, action: { onClicked: event() }, commands: { onCommand: event() },
    contextMenus: { onClicked: event(), removeAll: (cb: () => void) => cb(), create: (_: unknown, cb: () => void) => cb() },
    scripting: { executeScript: async ({ target, args }: any) => {
      injectionCalls++;
      const input = args[0];
      const value = input.action === "locate" ? { ok: true, status: "located" } : {
        ok: true, url: frames.get(target.tabId)?.url, title: "A", text: input.mode === "selection" ? seed.selectionText ?? "  selected code" : "Document A body",
        contentHash: "a".repeat(64), scope: { kind: input.mode === "selection" ? "selection" : "main", complete: true, description: "Read main region" },
        ...(input.mode === "selection" ? { anchor: { exact: seed.selectionText ?? "  selected code", prefix: "", suffix: "", start: 0, end: (seed.selectionText ?? "  selected code").length } } : {}),
      };
      if (beforeInjectionReturn) await beforeInjectionReturn();
      return [{ documentId: target.documentIds[0], frameId: 0, result: value }];
    } },
  };
  (globalThis as any).chrome = api;
  const { installPageWorker } = await import(`../src/pages/worker.ts?test=${++harnessSequence}`);
  installPageWorker();
  // Use the same versioned request envelope and trusted sender shape as the real UI.
  async function request(type: string, data: Record<string, unknown> = {}, sender: any = { id: api.runtime.id, url: api.runtime.getURL("index.html") }): Promise<any> {
    return new Promise((resolve, reject) => {
      const handled = onMessage.listeners[0]({ channel: "page2models.pages", version: 1, type, ...data }, sender, (response: any) => response.ok ? resolve(response.value) : reject(new Error(response.error)));
      if (handled === undefined) { /* synchronous rejection calls respond */ }
    });
  }
  async function navigate(url: string, doc = "doc-a", kind: "onCommitted" | "onHistoryStateUpdated" = "onHistoryStateUpdated") {
    frames.set(1, { url, documentId: doc, documentLifecycle: "active" }); tabs.get(1).url = url;
    nav[kind].emit({ tabId: 1, frameId: 0, url, documentId: doc }); await tick();
  }
  return { api, request, navigate, session, local, origins, permissionRequests, tabs, frames, get injectionCalls() { return injectionCalls; }, setBeforeInjectionReturn(fn: () => Promise<void>) { beforeInjectionReturn = fn; }, setBeforeFrameRead(fn: () => Promise<void>) { beforeFrameRead = fn; }, setActive(id: number) { active = id; } };
}

test("public catalog is exact host/path and rejects sensitive query or lookalike origins", () => {
  assert.equal(isKnownPublicDocument("https://developer.mozilla.org/en-US/docs/Web/API"), true);
  assert.equal(isKnownPublicDocument("https://developer.mozilla.org.evil.test/en-US/docs/Web/API"), false);
  assert.equal(isKnownPublicDocument("https://developer.mozilla.org/en-US/docs/Web/API?token=secret"), false);
  assert.equal(isKnownPublicDocument("https://developer.mozilla.org/account/profile"), false);
  assert.equal(isKnownPublicDocument("http://developer.mozilla.org/en-US/docs/Web/API"), false);
  assert.equal(permissionPattern("https://private.example:444"), "https://private.example/*");
});

test("trusted channel rejects forged content-script sender even with extension ID", () => {
  const good = { id: "abc", url: "chrome-extension://abc/index.html" };
  assert.equal(isTrustedPageSender(good, "abc", good.url), true);
  assert.equal(isTrustedPageSender({ ...good, tab: { id: 1 } as chrome.tabs.Tab }, "abc", good.url), false);
  assert.equal(isTrustedPageSender({ ...good, tab: { id: 1, url: good.url } as chrome.tabs.Tab }, "abc", good.url), true);
  assert.equal(isTrustedPageSender({ ...good, origin: "null" }, "abc", good.url), false);
  assert.equal(isTrustedPageSender({ ...good, url: "https://private.example/" }, "abc", good.url), false);
  assert.equal(isTrustedPageSender({ ...good, frameId: 1 }, "abc", good.url), false);
  assert.equal(isTrustedPageSender({ ...good, id: "other" }, "abc", good.url), false);
});

test("unknown document metadata does not read body; grant is exact and survives only the same document", async () => {
  const h = await harness();
  const page = await h.request("current") as PageInfo;
  assert.equal(page.permission, "required"); assert.equal(h.injectionCalls, 0);
  await assert.rejects(h.request("capture", { identity: page.identity }), /page_permission_required/);
  h.origins.add("https://private.example/*");
  await h.request("grant", { identity: page.identity, addedBrowserPermission: true });
  assert.equal(h.injectionCalls, 0, "authorization alone must not read a body");
  const first = await h.request("capture", { identity: page.identity });
  assert.equal(first.text, "Document A body");
  assert.equal((await h.request("current")).permission, "document");
  h.api.tabs.onActivated.emit({ tabId: 2, windowId: 1 }); await tick();
  assert.equal((await h.request("current")).permission, "document", "focus alone must not invalidate");
  await h.navigate("https://private.example/doc-b");
  assert.equal((await h.request("current")).permission, "required");
  await assert.rejects(h.request("capture", { identity: page.identity }), /page_document_changed/);
  await h.navigate("https://private.example/doc-a");
  const revisited = await h.request("current");
  assert.equal(revisited.permission, "required");
  assert.equal(sameDocument(page.identity, revisited.identity), false, "A→B→A cannot reuse old authorization");
});

test("Send requests missing browser access in its click and authorizes only the displayed document", async () => {
  const h = await harness();
  const page = (await getCurrentPage())!;
  const access = authorizePageForSend(page);
  assert.deepEqual(h.permissionRequests, [["https://private.example/*"]], "request must run before the click returns");
  await access;
  assert.equal(h.injectionCalls, 0);
  assert.equal((await capturePage(page.identity)).text, "Document A body");
  const followup = (await getCurrentPage())!;
  assert.equal(followup.permission, "document");
  await authorizePageForSend(followup);
  assert.equal(h.permissionRequests.length, 1);
  assert.deepEqual(await h.request("sites"), []);
  await h.navigate("https://private.example/doc-b");
  assert.equal((await getCurrentPage())!.permission, "required");
});

test("subscription Think only needs consent for the displayed document", async () => {
  const h = await harness();
  const page = (await getCurrentPage())!;
  const sending = authorizeSend(page, undefined, "think");
  assert.deepEqual(h.permissionRequests, [["https://private.example/*"]], "prompt within the Send gesture");
  await sending;
  assert.equal((await capturePage(page.identity)).text, "Document A body");
  assert.deepEqual([...h.origins], ["https://private.example/*"]);

  const denied = await harness({ denyHostRequest: true });
  await assert.rejects(authorizeSend((await getCurrentPage())!, undefined, "think"), /page_permission_denied/);
  assert.equal(denied.injectionCalls, 0);
});

test("Responses Think uses the configured model host and document grants exclusively", async () => {
  const h = await harness({ origins: ["https://models.example/*"] });
  const connection = createConnectionRevision({ label: "API", protocol: "responses", modelId: "example", toolsEnabled: true, baseUrl: "https://models.example/v1" });
  const page = (await getCurrentPage())!;
  await assert.rejects(authorizeSend(page, { ...connection, toolsEnabled: false }, "think"), /think_tools_unavailable/);
  await assert.rejects(authorizeSend(page, { ...connection, protocol: "chat-completions" }, "fast"), /legacy_connection_read_only/);
  assert.equal(h.permissionRequests.length, 0);
  await authorizeSend(page, connection, "think");
  assert.deepEqual(h.permissionRequests, [["https://private.example/*"]]);
  const authorized = (await getCurrentPage())!;
  await authorizeSend(authorized, { ...connection, toolsEnabled: false }, "fast");
  h.origins.delete("https://models.example/*");
  await assert.rejects(authorizeSend(authorized, connection, "fast"), /api_permission_required/);
});

test("denying the browser's Send request leaves the document unread", async () => {
  const h = await harness({ denyHostRequest: true });
  const page = (await getCurrentPage())!;
  await assert.rejects(authorizePageForSend(page), /page_permission_denied/);
  assert.equal((await getCurrentPage())!.permission, "required");
  await assert.rejects(capturePage(page.identity), /page_permission_required/);
  assert.equal(h.injectionCalls, 0);
});

test("a failed document-grant write releases Send's temporary host permission", async () => {
  const h = await harness();
  const page = (await getCurrentPage())!;
  const store = h.api.storage.session.set;
  h.api.storage.session.set = async input => {
    if (input.pageAccessSessionV1.grants["1"]) throw new Error("storage unavailable");
    await store(input);
  };
  await assert.rejects(authorizePageForSend(page), /page_read_failed/);
  assert.equal((await getCurrentPage())!.permission, "required");
  assert.equal(h.origins.size, 0);
  assert.deepEqual(h.local.pageTemporaryHostOriginsV1, []);
  assert.equal(h.session.pageAccessSessionV1.grants["1"], undefined);
  assert.equal(h.injectionCalls, 0);
});

test("rolling back a failed Send grant preserves a concurrent successful grant", async () => {
  const h = await harness();
  const page = (await getCurrentPage())!;
  const store = h.api.storage.session.set;
  let startWrite!: () => void, finishWrite!: () => void;
  const started = new Promise<void>(resolve => { startWrite = resolve; });
  const finish = new Promise<void>(resolve => { finishWrite = resolve; });
  h.api.storage.session.set = async input => {
    if (input.pageAccessSessionV1.grants["1"]) {
      h.api.storage.session.set = store;
      startWrite(); await finish;
      throw new Error("storage unavailable");
    }
    await store(input);
  };
  const failed = assert.rejects(authorizePageForSend(page), /page_read_failed/);
  await started;
  const other = h.request("grant", { identity: page.identity });
  await tick(); finishWrite();
  await Promise.all([failed, other]);
  assert.equal((await getCurrentPage())!.permission, "document");
  assert.deepEqual(h.session.pageAccessSessionV1.grants["1"], page.identity);
  assert.equal(h.origins.has("https://private.example/*"), true);
  assert.equal(h.injectionCalls, 0);
});

test("Send with activeTab access leaves a pending selection for its own approval", async () => {
  const h = await harness();
  h.api.contextMenus.onClicked.emit({ menuItemId: "page2models-add-selection", selectionText: "  selected code", frameId: 0 }, h.tabs.get(1));
  await tick(); await tick();
  const page = (await getCurrentPage())!;
  assert.equal(page.browserPermission, true);
  await authorizePageForSend(page);
  assert.deepEqual(h.permissionRequests, []);
  assert.equal(h.injectionCalls, 0);
  assert.equal((await capturePage(page.identity)).kind, "page");
  const inbox = await h.request("selections");
  assert.deepEqual(inbox.pending.identity, page.identity);
  assert.deepEqual(inbox.items, []);
});

test("switching tabs during browser approval cancels Send and rolls back only newly requested host access", async () => {
  for (const alreadyGranted of [false, true]) {
    const h = await harness();
    const page = (await getCurrentPage())!;
    if (alreadyGranted) h.origins.add("https://private.example/*");
    const access = authorizePageForSend(page);
    h.tabs.set(2, { ...h.tabs.get(1), id: 2 });
    h.setActive(2);
    await assert.rejects(access, /page_document_changed/);
    assert.equal(h.origins.has("https://private.example/*"), alreadyGranted);
    assert.equal(h.injectionCalls, 0);
    h.setActive(1);
    assert.equal((await getCurrentPage())!.permission, "required");
  }
});

test("switching tabs while Send captures a readable document discards that result", async () => {
  const h = await harness({ origins: ["https://private.example/*"] });
  const page = (await getCurrentPage())!;
  await authorizePageForSend(page);
  h.tabs.set(2, { ...h.tabs.get(1), id: 2 });
  h.setBeforeInjectionReturn(async () => { h.setActive(2); });
  await assert.rejects(capturePage(page.identity), /page_document_changed/);
});

// Race coverage: an equal final URL must not revive a capture from an earlier navigation.
test("capture rejects a document which navigates away and back while injection is pending", async () => {
  const h = await harness();
  h.origins.add("https://private.example/*");
  const page = await h.request("current");
  await h.request("grant", { identity: page.identity });
  h.setBeforeInjectionReturn(async () => { await h.navigate("https://private.example/doc-b"); await h.navigate("https://private.example/doc-a"); });
  await assert.rejects(h.request("capture", { identity: page.identity }), /page_document_changed/);
});

test("right-click pending selection never persists pre-consent; deny preserves unrelated state", async () => {
  const h = await harness(); await h.request("current");
  h.api.contextMenus.onClicked.emit({ menuItemId: "page2models-add-selection", selectionText: "  selected code", frameId: 0 }, h.tabs.get(1));
  await tick(); await tick();
  const pending = await h.request("selections");
  assert.equal(pending.pending.permission, "required"); assert.deepEqual(pending.items, []); assert.equal(h.injectionCalls, 0);
  assert.equal(JSON.stringify(h.session).includes("selected code"), false);
  await h.request("discard_selection");
  assert.equal((await h.request("selections")).pending, undefined); assert.equal(h.injectionCalls, 0);
});

test("selection authorization queues exact excerpt until durable draft acknowledgment", async () => {
  const h = await harness(); await h.request("current");
  h.api.contextMenus.onClicked.emit({ menuItemId: "page2models-add-selection", selectionText: "  selected code", frameId: 0 }, h.tabs.get(1));
  await tick(); await tick();
  const pending = await h.request("selections");
  await h.request("grant", { identity: pending.pending.identity });
  const inbox = await h.request("selections");
  assert.equal(inbox.items.length, 1); assert.equal(inbox.items[0].material.text, "  selected code");
  assert.equal((await h.request("selections")).items.length, 1, "peek cannot lose material on UI write failure");
  await h.request("ack_selections", { ids: [inbox.items[0].deliveryId] });
  assert.equal((await h.request("selections")).items.length, 0);
});

test("site grants stay exact origin and browser revoke stops new reads", async () => {
  const h = await harness(); h.origins.add("https://private.example/*");
  const page = await h.request("current"); await h.request("remember", { identity: page.identity });
  await h.navigate("https://private.example/doc-b");
  assert.equal((await h.request("current")).permission, "site");
  await h.navigate("https://child.private.example/doc-b");
  assert.equal((await h.request("current")).permission, "required");
  await h.navigate("https://private.example:444/doc-b");
  assert.equal((await h.request("current")).permission, "required", "Chrome's port-wildcard permission never expands product origin allowlist");
  await h.navigate("https://private.example/doc-b");
  const beforeRevoke = await h.request("current");
  await h.api.permissions.remove({ origins: ["https://private.example/*"] }); await tick();
  await assert.rejects(h.request("capture", { identity: beforeRevoke.identity }), /page_permission_required|page_permission_revoked/);
  assert.deepEqual(await h.request("sites"), []);
});

test("source navigation reuses original tab only with verified unchanged identity", async () => {
  const h = await harness(); h.origins.add("https://private.example/*");
  const page = await h.request("current"); await h.request("grant", { identity: page.identity });
  const material = await h.request("capture", { identity: page.identity });
  assert.equal((await h.request("locate", { material })).status, "located");
  const calls = h.injectionCalls;
  await h.navigate("https://private.example/doc-a", "reloaded-document", "onCommitted");
  assert.equal((await h.request("locate", { material })).status, "changed");
  assert.equal(h.injectionCalls, calls, "reloaded document is never guessed/highlighted");
  h.tabs.delete(1);
  assert.equal((await h.request("locate", { material })).status, "opened");
});


test("unrelated browser navigation does not collect its metadata", async () => {
  const h = await harness();
  await h.request("current");
  h.api.webNavigation.onCommitted.emit({ tabId: 99, frameId: 0, url: "https://unrelated.example/private-route", documentId: "unrelated" });
  await tick(); await tick();
  assert.equal(JSON.stringify(h.session).includes("unrelated.example"), false);
});

test("revocation of an unrelated origin preserves a document's activeTab grant", async () => {
  const h = await harness(); await h.request("current");
  h.api.action.onClicked.emit(h.tabs.get(1)); await tick(); await tick();
  const page = await h.request("current");
  assert.equal(page.browserPermission, true);
  await h.request("grant", { identity: page.identity });
  h.api.permissions.onRemoved.emit({ origins: ["https://unrelated.example/*"] });
  await tick();
  assert.equal((await h.request("current")).permission, "document");
  assert.equal((await h.request("capture", { identity: page.identity })).text, "Document A body");
});

test("browser revoke followed by regrant cannot rescue an already running capture", async () => {
  const h = await harness(); h.origins.add("https://private.example/*");
  const page = await h.request("current"); await h.request("grant", { identity: page.identity });
  h.setBeforeInjectionReturn(async () => {
    await h.api.permissions.remove({ origins: ["https://private.example/*"] });
    h.origins.add("https://private.example/*");
    await h.request("grant", { identity: page.identity });
  });
  await assert.rejects(h.request("capture", { identity: page.identity }), /page_permission_revoked/);
});

test("temporary host cleanup does not revoke another document on a different port", async () => {
  const h = await harness(); h.origins.add("https://private.example/*");
  const first = await h.request("current");
  await h.request("grant", { identity: first.identity, addedBrowserPermission: true });
  h.frames.set(2, { url: "https://private.example:444/doc", documentId: "port-doc", documentLifecycle: "active" });
  h.tabs.set(2, { id: 2, url: "https://private.example:444/doc", title: "Port", status: "complete", windowId: 1 });
  h.setActive(2);
  const second = await h.request("current");
  await h.request("grant", { identity: second.identity });
  await h.request("revoke_document", { identity: first.identity });
  assert.equal(h.origins.has("https://private.example/*"), true);
  assert.equal((await h.request("current")).permission, "document");
  await h.request("revoke_document", { identity: second.identity });
  assert.equal(h.origins.has("https://private.example/*"), false, "last same-pattern document releases temporary host access");
});

// Worker suspension preserves session consent; a browser restart intentionally resets it.
test("worker reclamation restores exact temporary document grant; browser startup clears it", async () => {
  const first = await harness(); first.origins.add("https://private.example/*");
  const page = await first.request("current");
  await first.request("grant", { identity: page.identity, addedBrowserPermission: true });
  await tick(); await tick();
  const recovered = await harness({ session: first.session, local: first.local, origins: [...first.origins] });
  const restored = await recovered.request("current");
  assert.equal(restored.permission, "document");
  assert.deepEqual(restored.identity, page.identity);
  recovered.api.runtime.onStartup.emit(); await tick(); await tick();
  assert.equal((await recovered.request("current")).permission, "required");
  assert.equal(recovered.origins.has("https://private.example/*"), false);
});

test("browser restart cleans temporary host permissions even when session storage was erased", async () => {
  const h = await harness({ local: { pageTemporaryHostOriginsV1: ["https://private.example"], pageRememberedOriginsV1: [] }, origins: ["https://private.example/*"] });
  const page = await h.request("current");
  assert.equal(page.permission, "required"); assert.equal(page.browserPermission, false);
  assert.deepEqual(h.local.pageTemporaryHostOriginsV1, []);
});


test("context-menu normalized whitespace never replaces original code in the selection inbox", async () => {
  const code = "if (fd == -1) {\n    return -1;\n}\n";
  const h = await harness({ selectionText: code }); await h.request("current");
  h.api.contextMenus.onClicked.emit({ menuItemId: "page2models-add-selection", selectionText: "if (fd == -1) { return -1; }", frameId: 0 }, h.tabs.get(1));
  await tick(); await tick();
  const pending = await h.request("selections");
  await h.request("grant", { identity: pending.pending.identity });
  const inbox = await h.request("selections");
  assert.equal(inbox.error, undefined);
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].material.text, code);
  assert.equal(inbox.items[0].material.anchor.exact, code);
});


test("right-click freezes event page URL before an asynchronous document lookup", async () => {
  const h = await harness(); h.origins.add("https://private.example/*");
  const page = await h.request("current"); await h.request("remember", { identity: page.identity });
  h.setBeforeFrameRead(async () => { await h.navigate("https://private.example/doc-b", "doc-b", "onCommitted"); });
  h.api.contextMenus.onClicked.emit({ menuItemId: "page2models-add-selection", selectionText: "  selected code", frameId: 0, pageUrl: page.identity.url }, h.tabs.get(1));
  await tick(); await tick(); await tick();
  const inbox = await h.request("selections");
  assert.equal(inbox.error, "page_document_changed"); assert.deepEqual(inbox.items, []); assert.equal(inbox.pending, undefined);
  assert.equal(h.injectionCalls, 0, "a gesture on A cannot read or authorize B");
  assert.equal(h.session.pageAccessSessionV1.gestures["1"], undefined);
});

test("keyboard selection freezes the command tab URL before document lookup", async () => {
  const h = await harness(); h.origins.add("https://private.example/*");
  const page = await h.request("current"); await h.request("remember", { identity: page.identity });
  h.setBeforeFrameRead(async () => { await h.navigate("https://private.example/doc-b", "doc-b", "onCommitted"); });
  h.api.commands.onCommand.emit("add-selection", h.tabs.get(1));
  await tick(); await tick(); await tick();
  assert.equal((await h.request("selections")).error, "page_document_changed");
  assert.equal(h.injectionCalls, 0);
});

test("right-click rejects malformed or mismatched browser event page URLs", async () => {
  const h = await harness(); await h.request("current");
  h.api.contextMenus.onClicked.emit({ menuItemId: "page2models-add-selection", selectionText: "  selected code", frameId: 0, pageUrl: "https://private.example/different" }, h.tabs.get(1));
  await tick();
  assert.equal((await h.request("selections")).error, "page_document_changed");
  h.api.contextMenus.onClicked.emit({ menuItemId: "page2models-add-selection", selectionText: "  selected code", frameId: 0, pageUrl: "javascript:alert(1)" }, h.tabs.get(1));
  await tick();
  assert.equal((await h.request("selections")).error, "page_unsupported");
  assert.equal(h.injectionCalls, 0);
});


test("selection entry rejects same-URL return after navigation during its first frame lookup", async () => {
  const h = await harness(); h.origins.add("https://private.example/*");
  const page = await h.request("current"); await h.request("remember", { identity: page.identity });
  h.setBeforeFrameRead(async () => {
    await h.navigate("https://private.example/doc-b", "doc-a", "onHistoryStateUpdated");
    await h.navigate(page.identity.url, "doc-a", "onHistoryStateUpdated");
  });
  h.api.contextMenus.onClicked.emit({ menuItemId: "page2models-add-selection", selectionText: "  selected code", frameId: 0, pageUrl: page.identity.url }, h.tabs.get(1));
  await tick(); await tick(); await tick(); await tick();
  const inbox = await h.request("selections");
  assert.equal(inbox.error, "page_document_changed"); assert.deepEqual(inbox.items, []);
  assert.equal(h.injectionCalls, 0);
});


test("reading URL policy excludes only this application's loopback SIWC callback", () => {
  for (const value of [
    "http://127.0.0.1/auth/callback",
    "http://127.0.0.1:45678/auth/callback?code=synthetic-code&state=synthetic-state",
    "http://127.0.0.1:65535/auth/callback?error=access_denied#ignored",
    "http://127.0.0.1:80/auth/callback?arbitrary=query",
  ]) assert.equal(pageUrl(value), null);
  for (const value of [
    "http://127.0.0.1:4173/docs",
    "http://127.0.0.1:4173/auth/callback-explained",
    "http://localhost:4173/docs",
    "http://localhost:4173/auth/callback",
    "https://docs.example/auth/callback",
  ]) assert.equal(pageUrl(value)?.href, value);
});

test("SIWC callback is neither current reading page nor a selection source", async () => {
  const h = await harness({ origins: ["http://127.0.0.1/*"] });
  const url = "http://127.0.0.1:45678/auth/callback?code=synthetic-credential-only&state=synthetic";
  h.frames.set(1, { url, documentId: "callback-document", documentLifecycle: "active" });
  h.tabs.set(1, { id: 1, url, title: "Callback", status: "complete", windowId: 1 });
  assert.equal(await h.request("current"), null);
  h.api.contextMenus.onClicked.emit({ menuItemId: "page2models-add-selection", selectionText: "synthetic-credential-only", frameId: 0, pageUrl: url }, h.tabs.get(1));
  await tick(); await tick();
  const fromMenu = await h.request("selections");
  assert.equal(fromMenu.error, "page_unsupported"); assert.deepEqual(fromMenu.items, []); assert.equal(fromMenu.pending, undefined);
  h.api.commands.onCommand.emit("add-selection", h.tabs.get(1));
  await tick(); await tick();
  const fromCommand = await h.request("selections");
  assert.equal(fromCommand.error, "page_unsupported"); assert.deepEqual(fromCommand.items, []); assert.equal(fromCommand.pending, undefined);
  assert.equal(h.injectionCalls, 0);
  assert.equal(JSON.stringify(h.session).includes("synthetic-credential-only"), false);
});


test("tracked document navigation to SIWC callback stores only an empty epoch tombstone", async () => {
  const h = await harness();
  const page = await h.request("current");
  const callback = "http://127.0.0.1:45678/auth/callback?code=synthetic-do-not-store&state=synthetic";
  await h.navigate(callback, "callback-document", "onCommitted"); await tick(); await tick();
  assert.equal(await h.request("current"), null);
  assert.equal(JSON.stringify(h.session).includes("synthetic-do-not-store"), false);
  assert.equal(JSON.stringify(h.session).includes("/auth/callback"), false);
  const tombstone = h.session.pageAccessSessionV1.navigation["1"];
  assert.equal(tombstone.url, ""); assert.equal(tombstone.documentId, ""); assert.ok(tombstone.epoch > page.identity.navigationEpoch);
  await h.navigate(page.identity.url, page.identity.documentId);
  const restored = await h.request("current");
  assert.equal(sameDocument(restored.identity, page.identity), false);
});

// Seed legacy persisted metadata to verify cleanup runs before page state is exposed.
test("worker startup scrubs old callback metadata while preserving unrelated page state", async () => {
  const callback = "http://127.0.0.1:45678/auth/callback?code=synthetic-old-secret&state=synthetic";
  const callbackIdentity = { url: callback, tabId: 1, frameId: 0, documentId: "old-callback", navigationEpoch: 123, documentKey: callback };
  const normalUrl = "http://127.0.0.1:4173/docs";
  const normalIdentity = { url: normalUrl, tabId: 2, frameId: 0, documentId: "local-doc", navigationEpoch: 99, documentKey: normalUrl };
  const saved = {
    navigation: { "1": { url: callback, documentId: "old-callback", epoch: 123 }, "2": { url: normalUrl, documentId: "local-doc", epoch: 99 } },
    grants: { "1": callbackIdentity, "2": normalIdentity }, gestures: { "1": callbackIdentity, "2": normalIdentity }, temporaryOrigins: [],
    selections: [{ deliveryId: "callback", material: { source: callbackIdentity } }, { deliveryId: "keep-local", material: { source: normalIdentity } }],
  };
  const h = await harness({ session: { pageAccessSessionV1: saved } });
  const inbox = await h.request("selections");
  const restored = h.session.pageAccessSessionV1;
  assert.equal(JSON.stringify(restored).includes("synthetic-old-secret"), false);
  assert.equal(JSON.stringify(restored).includes("/auth/callback"), false);
  assert.deepEqual(restored.navigation["2"], saved.navigation["2"]);
  assert.deepEqual(restored.grants["2"], normalIdentity); assert.deepEqual(restored.gestures["2"], normalIdentity);
  assert.equal(restored.grants["1"], undefined); assert.equal(restored.gestures["1"], undefined);
  assert.deepEqual(inbox.items.map((item: { deliveryId: string }) => item.deliveryId), ["keep-local"]);
});

test("search feature upgrade removes only the old wildcard and keeps individually remembered sites", async () => {
  const h = await harness({
    origins: ["https://*/*", "https://private.example/*"],
    local: { externalReadingEnabled: false, pageRememberedOriginsV1: ["https://private.example"] },
  });
  const page = await h.request("current");
  assert.equal(page.permission, "site");
  assert.equal(h.origins.has("https://*/*"), false);
  assert.equal(h.origins.has("https://private.example/*"), true);
  assert.equal(h.local.externalReadingEnabled, undefined);
  assert.equal(JSON.stringify(h.local).includes("private.example"), false);
});

test("user-granted broad access with no old search setting survives upgrade", async () => {
  const h = await harness({ origins: ["https://*/*"] });
  await h.request("current");
  assert.equal(h.origins.has("https://*/*"), true);
});

test("selected background tabs retain exact document identities and do not activate or consume selections", async () => {
  const h = await harness();
  h.tabs.set(2,{id:2,windowId:1,url:"https://second.example/reference",title:"Second",status:"complete"});
  h.frames.set(2,{url:"https://second.example/reference",documentId:"second-v1",documentLifecycle:"active"});
  const pages = await h.request("list_tabs",{windowId:1}) as PageInfo[];
  const secondary = pages.find(item => item.identity.tabId === 2)!;
  assert.ok(secondary);
  assert.equal(h.injectionCalls,0);
  await assert.rejects(h.request("capture_selected",{identity:secondary.identity}),/page_permission_required/);
  await h.api.permissions.request({origins:["https://second.example/*"]});
  await h.request("grant_selected",{identity:secondary.identity,addedBrowserPermission:true});
  const captured=await h.request("capture_selected",{identity:secondary.identity});
  assert.equal(captured.source.documentId,"second-v1");
  assert.equal((await h.request("current")).identity.tabId,1);
  await assert.rejects(h.request("capture",{identity:secondary.identity}),/page_document_changed/);
  h.frames.set(2,{url:"https://second.example/reference",documentId:"second-v2",documentLifecycle:"active"});
  await assert.rejects(h.request("capture_selected",{identity:secondary.identity}),/page_document_changed/);
  const restored = await h.request("reopen_page",{identity:secondary.identity,windowId:1});
  assert.equal(restored.identity.documentId,"second-v2");
  assert.equal(restored.permission,"required");
  assert.equal((await h.request("current")).identity.tabId,1);
});

test("the selected-page grant on a background document does not accept a pending right-click quote", async () => {
  const h=await harness();
  h.api.contextMenus.onClicked.emit({menuItemId:"page2models-add-selection",selectionText:"  selected code",frameId:0},h.tabs.get(1));
  await tick(); await tick();
  const pending=await h.request("selections");
  assert.ok(pending.pending);
  await h.request("grant_selected",{identity:pending.pending.identity});
  const inbox=await h.request("selections");
  assert.equal(inbox.items.length,0);
  assert.ok(inbox.pending);
});
