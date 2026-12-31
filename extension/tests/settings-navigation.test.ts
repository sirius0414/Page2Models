/** DOM-level regressions for connection recovery, form preservation, and credential settings. */
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import "fake-indexeddb/auto";
import { parseHTML } from "linkedom";
import { createConnectionRevision, credentials, type ConnectionRevision } from "../src/providers/connections";
import { settingsForError } from "../src/ui/settings-navigation";
import { credentialVault } from "../src/auth/credential-vault";
import { SendConfirmation } from "../src/ui/send-disclosure";
import { CredentialSettings } from "../src/ui/credential-settings";
import { MemoryCredentialStorage } from "./fixtures/credential-storage";

// A small DOM harness exercises the real components and their public callbacks.
// Requests and Chrome permissions/storage are isolated; no service is contacted.
const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// Advertise input-event support before importing ReactDOM so it selects the normal event path.
document.oninput = null;
const { createRoot } = await import("react-dom/client");
const { ConnectionsSettings, connectionStore } = await import("../src/ui/connections");

let saved: Record<string, unknown>;
let allowPermission: boolean;
let permissionRequests: chrome.permissions.Permissions[];
let storageWrites: number;
let root: ReturnType<typeof createRoot>;
const container = document.getElementById("root")!;
const sessionStorage = new MemoryCredentialStorage();
Object.defineProperty(globalThis, "chrome", { configurable: true, value: {
  permissions: {
    async request(request: chrome.permissions.Permissions) { permissionRequests.push(request); return allowPermission; },
    async contains() { return allowPermission; },
  },
  storage: { local: {
    async get() { return structuredClone(saved); },
    async set(value: Record<string, unknown>) { saved = { ...saved, ...structuredClone(value) }; storageWrites++; },
    async remove(key: string) { delete saved[key]; },
    async setAccessLevel() {},
  }, session: sessionStorage },
} });
globalThis.fetch = async () => { throw new Error("Network is forbidden in settings UI tests"); };

// Isolate persistent configuration, permission observations, and memory-only keys for every scenario.
beforeEach(async () => {
  await credentialVault.flush().catch(() => {}); credentialVault.dispose(); sessionStorage.values = {}; sessionStorage.failWrites = false;
  saved = {}; allowPermission = true; permissionRequests = []; storageWrites = 0;
  await credentialVault.open(); storageWrites = 0;
  credentials.clear();
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); credentials.clear(); await credentialVault.flush().catch(() => {}); credentialVault.dispose(); });

