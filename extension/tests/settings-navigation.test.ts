/** DOM-level regressions for connection recovery, form preservation, and independent search permissions. */
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { createConnectionRevision, credentials, SEARCH_CREDENTIAL_ID, type ConnectionRevision } from "../src/providers/connections";
import { settingsForError } from "../src/ui/settings-navigation";
import { credentialVault } from "../src/auth/credential-vault";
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
const { ConnectionsSettings, SearchSettings, connectionStore } = await import("../src/ui/connections");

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
/** Apply the selected option before dispatching the change event consumed by React. */
async function select(selector: string, value: string) {
  const element = container.querySelector<HTMLSelectElement>(selector);
  assert.ok(element && visible(element), `Missing visible select ${selector}`);
  await act(async () => {
    for (const option of element.options) option.selected = false;
    const option = [...element.options].find(item => item.value === value);
    assert.ok(option, `Missing option ${value}`);
    option.selected = true;
    element.dispatchEvent(new window.Event("change", { bubbles: true }));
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
function connection(label = "工作 API"): ConnectionRevision {
  return createConnectionRevision({ label, protocol: "responses", baseUrl: "https://models.example.test/v1", modelId: "original-model", toolsEnabled: true });
}
/** Supply inert parent callbacks; individual cases replace only the behavior they need to observe. */
function props(connections: ConnectionRevision[] = []): React.ComponentProps<typeof ConnectionsSettings> {
  return {
    connections, selected: "siwc", busy: false,
    onSelect() {}, async onSaved() {}, onNotice() {},
    subscription: { status: "需登录", ready: false, content: React.createElement("button", null, "订阅授权入口") },
  };
}

test("repair links target the setting responsible for the failure without routing unrelated errors", () => {
  assert.equal(settingsForError("api_key_required"), "connections");
  assert.equal(settingsForError("model_unavailable"), "connections");
  assert.equal(settingsForError("think_tools_unavailable"), "connections");
  assert.equal(settingsForError("hosted_web_search_unavailable"), "connections");
  assert.equal(settingsForError("think_search_unconfigured"), "tools");
  assert.equal(settingsForError("think_read_permission_required"), "tools");
  assert.equal(settingsForError("page_permission_denied"), null, "Send can request current-page access again from the composer");
  assert.equal(settingsForError("request_timeout"), null);
  assert.equal(settingsForError("未知的新错误码"), null);
});

test("connection filters and subscription details keep API/search forms out of the overview", async () => {
  const original = connection();
  await act(async () => root.render(React.createElement(ConnectionsSettings, props([original]))));
  assert.ok(control("查看 工作 API 连接详情"));
  assert.equal(container.querySelector("#api-key"), null);
  assert.equal(container.querySelector("#search-key"), null);
  await click(/^订阅/);
  assert.equal([...container.querySelectorAll("button")].some(button => visible(button) && button.getAttribute("aria-label") === "查看 工作 API 连接详情"), false);
  await click("查看 ChatGPT 订阅连接详情");
  assert.ok(control("订阅授权入口"));
  assert.equal(container.querySelector("#api-key"), null);
  assert.equal(container.querySelector("#search-key"), null);
});

test("returning from an API form preserves its draft and does not persist credentials", async () => {
  await act(async () => root.render(React.createElement(ConnectionsSettings, props())));
  await click("添加连接");
  await click(/自定义 API/);
  await fill("#api-label", "稍后完成的连接");
  await fill("#api-base", "https://models.example.test/v1");
  await fill("#api-model", "draft-model");
  await fill("#api-key", "synthetic-draft-key");
  await select("#api-protocol", "chat-completions");
  await click(/全部连接/);
  await click("添加连接");
  await click(/自定义 API/);
  assert.equal(container.querySelector<HTMLInputElement>("#api-label")?.value, "稍后完成的连接");
  assert.equal(container.querySelector<HTMLInputElement>("#api-base")?.value, "https://models.example.test/v1");
  assert.equal(container.querySelector<HTMLInputElement>("#api-model")?.value, "draft-model");
  assert.equal(container.querySelector<HTMLSelectElement>("#api-protocol")?.value, "chat-completions");
  assert.equal(storageWrites, 0);
  assert.equal(permissionRequests.length, 0);
  assert.equal(JSON.stringify(saved).includes("synthetic-draft-key"), false);
});

test("denied API permission keeps the draft; retry saves a new revision without altering the bound connection", async () => {
  const original = connection();
  await connectionStore.save(original);
  const storedBefore = structuredClone(original);
  const choices: string[] = [];
  const created: ConnectionRevision[] = [];
  // Model the parent catalog/default refresh while leaving the active conversation bound to the original revision.
  function Manager() {
    const [connections, setConnections] = React.useState([original]);
    const [selected, setSelected] = React.useState(original.id);
    return React.createElement(ConnectionsSettings, {
      ...props(connections), selected, currentConnectionId: original.id,
      onSelect(id) { choices.push(id); setSelected(id); },
      async onSaved(value) { if (value) created.push(value); setConnections(await connectionStore.list()); },
    });
  }
  await act(async () => root.render(React.createElement(Manager)));
  await click("查看 工作 API 连接详情");
  await click("修改并另存连接");
  assert.equal(container.querySelector<HTMLInputElement>("#api-model")?.value, "original-model");
  await fill("#api-label", "备用 API");
  await fill("#api-base", "https://second.example.test/v1");
  await fill("#api-model", "new-model");
  await fill("#api-key", "synthetic-new-key");
  await setChecked("设为新对话默认连接", false);
  allowPermission = false;
  await click("保存为新连接");
  assert.equal((await connectionStore.list()).length, 1);
  assert.equal(created.length, 0);
  assert.equal(container.querySelector<HTMLInputElement>("#api-label")?.value, "备用 API");
  assert.match(container.textContent ?? "", /未授予|拒绝|权限/);
  allowPermission = true;
  await click("保存为新连接");
  assert.equal(created.length, 1);
  assert.notEqual(created[0]!.id, original.id);
  assert.equal(created[0]!.modelId, "new-model");
  assert.deepEqual((await connectionStore.list()).find(item => item.id === original.id), storedBefore);
  assert.equal(credentials.get(created[0]!.id), "synthetic-new-key");
  assert.equal(JSON.stringify(saved).includes("synthetic-new-key"), false);
  assert.equal(choices.length, 0, "Saving alone must not silently change the new-chat default");
  assert.deepEqual(permissionRequests.map(request => request.origins), [
    ["https://second.example.test/*"], ["https://second.example.test/*"],
  ]);
  assert.doesNotMatch(container.textContent ?? "", /测试通过/);
});

test("repair navigation targets the bound connection and the category entry returns to its list", async () => {
  const original = connection();
  const base = { ...props([original]), currentConnectionId: original.id };
  await act(async () => root.render(React.createElement(ConnectionsSettings, {
    ...base, focusConnection: { id: original.id, request: 1 },
  })));
  assert.ok(container.querySelector("#restore-api-key"));
  assert.match(container.textContent ?? "", /当前对话/);
  await act(async () => root.render(React.createElement(ConnectionsSettings, {
    ...base, focusConnection: { id: "", request: 2 },
  })));
  assert.equal(container.querySelector("#restore-api-key"), null);
  assert.ok(control("查看 工作 API 连接详情"));
  assert.doesNotMatch(container.textContent ?? "", /连接配置缺失/);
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
  await click("保存密钥并恢复权限");
  assert.equal(credentials.get(original.id), "synthetic-existing-key");
  assert.equal(refreshes, 0);
  assert.equal(container.querySelector<HTMLInputElement>("#restore-api-key")?.value, "synthetic-replacement-key");
  allowPermission = true;
  await click("保存密钥并恢复权限");
  assert.equal(credentials.get(original.id), "synthetic-replacement-key");
  assert.equal(refreshes, 1);
  assert.deepEqual(await connectionStore.list(), [original]);
  assert.doesNotMatch(JSON.stringify(saved), /synthetic-(?:existing|replacement)-key/);
  assert.equal(container.querySelector<HTMLInputElement>("#restore-api-key")?.value, "");
});

test("subscription search settings explain hosted search without reporting missing Brave configuration", async () => {
  await act(async () => root.render(React.createElement(SearchSettings, {
    busy: false, subscription: true, externalEnabled: false, toolsAvailable: false, onNotice() {}, async onExternalChange() {},
  })));
  const readiness = container.querySelector(".search-readiness")?.textContent ?? "";
  assert.match(readiness, /OpenAI/);
  assert.match(readiness, /无需 Brave Key/);
  assert.doesNotMatch(readiness, /待填写|未开启|未启用/);
  assert.equal(permissionRequests.length, 0);
});

test("custom API search configuration requires permission and clears its key when disabled", async () => {
  const changes: boolean[] = [];
  // Persist enabled state through the public callback, independently of model connection settings.
  function SearchPanel() {
    const [enabled, setEnabled] = React.useState(false);
    return React.createElement(SearchSettings, {
      busy: false, subscription: false, externalEnabled: enabled, toolsAvailable: false, onNotice() {},
      async onExternalChange(value) { changes.push(value); setEnabled(value); },
    });
  }
  await act(async () => root.render(React.createElement(SearchPanel)));
  assert.equal(container.querySelector("#api-key"), null);
  await click("启用搜索与公开资料读取");
  assert.equal(permissionRequests.length, 0);
  assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /请先填写/);
  await fill("#search-key", "synthetic-search-key");
  allowPermission = false;
  await click("启用搜索与公开资料读取");
  assert.equal(credentials.has(SEARCH_CREDENTIAL_ID), false);
  assert.deepEqual(changes, []);
  assert.equal(container.querySelector<HTMLInputElement>("#search-key")?.value, "synthetic-search-key");
  allowPermission = true;
  await click("启用搜索与公开资料读取");
  assert.equal(credentials.get(SEARCH_CREDENTIAL_ID), "synthetic-search-key");
  assert.deepEqual(changes, [true]);
  assert.match(container.textContent ?? "", /当前模型未启用/);
  assert.doesNotMatch(container.textContent ?? "", /Think 已就绪|测试通过/);
  assert.equal(container.querySelector<HTMLInputElement>("#search-key")?.value, "");
  await click("停用并清除搜索密钥");
  assert.equal(credentials.has(SEARCH_CREDENTIAL_ID), false);
  assert.deepEqual(changes, [true, false]);
  assert.deepEqual(permissionRequests.map(request => request.origins), [["https://*/*"], ["https://*/*"]]);
  assert.doesNotMatch(JSON.stringify(saved), /synthetic-search-key/);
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
  await setChecked("记住这台设备", true);
  assert.equal(credentialVault.rememberDevice, true);
  assert.equal(JSON.stringify(saved).includes("synthetic-retained-key"), true);
  await setChecked("记住这台设备", false);
  assert.equal(JSON.stringify(saved).includes("synthetic-retained-key"), false);
  assert.equal(credentials.has(original.id), true);
  await click("清除此连接密钥");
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
  await click("保存密钥并恢复权限");
  assert.equal(credentials.has(original.id), false);
  assert.equal(notices.length, 0);
  assert.equal(container.querySelector<HTMLInputElement>("#restore-api-key")?.value, "synthetic-unsaved-key");
  assert.match(container.textContent ?? "", /失败/);
});
