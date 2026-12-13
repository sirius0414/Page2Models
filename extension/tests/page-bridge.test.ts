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

import { harness, tick } from "./fixtures/page-worker";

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
  const h = await harness({ local: { autoReadOnOpen: false } });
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
  const h = await harness({ local: { autoReadOnOpen: false } }); await h.request("current");
  h.api.contextMenus.onClicked.emit({ menuItemId: "page2models-add-selection", selectionText: "  selected code", frameId: 0 }, h.tabs.get(1));
  await tick(); await tick();
  const pending = await h.request("selections");
  assert.equal(pending.pending.permission, "required"); assert.deepEqual(pending.items, []); assert.equal(h.injectionCalls, 0);
  assert.equal(JSON.stringify(h.session).includes("selected code"), false);
  await h.request("discard_selection");
  assert.equal((await h.request("selections")).pending, undefined); assert.equal(h.injectionCalls, 0);
});

test("selection authorization queues exact excerpt until durable draft acknowledgment", async () => {
  const h = await harness({ local: { autoReadOnOpen: false } }); await h.request("current");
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

test("the toolbar click opens the sidebar synchronously and its activeTab grant survives an unrelated revocation", async t => {
  const h = await harness(); await h.request("current");
  const open = t.mock.method(h.api.sidePanel, "open");
  const options = t.mock.method(h.api.sidePanel, "setOptions");
  h.api.action.onClicked.emit(h.tabs.get(1));
  assert.deepEqual(options.mock.calls[0]?.arguments, [{ tabId: 1, path: "index.html", enabled: true }]);
  assert.deepEqual(open.mock.calls[0]?.arguments, [{ tabId: 1 }]);
  await tick(); await tick();
  const page = await h.request("current");
  assert.equal(page.browserPermission, true);
  assert.equal(page.permission, "document");
  assert.equal(page.autoRead, true);
  assert.equal(h.injectionCalls, 0, "the toolbar alone cannot extract the body");
  assert.deepEqual(h.permissionRequests, []);
  assert.deepEqual(await h.request("sites"), []);
  h.api.permissions.onRemoved.emit({ origins: ["https://unrelated.example/*"] });
  await tick();
  assert.equal((await h.request("current")).permission, "document");
  assert.equal((await h.request("capture", { identity: page.identity })).text, "Document A body");
  await h.navigate(page.identity.url, "new-document", "onCommitted");
  assert.equal((await h.request("current")).permission, "required");
  h.api.commands.onCommand.emit("focus-composer", h.tabs.get(1));
  await tick();
  assert.equal((await h.request("current")).permission, "document");
  assert.deepEqual(h.permissionRequests, []);
  await h.request("revoke_document", { identity: (await h.request("current")).identity });
  assert.equal((await h.request("current")).permission, "required");
});

test("global mode opens the window panel synchronously and per-page mode keeps the active tab enabled", async t => {
  const h = await harness({ local: { sidebarMode: "global" } });
  assert.equal((await h.request("get_panel_state")).sidebarMode, "global");
  const open = t.mock.method(h.api.sidePanel, "open");
  const options = t.mock.method(h.api.sidePanel, "setOptions");
  h.api.action.onClicked.emit(h.tabs.get(1));
  assert.deepEqual(open.mock.calls[0]?.arguments, [{ windowId: 1 }]);
  assert.equal(options.mock.callCount(), 0);
  assert.equal((await h.request("get_panel_state", { tabId: 1 })).explicitOpen, true);
  assert.equal((await h.request("get_panel_state", { tabId: 1 })).explicitOpen, false);
  await h.request("set_sidebar_mode", { mode: "per-page", activeTabId: 1 });
  assert.deepEqual(options.mock.calls.map(call => call.arguments), [[{ tabId: 1, path: "index.html", enabled: true }], [{ enabled: false }]]);
  await h.request("set_sidebar_mode", { mode: "global" });
  assert.deepEqual(options.mock.calls.at(-1)?.arguments, [{ path: "index.html", enabled: true }]);
  assert.equal(h.local.sidebarMode, "global");
});

test("a cold toolbar gesture reads the saved global mode before creating a native panel", async t => {
  const h = await harness({ local: { sidebarMode: "global" } });
  const open = t.mock.method(h.api.sidePanel, "open");
  const options = t.mock.method(h.api.sidePanel, "setOptions");
  h.api.action.onClicked.emit(h.tabs.get(1));
  await h.request("get_panel_state");
  assert.deepEqual(open.mock.calls.map(call => call.arguments[0]), [{ windowId: 1 }]);
  assert.ok(options.mock.calls.every(call => call.arguments[0].tabId === undefined));
});

test("switching to global retires every native tab panel after worker suspension and opens the window synchronously", async t => {
  const h = await harness();
  await h.request("get_panel_state");
  for (const id of [1, 2, 3]) {
    h.api.action.onClicked.emit({ id, windowId: 1 });
    await h.request("get_panel_state", { tabId: id });
  }
  h.api.tabs.onRemoved.emit(3);
  await tick();
  const resumed = await harness({ session: h.session });
  await resumed.request("get_panel_state");
  const options = t.mock.method(resumed.api.sidePanel, "setOptions");
  const open = t.mock.method(resumed.api.sidePanel, "open");
  const switching = resumed.request("set_sidebar_mode", { mode: "global", activeTabId: 2, windowId: 1, sessionId: "active-draft" });
  assert.deepEqual(open.mock.calls[0]?.arguments, [{ windowId: 1 }], "open in the click handler before awaiting storage");
  assert.deepEqual(options.mock.calls.map(call => call.arguments[0]), [
    { tabId: 1, enabled: false }, { tabId: 2, enabled: false }, { path: "index.html", enabled: true },
  ]);
  await switching;
  assert.equal(resumed.local.activeSessionId, "active-draft");
  assert.deepEqual(resumed.session.pageAccessSessionV1.panelTabs, {});
  resumed.api.commands.onCommand.emit("focus-composer", resumed.tabs.get(1));
  assert.deepEqual(open.mock.calls.at(-1)?.arguments, [{ windowId: 1 }]);
  await resumed.request("set_sidebar_mode", { mode: "per-page", activeTabId: 2, windowId: 1 });
  assert.deepEqual(open.mock.calls.at(-1)?.arguments, [{ tabId: 2 }]);
  assert.equal((await resumed.request("get_panel_state", { tabId: 2 })).explicitOpen, true);
});

test("undoing temporary sharing restores the previous binding only while the borrowing chat still owns it", async () => {
  const h = await harness();
  const tab = { tabId: 1, url: "https://private.example/doc-a" };
  const key = "1:" + tab.url;
  const binding = { pages: [tab], sessionId: "source" };
  const loan = { pages: [tab], sessionId: "borrower", temporary: true };
  const release = { ...tab, sharedSessionId: "borrower" };
  await h.request("bind_page_session", loan);
  await h.request("unbind_page", release);
  assert.deepEqual((await h.request("get_panel_state")).tabBindings, {});
  await h.request("bind_page_session", binding);
  await h.request("unbind_page", { ...tab, sharedSessionId: "source" });
  assert.equal((await h.request("get_panel_state")).tabBindings[key], "source");
  await h.request("bind_page_session", loan);
  await h.request("bind_page_session", { ...loan, temporary: false, meaningful: true });
  const resumed = await harness({ session: h.session });
  await resumed.request("unbind_page", { ...release, url: tab.url + "#fragment" });
  assert.equal((await resumed.request("get_panel_state")).tabBindings[key], "source");
  await resumed.request("bind_page_session", loan);
  await resumed.request("bind_page_session", { ...binding, sessionId: "newer" });
  await resumed.request("unbind_page", release);
  assert.equal((await resumed.request("get_panel_state")).tabBindings[key], "newer");
  await resumed.request("bind_page_session", loan);
  resumed.api.tabs.onRemoved.emit(1);
  await tick();
  assert.deepEqual(resumed.session.pageAccessSessionV1.previousBindings, {});
});

test("multiple temporary shares restore the last remaining chat, in either removal order", async () => {
  const tab = { tabId: 1, url: "https://private.example/doc-a" };
  const key = "1:" + tab.url;
  for (const first of ["B", "C"]) {
    const h = await harness();
    for (const sessionId of ["A", "B", "C"]) {
      await h.request("bind_page_session", { pages: [tab], sessionId, temporary: sessionId !== "A" });
    }
    const resumed = await harness({ session: h.session });
    const second = first === "B" ? "C" : "B";
    await resumed.request("unbind_page", { ...tab, sharedSessionId: first });
    assert.equal((await resumed.request("get_panel_state")).tabBindings[key], second);
    await resumed.request("unbind_page", { ...tab, sharedSessionId: second });
    assert.equal((await resumed.request("get_panel_state")).tabBindings[key], "A");
    assert.deepEqual(resumed.session.pageAccessSessionV1.previousBindings, {});
  }
});

test("explicit page bindings survive worker restarts, exclude callbacks, and expire with their tab", async () => {
  const h = await harness();
  const a = { tabId: 1, url: "https://one.example/article", title: "One" };
  const b = { tabId: 2, url: "https://two.example/article?v=2", title: "Two" };
  const callback = { tabId: 2, url: "http://127.0.0.1/auth/callback?code=private", title: "Callback" };
  await h.request("record_active_page", a);
  await h.request("record_active_page", { ...a, url: a.url + "#part" });
  assert.equal((await h.request("get_panel_state")).previousPage, undefined);
  assert.deepEqual((await h.request("record_active_page", b)).previousPage, a);
  await h.request("record_active_page", callback);
  await h.request("bind_page_session", { pages: [a, b, callback], sessionId: "chat", meaningful: true });
  let state = await h.request("get_panel_state");
  assert.deepEqual(state.tabBindings, { ["1:" + a.url]: "chat", ["2:" + b.url]: "chat" });
  assert.equal(state.lastMeaningfulSessionId, "chat");
  assert.equal(JSON.stringify(h.session).includes(callback.url), false);
  const saved = h.session.pageAccessSessionV1;
  saved.tabBindings["2:" + callback.url] = "legacy";
  saved.currentTrackedPage = saved.previousPage = callback;
  const restored = await harness({ session: h.session });
  restored.api.action.onClicked.emit(restored.tabs.get(1));
  state = await restored.request("get_panel_state", { tabId: 1 });
  assert.equal(state.explicitOpen, true, "a cold-start gesture survives restoration");
  assert.equal(state.previousPage, undefined);
  assert.deepEqual(state.tabBindings, { ["1:" + a.url]: "chat", ["2:" + b.url]: "chat" });
  assert.equal(JSON.stringify(restored.session).includes(callback.url), false);
  await restored.request("unbind_page", { ...a, url: a.url + "#part" });
  await restored.request("set_meaningful_session", { sessionId: "next" });
  await restored.request("record_active_page", a);
  await restored.request("record_active_page", b);
  restored.api.tabs.onRemoved.emit(2);
  await tick();
  state = await restored.request("get_panel_state");
  assert.deepEqual(state.tabBindings, {});
  assert.equal(state.lastMeaningfulSessionId, "next");
  assert.deepEqual(state.previousPage, a);
  assert.equal(restored.session.pageAccessSessionV1.currentTrackedPage, undefined);
  restored.api.tabs.onRemoved.emit(1);
  await tick();
  assert.equal((await restored.request("get_panel_state")).previousPage, undefined);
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
  await Promise.all(h.api.contextMenus.onClicked.emit({
    menuItemId: "page2models-add-selection", selectionText: "if (fd == -1) { return -1; }", frameId: 0,
  }, h.tabs.get(1)));
  const inbox = await h.request("selections");
  assert.equal(inbox.pending, undefined);
  assert.deepEqual(h.permissionRequests, []);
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
  const disclosure = { recipient: "https://model.example", mode: "fast", confirmed: true, rememberSite: false };
  await assert.rejects(h.request("capture_selected", { identity: secondary.identity }), /page_invalid_message/);
  assert.equal(h.injectionCalls,0);
  await assert.rejects(h.request("capture_selected",{identity:secondary.identity, disclosure}),/page_permission_required/);
  await h.api.permissions.request({origins:["https://second.example/*", "https://model.example/*"]});
  await h.request("grant_selected",{identity:secondary.identity,addedBrowserPermission:true});
  await assert.rejects(h.request("capture_selected", {identity: secondary.identity, disclosure: { ...disclosure, confirmed: false }}), /page_permission_revoked/);
  const captured=await h.request("capture_selected",{identity:secondary.identity, disclosure});
  assert.equal(captured.source.documentId,"second-v1");
  assert.equal((await h.request("current")).identity.tabId,1);
  await assert.rejects(h.request("capture",{identity:secondary.identity}),/page_document_changed/);
  h.frames.set(2,{url:"https://second.example/reference",documentId:"second-v2",documentLifecycle:"active"});
  await assert.rejects(h.request("capture_selected",{identity:secondary.identity, disclosure}),/page_document_changed/);
  const restored = await h.request("reopen_page",{identity:secondary.identity,windowId:1});
  assert.equal(restored.identity.documentId,"second-v2");
  assert.equal(restored.permission,"required");
  assert.equal((await h.request("current")).identity.tabId,1);
});

test("the selected-page grant on a background document does not accept a pending right-click quote", async () => {
  const h=await harness({ local: { autoReadOnOpen: false } });
  await Promise.all(h.api.contextMenus.onClicked.emit({menuItemId:"page2models-add-selection",selectionText:"  selected code",frameId:0},h.tabs.get(1)));
  const pending=await h.request("selections");
  assert.ok(pending.pending);
  await h.request("grant_selected",{identity:pending.pending.identity});
  const inbox=await h.request("selections");
  assert.equal(inbox.items.length,0);
  assert.ok(inbox.pending);
});

test("listing tab candidates leaves unselected navigation out of session storage", async () => {
  const h = await harness({ origins: ["https://second.example/*", "https://model.example/*"] });
  const url = "https://second.example/reference";
  h.tabs.set(2, { id: 2, windowId: 1, url, title: "Second", status: "complete" });
  h.frames.set(2, { url, documentId: "second-v1", documentLifecycle: "active" });
  await h.request("sites");
  const store = h.api.storage.session.set;
  let writes = 0;
  h.api.storage.session.set = async input => { writes++; await store(input); };
  const pages = await h.request("list_tabs",{windowId:1}) as PageInfo[];
  await h.navigate("https://private.example/unselected");
  assert.equal(writes, 0);
  assert.deepEqual(Object.keys(h.session.pageAccessSessionV1?.navigation ?? {}), []);
  const identity = pages.find(page => page.identity.tabId === 2)!.identity;
  assert.equal(identity.navigationEpoch, 0);
  assert.deepEqual((await h.request("page", { identity })).identity, identity);
  await h.request("grant_selected", { identity });
  const disclosure = { recipient: "https://model.example", mode: "fast", confirmed: true, rememberSite: false };
  assert.deepEqual((await h.request("capture_selected", { identity, disclosure })).source.documentId, "second-v1");
  assert.deepEqual(Object.keys(h.session.pageAccessSessionV1.navigation), ["2"]);
});

test("context-menu worker accepts filtered selection when selectionText matches the browser hint and still rejects mismatches", async () => {
  const h = await harness({ origins: ["https://private.example/*"], selectionText: "const a = 1;", selectionHint: "Copy const a = 1;" });
  const page = await h.request("current");
  await h.request("remember", { identity: page.identity });
  await Promise.all(h.api.contextMenus.onClicked.emit({
    menuItemId: "page2models-add-selection", selectionText: "Copy const a = 1;", frameId: 0, pageUrl: page.identity.url,
  }, h.tabs.get(1)));
  const okInbox = await h.request("selections");
  assert.equal(okInbox.error, undefined);
  assert.equal(okInbox.items.length, 1);
  assert.equal(okInbox.items[0].material.text, "const a = 1;");

  await Promise.all(h.api.contextMenus.onClicked.emit({
    menuItemId: "page2models-add-selection", selectionText: "different selection", frameId: 0, pageUrl: page.identity.url,
  }, h.tabs.get(1)));
  const badInbox = await h.request("selections");
  assert.equal(badInbox.error, "page_selection_changed");
});