/** Hidden parent panels must exclude controls from user-facing queries. */
function visible(element: Element): boolean { return !element.closest("[hidden]"); }
/** Match one visible button by its accessible text, excluding decorative glyphs. */
function control(name: string | RegExp): HTMLButtonElement {
  const matches = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(element => {
    const copy = element.cloneNode(true) as Element;
    for (const decoration of copy.querySelectorAll('[aria-hidden="true"]')) decoration.remove();
    const label = (element.getAttribute("aria-label") ?? copy.textContent ?? "").replace(/\s+/g, " ").trim();
    return visible(element) && (typeof name === "string" ? label === name : name.test(label));
  });
  assert.equal(matches.length, 1, `Expected one visible button ${String(name)}, found ${matches.length}`);
  return matches[0]!;
}
/** Dispatch a user-like click and flush React work, emulating submission missing from Linkedom. */
async function click(name: string | RegExp) {
  const element = control(name);
  assert.equal(element.disabled, false, `${String(name)} should be enabled`);
  await act(async () => {
    const defaultAllowed = element.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
    // Linkedom dispatches clicks but does not implement native form submission.
    if (defaultAllowed && element.type === "submit") element.closest("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await new Promise<void>(resolve => setImmediate(resolve));
  });
}
/** Update through the native input setter so React observes a genuine value change. */
async function fill(selector: string, value: string) {
  const element = container.querySelector<HTMLInputElement>(selector);
  assert.ok(element && visible(element), `Missing visible input ${selector}`);
  assert.equal(element.disabled, false, `${selector} should be enabled`);
  // Linkedom omits HTML's default input type. Restore the browser semantics so
  // React's text-input change handling can run through native DOM events.
  if (!element.getAttribute("type")) element.type = "text";
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
/** Resolve a checkbox from its visible label and dispatch the event used by React change tracking. */
async function setChecked(label: string, checked: boolean) {
  const wrapper = [...container.querySelectorAll("label")].find(item => item.textContent?.trim() === label);
  const element = wrapper?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  assert.ok(element, `Missing checkbox ${label}`);
  await act(async () => {
    element.checked = checked;
    element.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
}
/** Create a synthetic immutable connection without real credentials or reachable service URLs. */
function connection(label = "Work API"): ConnectionRevision {
  return createConnectionRevision({ label, protocol: "responses", baseUrl: "https://models.example.test/v1", modelId: "original-model", toolsEnabled: true });
}
/** Supply inert parent callbacks; individual cases replace only the behavior they need to observe. */
function props(connections: ConnectionRevision[] = []): React.ComponentProps<typeof ConnectionsSettings> {
  return {
    connections, selected: "", busy: false,
    onSelect() {}, async onSaved() {}, onNotice() {},
  };
}

test("repair links target the setting responsible for the failure without routing unrelated errors", () => {
  assert.equal(settingsForError("api_key_required"), "connections");
  assert.equal(settingsForError("model_unavailable"), "connections");
  assert.equal(settingsForError("think_tools_unavailable"), "connections");
  assert.equal(settingsForError("hosted_web_search_unavailable"), "connections");
  assert.equal(settingsForError("page_permission_denied"), null, "Send can request current-page access again from the composer");
  assert.equal(settingsForError("request_timeout"), null);
  assert.equal(settingsForError("unknown_error_code"), null);
});

test("first-use setup opens the provider form without requesting access or saving anything", async () => {
  await act(async () => root.render(React.createElement(ConnectionsSettings, {
    ...props(), focusConnection: { id: "", request: 1, create: true },
  })));
  assert.ok(container.querySelector("#api-provider"));
  assert.ok(container.querySelector("#api-key"));
  assert.match(container.textContent ?? "", /full page URLs/);
  assert.equal(permissionRequests.length, 0);
  assert.equal(storageWrites, 0);
});

test("the connection overview lists only configured APIs and opens the key form directly", async () => {
  const original = connection();
  await act(async () => root.render(React.createElement(ConnectionsSettings, props([original]))));
  assert.ok(control("View connection details for Work API"));
  assert.equal(container.querySelector("#api-key"), null);
  assert.doesNotMatch(container.textContent ?? "", /ChatGPT|Subscription|Account authorization/);
  await click("Add connection");
  assert.ok(container.querySelector("#api-key"));
});

test("returning from an API form preserves its draft and does not persist credentials", async () => {
  await act(async () => root.render(React.createElement(ConnectionsSettings, props())));
  await click("Add connection");
  await fill("#api-label", "Finish later");
  await fill("#api-base", "https://models.example.test/v1");
  await fill("#api-model", "draft-model");
  await fill("#api-key", "synthetic-draft-key");
  await click(/All connections/);
  await click("Add connection");
  assert.equal(container.querySelector<HTMLInputElement>("#api-label")?.value, "Finish later");
  assert.equal(container.querySelector<HTMLInputElement>("#api-base")?.value, "https://models.example.test/v1");
  assert.equal(container.querySelector<HTMLInputElement>("#api-model")?.value, "draft-model");
  assert.equal(container.querySelector<HTMLSelectElement>("#api-protocol")?.value, "responses");
  assert.equal(storageWrites, 0);
  assert.equal(permissionRequests.length, 0);
  assert.equal(JSON.stringify(saved).includes("synthetic-draft-key"), false);
});

async function prepareModelLookup() {
  await act(async () => root.render(React.createElement(ConnectionsSettings, props())));
  await click("Add connection");
  await fill("#api-base", "https://models.example.test:8443/proxy/v1/");
  await fill("#api-key", "synthetic-lookup-key");
}

async function saveModelSelection() {
  await act(async () => {
    await click("Save connection");
    await connectionStore.list();
    await credentialVault.flush();
  });
  const [revision] = await connectionStore.list();
  return revision;
}

async function chooseModel(id: string) {
  await chooseOption("select#api-model", id);
}

async function chooseOption(selector: string, id: string) {
  const picker = container.querySelector<HTMLSelectElement>(selector);
  assert.ok(picker);
  const choice = [...picker.options].find(option => option.value === id);
  assert.ok(choice);
  await act(async () => {
    choice.selected = true;
    picker.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}

const replies = {
  openai: { status: "completed", output: [{ role: "assistant", type: "message", content: [{ type: "output_text", text: "OK" }] }] },
  anthropic: { type: "message", role: "assistant", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" },
  gemini: { candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }] },
  deepseek: { choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] },
};

function responsesStream(response: unknown = replies.openai) {
  return new Response("data: " + JSON.stringify({ type: "response.completed", response }) + "\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

for (const [id, name, protocol, base, route, header] of [
  ["openai", "OpenAI", "responses", "https://api.openai.com/v1", "/responses", "authorization"],
  ["anthropic", "Anthropic", "anthropic", "https://api.anthropic.com/v1", "/messages", "x-api-key"],
  ["gemini", "Google Gemini", "gemini", "https://generativelanguage.googleapis.com/v1beta", "/models/sample:streamGenerateContent?alt=sse", "x-goog-api-key"],
  ["deepseek", "DeepSeek", "chat-completions", "https://api.deepseek.com", "/chat/completions", "authorization"],
] as const) test(name + " preset tests one bounded text request on demand and saves the selected default", async t => {
  const request = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, _init?: RequestInit) => id === "openai" ? responsesStream() : Response.json(replies[id]));
  let selected;
  await act(async () => root.render(React.createElement(ConnectionsSettings, { ...props(), onSelect(value) { selected = value; } })));
  await click("Add connection");
  await chooseOption("#api-provider", id);
  assert.equal(container.querySelector<HTMLInputElement>("#api-label")?.value, name);
  assert.ok(container.querySelector(".endpoint-preview")?.textContent?.includes(base));
  assert.equal(control("Test connection").disabled, true);
  await fill("#api-key", "synthetic-key");
  await fill("#api-model", "sample");
  assert.match(container.querySelector("#api-test-hint")!.textContent!, /Reply with OK.*Fees may apply/);
  assert.equal(permissionRequests.length, 0);
  assert.equal(request.mock.callCount(), 0);
  await click("Test connection");
  assert.deepEqual(permissionRequests[0]?.origins, [new URL(base).origin + "/*"]);
  assert.ok(container.querySelector('[data-result="passed"]'));
  assert.equal(storageWrites, 0);
  assert.deepEqual(credentialVault.entries(), []);
  const [url, init] = request.mock.calls[0]!.arguments;
  assert.equal(url, base + route);
  assert.equal(init?.method, "POST");
  assert.equal(init?.redirect, "error");
  assert.equal(init?.credentials, "omit");
  assert.equal(new Headers(init?.headers).get(header), (header === "authorization" ? "Bearer " : "") + "synthetic-key");
  const message = { role: "user", content: "Reply with OK." };
  const expected = {
    openai: { model: "sample", input: [message], store: false, stream: true, max_output_tokens: 128 },
    anthropic: { model: "sample", messages: [message], max_tokens: 128, stream: true },
    gemini: { contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }], generationConfig: { maxOutputTokens: 128 } },
    deepseek: { model: "sample", messages: [message], max_tokens: 128, stream: true },
  };
  assert.deepEqual(JSON.parse(String(init?.body)), expected[id]);
  const saved = await saveModelSelection();
  assert.equal(request.mock.callCount(), 1, "saving must not generate another request");
  assert.equal(saved.id, selected);
  assert.equal(saved.label, name);
  assert.equal(saved.protocol, protocol);
  assert.equal(saved.toolsEnabled, false);
  assert.equal(saved.baseUrl, base);
  assert.equal(saved.modelId, "sample");
});

test("switching providers and changing a custom API root clears typed keys and test results", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => responsesStream());
  await prepareModelLookup();
  await fill("#api-model", "sample");
  await click("Test connection");
  assert.ok(container.querySelector('[data-result="passed"]'));
  await fill("#api-base", "https://models.example.test:8443/other");
  assert.equal(container.querySelector<HTMLInputElement>("#api-key")!.value, "");
  assert.equal(control("Test connection").disabled, true);
  assert.equal(container.querySelector("[data-result]"), null);
  await chooseOption("#api-provider", "openai");
  await fill("#api-key", "key-1");
  await fill("#api-model", "model-1");
  await chooseOption("#api-provider", "anthropic");
  assert.equal(container.querySelector<HTMLInputElement>("#api-label")!.value, "Anthropic");
  assert.equal(container.querySelector<HTMLInputElement>("#api-model")!.value, "");
  assert.equal(container.querySelector<HTMLInputElement>("#api-key")!.value, "");
  assert.equal(control("Load models").disabled, true);
  await chooseOption("#api-provider", "custom");
  assert.equal(container.querySelector<HTMLInputElement>("#api-base")!.value, "");
  assert.equal(request.mock.callCount(), 1);
});

