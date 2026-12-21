import test from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { sidebarFixture, until } from "./fixtures/mounted-sidebar";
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

test("cross-page approval is bound to an invocation, the active tab, recipient and disclosed search mode", async () => {
  const other = "https://second.example";
  const origins = [recipient + "/*", "https://other-api.example/*", other + "/*"];
  let h = await harness({ origins });
  h.api.action.onClicked.emit(h.tabs.get(1));
  await tick();
  const { identity } = await h.request("current");
  const disclosure = { recipient, mode: "fast", confirmed: true, rememberSite: false, openedPage: true };
  await h.request("capture_selected", { identity, disclosure });
  h = await harness({ session: h.session, local: h.local, origins });
  await h.navigate(other + "/doc-b", "doc-b", "onCommitted");
  const second = await h.request("current");
  const retry = { ...disclosure, confirmed: false };
  const capture = (changes = {}) => h.request("capture_selected", { identity: second.identity, disclosure: { ...retry, ...changes } });
  assert.equal(second.browserPermission, true);
  assert.equal(second.permission, "required", "a host grant alone is insufficient");
  await h.request("grant", { identity: second.identity });
  await assert.rejects(capture(), /page_permission_revoked/);
  h.api.commands.onCommand.emit("focus-composer", h.tabs.get(1));
  await tick();
  await assert.rejects(capture({ openedPage: false }), /page_permission_revoked/, "a batch still needs document or site approval");
  await assert.rejects(capture({ recipient: "https://other-api.example" }), /page_permission_revoked/);
  await assert.rejects(capture({ mode: "think" }), /page_permission_revoked/);
  assert.equal(h.injectionCalls, 0);
  assert.equal((await capture()).source.url, second.identity.url);
  h.tabs.set(2, { ...h.tabs.get(1), id: 2, active: false });
  h.setBeforeInjectionReturn(async () => h.setActive(2));
  await assert.rejects(capture(), /page_document_changed/);
  h.setBeforeInjectionReturn(async () => {});
  h.setActive(1);
  await h.api.permissions.remove({ origins: [recipient + "/*"] });
  h.origins.add(recipient + "/*");
  await assert.rejects(capture(), /page_permission_revoked/);
  await capture({ confirmed: true });
  await h.request("set_auto_read_on_open", { enabled: false });
  h = await harness({ local: h.local, session: h.session, origins });
  assert.equal((await h.request("get_panel_state")).autoReadOnOpen, false);
  h.api.action.onClicked.emit(h.tabs.get(1));
  await tick();
  const reopened = await h.request("current");
  assert.equal(reopened.permission, "required");
  await h.request("set_auto_read_on_open", { enabled: true });
  await assert.rejects(h.request("capture_selected", { identity: reopened.identity, disclosure: retry }), /page_permission_revoked/);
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

test("the mounted sidebar confirms first send, directly submits follow-ups on reopen, and escalates Think", async t => {
  const h = await harness();
  const fixture = await sidebarFixture(t, h);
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
  await until(() => !!panel.button("Allow and send"), "first-send dialog");
  assert.equal(panel.focused, panel.button("Allow and send"));
  assert.equal(requests, 0);
  assert.equal(h.injectionCalls, 0);
  assert.equal(h.permissionRequests.length, 0);
  panel.button("Allow and send").click();
  assert.deepEqual(h.permissionRequests, [[origin + "/*", recipient + "/*"]], "both missing origins requested in the confirming click");
  await until(() => !!panel.document.querySelector(".turn-status.completed") && !panel.prompt().disabled, "first answer completed");
  assert.match(panel.document.querySelector(".context-page")!.textContent!, /Allowed · Read on send/);
  panel.close();
  await until(() => !h.api.runtime.onMessage.listeners[1], "panel detached");
  panel = await openPanel();
  await panel.fill("Second question");
  panel.submitted();
  await until(() => panel.document.querySelectorAll(".turn-status.completed").length === 2 && !panel.prompt().disabled, "follow-up completed after reopen");
  assert.equal(fixture.dialogs, 1);
  assert.equal(requests, 2);

  await panel.menuAction("Settings");
  await until(() => !!panel.document.querySelector(".chat-view[hidden]"), "settings opened");
  h.api.commands.onCommand.emit("focus-composer", h.tabs.get(1));
  assert.equal(fixture.opened, 1, "sidePanel.open must run during the command");
  await until(() => panel.focused === panel.prompt(), "shortcut returns to the chat composer");
  panel.button("Think").click();
  panel.button("Think").focus();
  h.api.commands.onCommand.emit("add-selection", h.tabs.get(1));
  await until(() => !!panel.document.querySelector(".context-selection"), "selection delivered");
  assert.equal(panel.focused, panel.prompt());
  await panel.fill("Think question");
  panel.submitted();
  await until(() => !!panel.button("Allow and send"), "first Think needs search disclosure");
  assert.match(panel.document.querySelector("dialog")!.textContent!, /search the web/);
  failNext = true;
  panel.button("Allow and send").click();
  await until(() => !!panel.button("Restore question") && !panel.prompt().disabled, "failed Think turn can be restored");
  assert.ok(panel.document.querySelector(".turn-error"), "the failed turn explains what happened");
  assert.equal(panel.document.querySelector(".chat-view .connection-notice"), null, "do not repeat the turn error in the header");
  panel.button("Restore question").click();
  await until(() => !panel.document.querySelector(".turn-status.failed") && panel.prompt().value === "Think question" && !panel.prompt().disabled, "retry turn moved to draft");
  assert.equal(panel.button("Think").getAttribute("aria-pressed"), "true");
  assert.ok(panel.document.querySelector(".context-selection"));
  assert.equal((await repo.getDraftState("ui-session")).reasoningEffort, "high");
  panel.submitted();
  await until(() => panel.document.querySelectorAll(".turn-status.completed").length === 3 && !panel.prompt().disabled, "retry completed");
  assert.equal(fixture.dialogs, 2);
  assert.equal(panel.document.querySelectorAll(".user-message").length, 3);

  await h.api.permissions.remove({ origins: [recipient + "/*"] });
  await panel.fill("Permission removed");
  panel.submitted();
  await until(() => !!panel.button("Allow and send"), "API host removal requires a fresh confirming click");
  await h.navigate(origin + "/new");
  await until(() => !!panel.button("Allow and send")?.disabled && panel.focused === panel.button("Cancel"), "navigation disables approval and focuses Cancel");
  assert.equal(requests, 4);
});

for (const connectionRevisionId of ["siwc", "siwc:old-account"]) test(`the sidebar opens legacy ${connectionRevisionId} history as read-only`, async t => {
  const h = await harness();
  const fixture = await sidebarFixture(t, h);
  const repo = await TurnRepository.open();
  t.after(() => repo.close());
  const sessionId = crypto.randomUUID();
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
  assert.match(panel.document.querySelector(".connection-notice")!.textContent!, /This older connection is read-only. Add a Responses API connection and start a new chat./);
  for (const button of [panel.button("Think"), panel.button("Restore question"), panel.document.querySelector<HTMLButtonElement>("button.send-button")!]) {
    assert.ok(button.disabled);
  }
  panel.submitted();
  await panel.menuAction("New chat");
  await until(() => !panel.prompt().disabled && !panel.document.querySelector(".turn"), "new conversation accepts a draft");
  assert.match(panel.document.querySelector(".connection-notice")!.textContent!, /Add a Responses API connection in Settings./);
  assert.equal(panel.prompt().value, "");
  assert.deepEqual((await repo.listTurns(sessionId)).map(turn => turn.prompt), ["Historical question"]);
  assert.equal(await repo.getDraft(sessionId), "Historical draft");
  assert.equal(requests, 0);
  assert.equal(h.permissionRequests.length, 0);

  await panel.menuAction("Settings");
  await until(() => !!panel.document.querySelector(".chat-view[hidden]"), "settings opened");
  assert.equal(panel.document.querySelector(".settings-overview"), null);
  assert.match(panel.document.querySelector(".settings-categories")!.textContent!, /API keys, endpoints and default model/);
  panel.document.querySelector<HTMLButtonElement>(".settings-category")!.click();
  await until(() => !panel.document.querySelector(".connections-manager")!.closest("[hidden]"), "API connections available");
  assert.equal(panel.document.querySelector(".connection-tag.default"), null, "legacy defaults must not select another API");
  const rememberDevice = panel.document.querySelector<HTMLInputElement>('.credential-settings input[type="checkbox"]');
  assert.ok(rememberDevice && !rememberDevice.disabled);
  assert.doesNotMatch(panel.document.querySelector(".settings-view")!.textContent!, /Sign in with ChatGPT|Account authorization|Sign out and revoke session|Tokens and renewal/);
});

test("selected pages reuse consent independently and budget fallback records only the pages, quote and file actually sent", async t => {
  const h = await harness();
  const otherOrigin = "https://other.example";
  h.tabs.set(2, { id: 2, active: false, windowId: 1, url: otherOrigin + "/b", title: "B", status: "complete" });
  h.frames.set(2, { url: otherOrigin + "/b", documentId: "doc-b", documentLifecycle: "active" });
  const port = h.api.runtime.connect();
  t.mock.method(h.api.runtime, "connect", () => port);
  const fixture = await sidebarFixture(t, h);
  const connection = createConnectionRevision({ label: "Multi-page API", protocol: "responses", modelId: "model", baseUrl: recipient, toolsEnabled: true });
  await new ConnectionStore().save(connection);
  await credentialVault.open();
  await credentials.save(connection.id, "synthetic-key");
  h.local.defaultConnectionId = connection.id;
  const sessionId = "multi-page-with-file";
  h.local.activeSessionId = sessionId;
  const repo = await TurnRepository.open();
  t.after(() => repo.close());
  let overBudget = false;
  const inject = h.api.scripting.executeScript;
  t.mock.method(h.api.scripting, "executeScript", async (options: Parameters<typeof inject>[0]) => {
    const result = await inject(options);
    if (options.args[0].mode !== "page") return result;
    const identity = h.frames.get(options.target.tabId)!;
    return [{ frameId: 0, documentId: identity.documentId, result: overBudget && options.target.tabId === 2
      ? { ok: false, error: "page_budget_exceeded" } : {
        ok: true, title: h.tabs.get(options.target.tabId).title, url: identity.url, text: "Visible body " + identity.documentId,
        scope: { kind: "main", complete: false, description: "visible paragraphs", omitted: { collapsed: 2 } },
      } }];
  });
  const requests: { input: { role: string; content: string }[] }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return new Response('data: {"type":"response.output_text.delta","delta":"Answer"}\n\ndata: {"type":"response.completed"}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  });
  const panel = await fixture.openPanel();
  async function confirm() {
    await until(() => !!panel.button("Allow and send"), "disclosure shown");
    return panel.document.querySelector("dialog")!;
  }
  const completed = (count: number) => until(() => panel.document.querySelectorAll(".turn-status.completed").length === count && !panel.prompt().disabled, "answer completed");
  await panel.fill("A only"); panel.submitted(); await confirm(); panel.button("Allow and send").click();
  await completed(1);

  panel.document.querySelector<HTMLButtonElement>('[aria-label="Add context"]')!.click();
  await until(() => !!panel.document.querySelector('[role="menuitemcheckbox"][title="https://other.example/b"]'), "background tab listed");
  panel.document.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"][title="https://other.example/b"]')!.click();
  panel.document.querySelector<HTMLButtonElement>('[aria-label="Add context"]')!.click();
  const sharingSummary = () => panel.document.querySelector<HTMLButtonElement>("button.sharing-summary");
  await until(() => !!sharingSummary() && !panel.prompt().disabled, "second page saved");
  assert.equal(sharingSummary()!.getAttribute("aria-expanded"), "false");
  assert.match(sharingSummary()!.textContent!, /2/);
  sharingSummary()!.click();
  await until(() => sharingSummary()?.getAttribute("aria-expanded") === "true", "shared page list expanded");
  const sharedRows = [...panel.document.querySelectorAll(".context-page")];
  assert.equal(sharedRows.length, 2);
  assert.match(sharedRows[0].textContent!, /A/);
  assert.match(sharedRows[1].textContent!, /B/);
  sharingSummary()!.click();
  await until(() => sharingSummary()?.getAttribute("aria-expanded") === "false", "shared page list collapsed");
  await panel.fill("Compare pages"); panel.submitted();
  const disclosure = await confirm();
  assert.match(disclosure.textContent!, /Already approved/);
  assert.ok(disclosure.textContent!.includes(otherOrigin + "/b"));
  assert.equal(requests.length, 1);
  panel.button("Allow and send").click();
  await completed(2);
  assert.deepEqual(h.permissionRequests.at(-1), [otherOrigin + "/*"]);
  await panel.fill("Compare again"); panel.submitted(); await completed(3);
  assert.equal(fixture.dialogs, 2);
  assert.deepEqual((await repo.listTurns(sessionId)).at(-1)!.pageIdentities?.map(item => item.tabId), [1, 2]);

  h.api.commands.onCommand.emit("add-selection", h.tabs.get(1));
  await until(() => !!panel.document.querySelector(".context-selection"), "quote delivered");
  const picker = panel.document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(picker, "files", { configurable: true, value: [new File(["private fixture notes"], "notes.txt")] });
  picker.dispatchEvent(new window.Event("change", { bubbles: true }));
  await until(() => !!panel.document.querySelector(".context-text"), "file attached");
  panel.document.querySelector<HTMLButtonElement>(".chat-menu-trigger")!.click();
  await until(() => !!panel.document.querySelector(".chat-menu"), "conversation menu opened");
  const handoff = [...panel.document.querySelectorAll<HTMLButtonElement>(".chat-menu button")].find(button => button.textContent === "Hand off to agent")!;
  handoff.click();
  await until(() => !!panel.document.querySelector(".handoff-panel pre")?.textContent?.includes("private fixture notes"), "draft file body in handoff preview");
  panel.document.querySelector<HTMLButtonElement>(".handoff-panel .back-button")!.click();
  await until(() => !panel.document.querySelector(".handoff-panel"), "conversation reopened");
  overBudget = true;
  await panel.fill("Use the quote and file"); panel.submitted();
  const withFile = await confirm();
  assert.equal(withFile.querySelectorAll(".disclosure-page").length, 4);
  assert.match(withFile.textContent!, /notes\.txt/);
  assert.equal(requests.length, 3);
  panel.button("Allow and send").click();
  await completed(4);
  const turn = (await repo.listTurns(sessionId)).at(-1)!;
  assert.deepEqual(turn.pageIdentities?.map(item => item.tabId), [1]);
  const message = requests.at(-1)!.input.at(-1)!;
  const actual = JSON.parse(message.content.split("\n").at(-1)!);
  assert.deepEqual(actual.sharedPages.map((item: { url: string }) => item.url), [url]);
  assert.deepEqual(actual.sources.map((item: { kind: string }) => item.kind), ["selection", "page"]);
  assert.deepEqual(actual.sources[1].scope.omitted, { collapsed: 2 });
  assert.equal(actual.attachments[0].content, "private fixture notes");
  assert.deepEqual((await repo.getAgentState(turn.id))!.requests[0].sources.filter(item => item.turnId === turn.id)
    .map(item => item.label).sort(), ["A1", "S1", "S2"]);
  overBudget = false;
  const liveQuote = await createMaterialSnapshot({ kind: "selection", text: "discard this selection", capturedAt: 1,
    source: { ...page.identity, title: "A" }, scope: { kind: "selection", complete: true, description: "Selected text" } });
  port.onMessage.emit({ type: "selection", material: liveQuote });
  await until(() => !!panel.document.querySelector(".context-selection"), "live selection visible");
  panel.document.querySelector<HTMLButtonElement>('.context-selection button[title="Remove"]')!.click();
  port.onMessage.emit({ type: "selection", material: liveQuote });
  await tick();
  assert.equal(panel.document.querySelector(".context-selection"), null);
  port.onMessage.emit({ type: "selection", material: null });
  port.onMessage.emit({ type: "selection", material: liveQuote });
  await until(() => !!panel.document.querySelector(".context-selection"), "reselected passage visible");
  port.onMessage.emit({ type: "selection", material: null });
  await until(() => !panel.document.querySelector(".context-selection"), "collapsed selection removed");
  const before = fixture.dialogs;
  await panel.fill("Follow up with the saved file"); panel.submitted(); await completed(5);
  assert.equal(fixture.dialogs, before);
  assert.equal(requests.length, 5);
  assert.ok(!JSON.stringify(requests.at(-1)).includes(liveQuote.text));
  panel.button("Think").click();
  await panel.fill("Try Think"); panel.submitted();
  const replay = await confirm();
  assert.match(replay.querySelector("details")!.textContent!, /Previous attachments included \(1\)notes\.txt/);
  panel.button("Cancel").click();
  panel.button("Fast").click();
  const secondPicker = panel.document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(secondPicker, "files", { configurable: true, value: [new File(["new"], "another.txt")] });
  secondPicker.dispatchEvent(new window.Event("change", { bubbles: true }));
  await until(() => !!panel.document.querySelector(".context-text"), "new file saved");
  panel.submitted();
  const secondFile = await confirm();
  assert.match(secondFile.textContent!, /another\.txt/);
  assert.match(secondFile.querySelector("details")!.textContent!, /notes\.txt/);
  panel.button("Cancel").click();
  panel.document.querySelector<HTMLButtonElement>('.context-text button[title="Remove"]')!.click();
  await until(() => !panel.document.querySelector(".context-text"), "new file removed");
  await h.api.permissions.remove({ origins: [otherOrigin + "/*"] });
  panel.submitted();
  const revoked = await confirm();
  assert.match(revoked.textContent!, /other\.example/);
  assert.match(revoked.querySelector("details")!.textContent!, /notes\.txt/);
  panel.button("Cancel").click();
  assert.equal(requests.length, 5);
});

test("the composer groups quoted documents with shared pages and keeps quotes when full-page sharing is removed", async t => {
  const h = await harness();
  const port = h.api.runtime.connect();
  t.mock.method(h.api.runtime, "connect", () => port);
  const fixture = await sidebarFixture(t, h);
  const sessionId = "composer-source-preview";
  h.local.activeSessionId = sessionId;
  const repo = await TurnRepository.open();
  t.after(() => repo.close());
  const current: PageInfo = await h.request("current");
  const quoted = await createMaterialSnapshot({
    kind: "selection", text: "An excerpt from another open copy.", capturedAt: 1,
    source: { ...current.identity, documentId: "another-copy", tabId: 2, title: "Another copy" },
    scope: { kind: "selection", complete: true, description: "Selected text" },
  });
  await repo.saveDraftState(sessionId, { text: "", sharedPages: [current], materials: [quoted] });
  const panel = await fixture.openPanel();
  const form = panel.document.querySelector("form.composer")!;
  const summary = () => form.querySelector<HTMLButtonElement>("button.sharing-summary");
  const quotes = () => [...form.querySelectorAll(".context-selection")];
  const preview = () => form.querySelector<HTMLDialogElement>("dialog.context-preview[open]");
  await until(() => !!summary(), "different documents sharing a URL are listed separately");
  assert.match(summary()!.textContent!, /2/);
  assert.equal(summary()!.getAttribute("aria-expanded"), "false");
  assert.equal(form.querySelector(".sharing-sources"), null);
  assert.ok(quotes()[0].querySelector("blockquote")!.textContent!.includes(quoted.text));
  summary()!.click();
  await until(() => summary()?.getAttribute("aria-expanded") === "true", "all source titles available");
  const sourceRows = [...form.querySelectorAll(".sharing-source")];
  assert.equal(sourceRows.length, 2);
  assert.ok(sourceRows[1].textContent!.includes(quoted.source.title));
  assert.ok(sourceRows[1].textContent!.includes("Selection only"));

  const liveQuote = await createMaterialSnapshot({
    kind: "selection", text: "  function example() {\n    return true;\n  }", capturedAt: 2,
    source: { ...current.identity, title: current.title },
    scope: { kind: "selection", complete: true, description: "Selected code" },
  });
  port.onMessage.emit({ type: "selection", material: liveQuote });
  await until(() => quotes().length === 2, "live selection shown alongside a fixed selection");
  assert.match(summary()!.textContent!, /2/);
  const live = quotes().find(row => row.querySelector("blockquote")?.textContent?.includes("function example()"))!;
  live.querySelector<HTMLButtonElement>('button[title="Pin selection"]')!.click();
  await until(() => !form.querySelector('button[title="Pin selection"]') && quotes().length === 2, "live selection pinned");
  const other = quotes().find(row => row.querySelector("blockquote")?.textContent?.includes(quoted.text))!;
  other.querySelector<HTMLButtonElement>('button[title="Remove"]')!.click();
  await until(() => !summary() && quotes().length === 1, "one shared page and its own quote have just one source");
  const pageRow = form.querySelector(".context-page")!;
  pageRow.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click();
  await until(() => !!preview(), "single page title opens its source preview");
  assert.equal(preview()!.querySelector("a")?.getAttribute("href"), current.identity.url);
  preview()!.querySelector<HTMLButtonElement>('button[aria-label="Close preview"]')!.click();
  await until(() => !preview(), "source preview closed");
  pageRow.querySelector<HTMLButtonElement>('button[title="Remove"]')!.click();
  await until(() => form.textContent!.includes("Quoting"), "source switches to quote-only after ending full-page sharing");
  assert.ok(form.querySelector(".sharing-source")!.textContent!.includes(`Quoting “${current.title}”`));
  assert.equal(quotes().length, 1);
  quotes()[0].querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click();
  await until(() => !!preview(), "quote opens its exact text");
  assert.equal(preview()!.querySelector("pre")?.textContent, liveQuote.text);
  preview()!.querySelector<HTMLButtonElement>('button[aria-label="Close preview"]')!.click();
  await until(() => !preview(), "quote preview closed");
  quotes()[0].querySelector<HTMLButtonElement>('button[title="Remove"]')!.click();
  await until(() => !quotes().length && !form.querySelector(".sharing-source"), "last quote clears its source");
});

test("the sidebar rejects the 101st page before changing the checkbox or draft", async t => {
  const h = await harness();
  const fixture = await sidebarFixture(t, h);
  const sessionId = "full-page-picker";
  h.local.activeSessionId = sessionId;
  const repo = await TurnRepository.open();
  t.after(() => repo.close());
  const pages = Array.from({ length: 100 }, (_, index) => {
    const url = origin + "/saved-" + index;
    return { title: "Saved " + index, identity: { ...page.identity, tabId: index + 2, url, documentKey: url, documentId: "saved-" + index } };
  });
  await repo.saveDraftState(sessionId, { text: "", materials: [], sharedPages: pages });
  const panel = await fixture.openPanel();
  panel.document.querySelector<HTMLButtonElement>('[aria-label="Add context"]')!.click();
  const row = () => panel.document.querySelector<HTMLButtonElement>(`[role="menuitemcheckbox"][title="${url}"]`);
  await until(() => !!row(), "current tab listed");
  row()!.click();
  await until(() => panel.document.body.textContent!.includes("Select up to 100 tabs at a time"), "limit explained");
  assert.equal(row()!.getAttribute("aria-checked"), "false");
  assert.deepEqual(await repo.getSharedPages(sessionId), pages);
});