test("a saved connection uses its private key only at the original destination and clears its test result when edited", async t => {
  const original = connection();
  credentials.set(original.id, "saved-key");
  const request = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, _init?: RequestInit) => responsesStream());
  await act(async () => root.render(React.createElement(ConnectionsSettings, props([original]))));
  await click("View connection details for Work API");
  await click("Test connection");
  assert.equal(request.mock.calls[0].arguments[0], original.baseUrl + "/responses");
  assert.equal(new Headers(request.mock.calls[0].arguments[1]?.headers).get("authorization"), "Bearer saved-key");
  assert.ok(container.querySelector('[data-result="passed"]'));
  assert.doesNotMatch(container.innerHTML, /saved-key|untested/);
  await click("Edit as copy");
  assert.equal(container.querySelector("[data-result]"), null);
  await chooseOption("#api-provider", "openai");
  await fill("#api-model", "other-model");
  assert.equal(control("Test connection").disabled, true);
  assert.equal(request.mock.callCount(), 1);
});

test("a failed test never retries, echoes an upstream error or stops manual setup without a model list", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "upstream-secret" } }, { status: 401 }));
  request.mock.mockImplementationOnce(async () => new Response(null, { status: 404 }));
  await prepareModelLookup();
  await fill("#api-label", "Manual test");
  await click("Load models");
  await fill("#api-model", "sample");
  allowPermission = false;
  await click("Test connection");
  assert.match(container.textContent!, /No test request was sent/);
  assert.equal(request.mock.callCount(), 1);
  allowPermission = true;
  await click("Test connection");
  assert.match(container.querySelector('[data-result="failed"]')!.textContent!, /API key/);
  assert.doesNotMatch(container.innerHTML, /upstream-secret/);
  assert.equal(storageWrites, 0);
  assert.equal((await saveModelSelection()).modelId, "sample");
  assert.equal(request.mock.callCount(), 2);
});

test("editing the model or leaving settings cancels pending tests and ignores stale replies", async t => {
  let resolve!: (response: Response) => void;
  const request = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>(r => { resolve = r; }));
  await prepareModelLookup();
  await fill("#api-model", "first");
  await click("Test connection");
  assert.equal(control("Save connection").disabled, true);
  await fill("#api-model", "new");
  assert.equal(request.mock.calls[0]!.arguments[1]!.signal!.aborted, true);
  await act(async () => { resolve(responsesStream()); });
  assert.equal(container.querySelector("[data-result]"), null);
  let grant!: (allowed: boolean) => void;
  t.mock.method(chrome.permissions, "request", () => new Promise<boolean>(r => { grant = r; }));
  await click("Test connection");
  await act(async () => root.render(React.createElement(ConnectionsSettings, { ...props(), busy: true })));
  await act(async () => { grant(true); });
  assert.equal(request.mock.callCount(), 1);
  assert.equal(storageWrites, 0);
});

test("manual tests require a complete reply and never render refusals or partial streamed text", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => responsesStream({
    status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "untrusted-reply" }] }],
  }));
  request.mock.mockImplementationOnce(async () => new Response(
    'data: {"type":"response.output_text.delta","delta":"untrusted-reply"}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ));
  await prepareModelLookup();
  await fill("#api-model", "sample");
  await click("Test connection");
  assert.match(container.querySelector('[data-result="failed"]')!.textContent!, /No complete text reply/);
  await click("Test connection");
  assert.match(container.querySelector('[data-result="failed"]')!.textContent!, /declined/);
  assert.doesNotMatch(container.innerHTML, /untrusted-reply/);
  assert.equal(request.mock.callCount(), 2);
  assert.equal(storageWrites, 0);
});

test("model lookup asks for host access, lists models before the connection has a name, and saves the chosen ID", async t => {
  const lookup = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: "small" }, { id: "large" }] }));
  await prepareModelLookup();
  assert.equal(lookup.mock.callCount(), 0);
  allowPermission = false;
  await click("Load models");
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(permissionRequests[0]?.origins, ["https://models.example.test/*"]);
  assert.match(container.textContent ?? "", /denied/);

  allowPermission = true;
  await click("Load models");
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(storageWrites, 0);
  assert.deepEqual(credentialVault.entries(), []);
  const picker = container.querySelector<HTMLSelectElement>("select#api-model");
  assert.ok(picker);
  assert.equal(picker.value, "");
  await chooseModel("large");
  await fill("#api-label", "My model provider");
  const revision = await saveModelSelection();
  assert.equal(revision?.modelId, "large");
  assert.equal(revision.baseUrl, "https://models.example.test:8443/proxy/v1");
  assert.equal(credentials.get(revision.id), "synthetic-lookup-key");
});

test("editing a saved API can refresh and select a model without exposing or retyping its key", async t => {
  const original = connection();
  await connectionStore.save(original);
  await credentials.save(original.id, "synthetic-existing-key");
  const lookup = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer synthetic-existing-key");
    return Response.json({ data: [{ id: "new-model" }] });
  });
  const choices: string[] = [];
  await act(async () => root.render(React.createElement(ConnectionsSettings, {
    ...props([original]), selected: original.id, onSelect: id => choices.push(id),
  })));
  await click("View connection details for Work API");
  await click("Edit as copy");
  assert.equal(container.querySelector<HTMLInputElement>("#api-key")?.value, "");
  assert.doesNotMatch(container.innerHTML, /synthetic-existing-key/);
  assert.equal(lookup.mock.callCount(), 0);
  await click("Load models");
  await click("Refresh models");
  assert.deepEqual(lookup.mock.calls.map(call => call.arguments[0]), [original.baseUrl + "/models", original.baseUrl + "/models"]);
  await chooseModel("new-model");
  await act(async () => {
    await click("Save as new connection");
    await connectionStore.list();
    await credentialVault.flush();
  });
  const [before, after] = await connectionStore.list();
  assert.deepEqual(before, original);
  assert.equal(after.modelId, "new-model");
  assert.deepEqual(choices, [after.id]);
  assert.equal(credentials.get(after.id), "synthetic-existing-key");
  assert.doesNotMatch(JSON.stringify(saved), /synthetic-existing-key/);
});

test("a saved key never follows an edited API address, including another path or port", async t => {
  const original = connection();
  credentials.set(original.id, "synthetic-existing-key");
  const lookup = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer synthetic-replacement-key");
    return Response.json({ data: [{ id: "replacement-model" }] });
  });
  await act(async () => root.render(React.createElement(ConnectionsSettings, props([original]))));
  await click("View connection details for Work API");
  await click("Edit as copy");
  for (const url of ["https://other.example.test/v1", "https://models.example.test:8443/v1", original.baseUrl + "/other"]) {
    await fill("#api-base", url);
    assert.equal(control("Load models").disabled, true);
    await click("Save as new connection");
    assert.ok(container.querySelector("#api-key-error"));
  }
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(permissionRequests, []);
  assert.equal(storageWrites, 0);
  await fill("#api-base", original.baseUrl + "/");
  assert.equal(control("Load models").disabled, false);
  await fill("#api-key", "synthetic-replacement-key");
  await click("Load models");
  assert.ok(container.querySelector('option[value="replacement-model"]'));
  assert.equal(credentials.get(original.id), "synthetic-existing-key");
});

test("switching to manual entry accepts an unlisted model and keeps it when returning to the catalog", async t => {
  const lookup = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: "listed" }] }));
  await prepareModelLookup();
  await click("Load models");
  await click("Enter manually");
  await fill("#api-model", "unlisted");
  await click("Choose from list");
  assert.equal(container.querySelector<HTMLSelectElement>("select#api-model")?.value, "unlisted");
  assert.ok(container.querySelector('option[value="listed"]'));
  assert.equal(lookup.mock.callCount(), 1);
  await fill("#api-label", "Custom model");
  assert.equal((await saveModelSelection())?.modelId, "unlisted");
});

test("changing the key during model lookup prevents a late result from replacing the new list", async t => {
  let finishFirst!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finishFirst = resolve; });
  const lookup = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: "new-key-model" }] }));
  lookup.mock.mockImplementationOnce(() => pending);
  await prepareModelLookup();
  await click("Load models");
  assert.equal(lookup.mock.callCount(), 1);
  await fill("#api-key", "synthetic-new-key");
  await click("Load models");
  assert.ok(container.querySelector('select#api-model option[value="new-key-model"]'));
  await act(async () => { finishFirst(Response.json({ data: [{ id: "old-key-model" }] })); });
  assert.ok(container.querySelector('select#api-model option[value="new-key-model"]'));
  assert.equal(container.querySelector('option[value="old-key-model"]'), null);
  await fill("#api-base", "https://second.example.test/v1");
  assert.equal(container.querySelector("select#api-model"), null);
  assert.ok(container.querySelector("input#api-model"));
});

for (const destination of ["connection list", "hidden settings panel"]) {
  test(`leaving for the ${destination} before host permission resolves discards the pending lookup`, async t => {
    let grant!: (allowed: boolean) => void;
    const requested = new Promise<boolean>(resolve => { grant = resolve; });
    const permission = t.mock.method(chrome.permissions, "request", () => requested);
    const lookup = t.mock.method(globalThis, "fetch");
    await prepareModelLookup();
    await click("Load models");
    assert.equal(permission.mock.callCount(), 1);
    assert.match(container.textContent ?? "", /Waiting for permission/);
    if (destination === "connection list") await click(/All connections/);
    else await act(async () => root.render(React.createElement(ConnectionsSettings, { ...props(), busy: true })));
    await act(async () => { grant(true); });
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(storageWrites, 0);
  });
}

test("saving a connection distinguishes the permission prompt from storage and preserves a declined form", async t => {
  let grant!: (allowed: boolean) => void;
  const requested = new Promise<boolean>(resolve => { grant = resolve; });
  t.mock.method(chrome.permissions, "request", () => requested);
  await prepareModelLookup();
  await fill("#api-label", "New provider");
  await fill("#api-model", "manual-model");
  await click("Save connection");
  const pending = control("Waiting for permission…");
  assert.equal(pending.disabled, true);
  assert.equal(pending.getAttribute("aria-busy"), "true");
  assert.equal(storageWrites, 0);
  await act(async () => { grant(false); });
  assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /was denied/);
  assert.equal(control("Save connection").disabled, false);
  assert.equal(container.querySelector<HTMLInputElement>("#api-model")?.value, "manual-model");
  assert.equal(storageWrites, 0);
});

test("a service without a model catalog keeps the manual ID and permits saving it", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response("unsupported", { status: 404 }));
  await prepareModelLookup();
  await fill("#api-model", "private-model");
  await click("Load models");
  assert.equal(container.querySelector<HTMLInputElement>("input#api-model")?.value, "private-model");
  assert.match(container.textContent ?? "", /manually/);
  await fill("#api-label", "Manual setup");
  const revision = await saveModelSelection();
  assert.equal(revision?.modelId, "private-model");
});

test("denied API permission keeps the draft; retry saves a new revision without altering the bound connection", async () => {
  const original = connection();
  await connectionStore.save(original);
  const storedBefore = structuredClone(original);
  const choices: string[] = [];
  const created: ConnectionRevision[] = [];
  let savedCallback!: () => void;
  const completedSave = new Promise<void>(resolve => { savedCallback = resolve; });
  // Model the parent catalog/default refresh while leaving the active conversation bound to the original revision.
  function Manager() {
    const [connections, setConnections] = React.useState([original]);
    const [selected, setSelected] = React.useState(original.id);
    return React.createElement(ConnectionsSettings, {
      ...props(connections), selected, currentConnectionId: original.id,
      onSelect(id) { choices.push(id); setSelected(id); },
      async onSaved(value) { if (value) created.push(value); setConnections(await connectionStore.list()); savedCallback(); },
    });
  }
  await act(async () => root.render(React.createElement(Manager)));
  await click("View connection details for Work API");
  await click("Edit as copy");
  assert.equal(container.querySelector<HTMLInputElement>("#api-model")?.value, "original-model");
  await fill("#api-label", "Backup API");
  await fill("#api-base", "https://second.example.test/v1");
  await fill("#api-model", "new-model");
  await fill("#api-key", "synthetic-new-key");
  await setChecked("Use by default for new chats", false);
  allowPermission = false;
  await click("Save as new connection");
  assert.equal((await connectionStore.list()).length, 1);
  assert.equal(created.length, 0);
  assert.equal(container.querySelector<HTMLInputElement>("#api-label")?.value, "Backup API");
  assert.match(container.textContent ?? "", /Access to the API endpoint was denied/);
  allowPermission = true;
  await click("Save as new connection");
  await act(async () => completedSave);
  assert.equal(created.length, 1);
  assert.notEqual(created[0]!.id, original.id);
  assert.equal(created[0]!.modelId, "new-model");
  assert.deepEqual((await connectionStore.list()).find(item => item.id === original.id), storedBefore);
  assert.equal(credentials.get(created[0]!.id), "synthetic-new-key");
  assert.equal(JSON.stringify(saved).includes("synthetic-new-key"), false);
  assert.doesNotMatch(JSON.stringify(saved), /second\.example\.test|original-model|new-model/);
  assert.equal(choices.length, 0, "Saving alone must not silently change the new-chat default");
  assert.deepEqual(permissionRequests.map(request => request.origins), [
    ["https://second.example.test/*"], ["https://second.example.test/*"],
  ]);
  assert.doesNotMatch(container.textContent ?? "", /Test passed/);
});

test("repair navigation targets the bound connection and the category entry returns to its list", async () => {
  const original = connection();
  const base = { ...props([original]), currentConnectionId: original.id };
  await act(async () => root.render(React.createElement(ConnectionsSettings, {
    ...base, focusConnection: { id: original.id, request: 1 },
  })));
  assert.ok(container.querySelector("#restore-api-key"));
  assert.match(container.textContent ?? "", /Current chat/);
  await act(async () => root.render(React.createElement(ConnectionsSettings, {
    ...base, focusConnection: { id: "", request: 2 },
  })));
  assert.equal(container.querySelector("#restore-api-key"), null);
  assert.ok(control("View connection details for Work API"));
  assert.doesNotMatch(container.textContent ?? "", /Missing connection/);
});

test("restoring a key requires permission and preserves the original connection and model", async () => {
  const original = connection();
  await connectionStore.save(original);
  credentials.set(original.id, "synthetic-existing-key");
  let refreshes = 0;
  await act(async () => root.render(React.createElement(ConnectionsSettings, {
    ...props([original]), currentConnectionId: original.id, focusConnection: { id: original.id, request: 1 },
    async onSaved() { refreshes++; },
  })));
  await fill("#restore-api-key", "synthetic-replacement-key");
  allowPermission = false;
  await click("Save key and restore access");
  assert.equal(credentials.get(original.id), "synthetic-existing-key");
  assert.equal(refreshes, 0);
  assert.equal(container.querySelector<HTMLInputElement>("#restore-api-key")?.value, "synthetic-replacement-key");
  allowPermission = true;
  await click("Save key and restore access");
  assert.equal(credentials.get(original.id), "synthetic-replacement-key");
  assert.equal(refreshes, 1);
  assert.deepEqual(await connectionStore.list(), [original]);
  assert.doesNotMatch(JSON.stringify(saved), /synthetic-(?:existing|replacement)-key/);
  assert.equal(container.querySelector<HTMLInputElement>("#restore-api-key")?.value, "");
});

test("the API form adds a Responses connection directly and keeps old Chat Completions bindings read-only", async () => {
  const legacy: ConnectionRevision = { ...connection(), protocol: "chat-completions" };
  await act(async () => root.render(React.createElement(ConnectionsSettings, { ...props([legacy]), selected: "" })));
  assert.doesNotMatch(container.textContent ?? "", /ChatGPT|Subscription|Remember this device/);
  await click("View connection details for Work API");
  assert.equal(container.querySelector("#restore-api-key"), null);
  assert.equal(control("Make default").disabled, true);
  await click(/All connections/);
  await click("Add connection");
  assert.ok(container.querySelector("#api-key"));
  assert.match(container.textContent ?? "", /Chat Completions/);
  assert.match(container.textContent ?? "", /Responses API/);
  assert.equal(permissionRequests.length, 0);
});

test("old IPv6 HTTP bindings can be copied and the form explains how to correct the address", async () => {
  const legacy = { ...connection(), baseUrl: "http://[::1]:11434/v1" };
  await act(async () => root.render(React.createElement(ConnectionsSettings, props([legacy]))));
  await click("View connection details for Work API");
  assert.equal(control("Make default").disabled, true);
  assert.equal(container.querySelector("#restore-api-key"), null);
  await click("Edit as copy");
  await fill("#api-key", "test-key");
  await click("Save as new connection");
  assert.equal(container.querySelector("#api-base-error")?.textContent,
    "For local HTTP, use http://127.0.0.1 or http://localhost. The extension’s content security policy does not support IPv6 literals.");
  assert.deepEqual(permissionRequests, []);
  assert.equal(storageWrites, 0);
});

test("opening an old subscription binding offers only API connections", async () => {
  await act(async () => root.render(React.createElement(ConnectionsSettings, {
    ...props(), selected: "", currentConnectionId: "siwc", focusConnection: { id: "siwc", request: 1 },
  })));
  assert.doesNotMatch(container.textContent ?? "", /ChatGPT|Subscription|Account authorization/);
  await click("Add connection");
  assert.ok(container.querySelector("#api-base"));
  assert.equal(permissionRequests.length, 0);
});

test("the per-send disclosure shows the destination and page before either decision", async () => {
  // Linkedom has no top layer. Emulate only the open attribute set by showModal().
  const dialogPrototype = Object.getPrototypeOf(document.createElement("dialog"));
  const original = dialogPrototype.showModal;
  dialogPrototype.showModal = function(this: Element) { this.setAttribute("open", ""); };
  try {
    let approved = 0;
    let cancelled = 0;
    const page = { tabId: 1, frameId: 0 as const, documentId: "doc", navigationEpoch: 2, documentKey: "doc", url: "https://docs.example.test/guide?q=one" };
    const target = { contextKey: JSON.stringify([page]), connectionId: "api:one", accountId: "account", modelId: "model", sessionId: "session" };
    const request = { target, historyAttachments: ["notes.pdf"], sources: [{ name: "API docs", url: page.url, detail: "Visible page text" }], recipient: "https://model.example.test",
      mode: "think" as const, confirm: () => { approved++; } };
    await act(async () => root.render(React.createElement(SendConfirmation, { request, current: target, onCancel: () => { cancelled++; } })));
    const dialog = container.querySelector("dialog[open]")!;
    assert.ok(dialog.textContent?.includes(page.url));
    assert.ok(dialog.textContent?.includes(request.recipient));
    assert.match(dialog.textContent!, /Previous attachments included \(1\)/);
    assert.match(dialog.textContent!, /search the web/);
    assert.equal(approved, 0);
    // A native Escape raises cancel on the dialog.
    await act(async () => { dialog.dispatchEvent(new window.Event("cancel", { bubbles: false, cancelable: true })); });
    assert.equal(cancelled, 1);
    assert.equal(approved, 0);
    for (const current of [{ ...target, connectionId: "api:other" }, { ...target, contextKey: JSON.stringify([{ ...page, navigationEpoch: 3 }]) }]) {
      await act(async () => root.render(React.createElement(SendConfirmation, { request, current, onCancel: () => { cancelled++; } })));
      assert.equal(control("Allow and send").disabled, true);
      assert.ok(dialog.querySelector('[role="alert"]'));
      assert.equal(approved, 0);
    }
    await click("Cancel");
    assert.equal(cancelled, 2);
    await act(async () => root.render(React.createElement(SendConfirmation, { request, current: target, onCancel: () => { cancelled++; } })));
    assert.equal(approved, 0);
    await click("Allow and send");
    assert.equal(approved, 1);
  } finally {
    if (original) dialogPrototype.showModal = original; else delete dialogPrototype.showModal;
  }
});

test("remember-device control migrates current credentials and removing an API key survives restoration", async () => {
  const original = connection(); await connectionStore.save(original);
  await credentials.save(original.id, "synthetic-retained-key");
  function Manager() {
    const [rememberDevice, setRemember] = React.useState(false);
    return React.createElement(React.Fragment, null,
      React.createElement(CredentialSettings, { rememberDevice, busy: false, onChange: async value => {
        await credentialVault.setRememberDevice(value); setRemember(value);
      } }),
      React.createElement(ConnectionsSettings, { ...props([original]), focusConnection: { id: original.id, request: 1 } }));
  }
  await act(async () => root.render(React.createElement(Manager)));
  assert.equal(JSON.stringify(saved).includes("synthetic-retained-key"), false);
  await act(async () => { await setChecked("Remember this device", true); await credentialVault.flush(); });
  assert.equal(credentialVault.rememberDevice, true);
  assert.equal(JSON.stringify(saved).includes("synthetic-retained-key"), false);
  await act(async () => { await setChecked("Remember this device", false); await credentialVault.flush(); });
  assert.equal(JSON.stringify(saved).includes("synthetic-retained-key"), false);
  assert.equal(credentials.has(original.id), true);
  await click("Clear API key");
  credentials.clear(); await credentialVault.open(); credentials.restore();
  assert.equal(credentials.has(original.id), false);
  assert.equal((await connectionStore.list())[0]!.id, original.id);
});

test("credential storage failure leaves the connection key form available and does not claim success", async () => {
  const original = connection(); await connectionStore.save(original);
  const notices: string[] = [];
  await act(async () => root.render(React.createElement(ConnectionsSettings, {
    ...props([original]), focusConnection: { id: original.id, request: 1 }, onNotice: text => notices.push(text),
  })));
  await fill("#restore-api-key", "synthetic-unsaved-key");
  sessionStorage.failWrites = true;
  await click("Save key and restore access");
  assert.equal(credentials.has(original.id), false);
  assert.equal(notices.length, 0);
  assert.equal(container.querySelector<HTMLInputElement>("#restore-api-key")?.value, "synthetic-unsaved-key");
  assert.match(container.textContent ?? "", /Could not restore the key/);
  sessionStorage.failWrites = false;
  credentialVault.dispose();
  await credentialVault.open();
  assert.equal(credentialVault.get("api:" + original.id), undefined);
  await click("Save key and restore access");
  assert.equal(credentials.get(original.id), "synthetic-unsaved-key");
  assert.equal(notices.length, 1);
});

for (const protocol of ["chat-completions", "anthropic", "gemini"] as const) test("the " + protocol + " form isolates secrets, previews the route, and persists the chosen protocol", async t => {
  const lookup = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const auth = { gemini: "x-goog-api-key", anthropic: "x-api-key", "chat-completions": "authorization" };
    assert.match(headers.get(auth[protocol]) ?? "", /new-key/);
    return Response.json(protocol === "gemini" ? { models: [{ name: "models/sample" }] } : { data: [{ id: "sample" }] });
  });
  await prepareModelLookup();
  const select = container.querySelector<HTMLSelectElement>("#api-protocol")!;
  await act(async () => {
    [...select.options].find(item => item.value === protocol)!.selected = true;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  assert.equal(select.value, protocol);
  assert.equal(container.querySelector<HTMLInputElement>("#api-key")?.value, "");
  assert.equal(container.querySelector<HTMLInputElement>("#api-base")?.value, "");
  assert.doesNotMatch(container.textContent!, /This provider supports hosted web search via Responses/);
  await fill("#api-base", "https://models.example.test/v1");
  await fill("#api-label", "Configured");
  await fill("#api-key", "new-key");
  await click("Load models");
  assert.equal(lookup.mock.callCount(), 1);
  await chooseModel("sample");
  const route = { gemini: "/models/sample:streamGenerateContent?alt=sse", anthropic: "/messages", "chat-completions": "/chat/completions" };
  assert.ok(container.querySelector(".endpoint-preview")?.textContent?.endsWith("/v1" + route[protocol]));
  await setChecked("Stream answers", false);
  if (protocol === "gemini") assert.ok(container.querySelector(".endpoint-preview")?.textContent?.endsWith("/v1/models/sample:generateContent"));
  const revision = await saveModelSelection();
  assert.equal(revision.stream, false);
  assert.equal(revision.protocol, protocol);
  assert.equal(revision.toolsEnabled, false);
  assert.equal(credentials.get(revision.id), "new-key");
  assert.ok(!JSON.stringify(saved).includes("new-key"));
});
