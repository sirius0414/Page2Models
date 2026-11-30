/** DOM-level regressions for connection recovery, form preservation, and edition-specific settings. */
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
  assert.equal(settingsForError("page_permission_denied"), null, "Send can request current-page access again from the composer");
  assert.equal(settingsForError("request_timeout"), null);
  assert.equal(settingsForError("未知的新错误码"), null);
});

test("connection filters and subscription details keep key forms out of the overview", async () => {
  const original = connection();
  await act(async () => root.render(React.createElement(ConnectionsSettings, props([original]))));
  assert.ok(control("查看 工作 API 连接详情"));
  assert.equal(container.querySelector("#api-key"), null);
  await click(/^订阅/);
  assert.equal([...container.querySelectorAll("button")].some(button => visible(button) && button.getAttribute("aria-label") === "查看 工作 API 连接详情"), false);
  await click("查看 ChatGPT 订阅连接详情");
  assert.ok(control("订阅授权入口"));
  assert.equal(container.querySelector("#api-key"), null);
});

test("returning from an API form preserves its draft and does not persist credentials", async () => {
  await act(async () => root.render(React.createElement(ConnectionsSettings, props())));
  await click("添加连接");
  await click(/自定义 API/);
  await fill("#api-label", "稍后完成的连接");
  await fill("#api-base", "https://models.example.test/v1");
  await fill("#api-model", "draft-model");
  await fill("#api-key", "synthetic-draft-key");
  await click(/全部连接/);
  await click("添加连接");
  await click(/自定义 API/);
  assert.equal(container.querySelector<HTMLInputElement>("#api-label")?.value, "稍后完成的连接");
  assert.equal(container.querySelector<HTMLInputElement>("#api-base")?.value, "https://models.example.test/v1");
  assert.equal(container.querySelector<HTMLInputElement>("#api-model")?.value, "draft-model");
  assert.equal(container.querySelector("#api-protocol"), null);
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

test("API-only edition adds a Responses connection directly and keeps old Chat Completions bindings read-only", async () => {
  const legacy: ConnectionRevision = { ...connection(), protocol: "chat-completions" };
  await act(async () => root.render(React.createElement(ConnectionsSettings, { ...props([legacy]), selected: "", subscription: undefined })));
  assert.doesNotMatch(container.textContent ?? "", /ChatGPT|订阅|记住这台设备/);
  await click("查看 工作 API 连接详情");
  assert.equal(container.querySelector("#restore-api-key"), null);
  assert.equal(control("设为新对话默认").disabled, true);
  await click(/全部连接/);
  await click("添加连接");
  assert.ok(container.querySelector("#api-key"));
  assert.doesNotMatch(container.textContent ?? "", /Chat Completions|记住这台设备/);
  assert.match(container.textContent ?? "", /Responses API/);
  assert.equal(permissionRequests.length, 0);
});

test("old IPv6 HTTP bindings can be copied and the form explains how to correct the address", async () => {
  const legacy = { ...connection(), baseUrl: "http://[::1]:11434/v1" };
  await act(async () => root.render(React.createElement(ConnectionsSettings, props([legacy]))));
  await click("查看 工作 API 连接详情");
  assert.equal(control("设为新对话默认").disabled, true);
  assert.equal(container.querySelector("#restore-api-key"), null);
  await click("修改并另存连接");
  await fill("#api-key", "test-key");
  await click("保存为新连接");
  assert.equal(container.querySelector("#api-base-error")?.textContent,
    "本机 HTTP 服务请使用 http://127.0.0.1 或 http://localhost（浏览器扩展 CSP 不支持 IPv6 字面量）。");
  assert.deepEqual(permissionRequests, []);
  assert.equal(storageWrites, 0);
});

test("opening an old subscription binding in the store edition offers only API connections", async () => {
  await act(async () => root.render(React.createElement(ConnectionsSettings, {
    ...props(), selected: "", currentConnectionId: "siwc", focusConnection: { id: "siwc", request: 1 }, subscription: undefined,
  })));
  assert.doesNotMatch(container.textContent ?? "", /ChatGPT|订阅|账号授权/);
  await click("添加连接");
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
    const target = { page, connectionId: "api:one", accountId: "account", modelId: "model", sessionId: "session" };
    const request = { target, title: "API 文档", url: "https://docs.example.test/guide?q=one", recipient: "https://model.example.test",
      mode: "think" as const, confirm: () => { approved++; } };
    await act(async () => root.render(React.createElement(SendConfirmation, { request, current: target, onCancel: () => { cancelled++; } })));
    const dialog = container.querySelector("dialog[open]")!;
    assert.ok(dialog.textContent?.includes(request.url));
    assert.ok(dialog.textContent?.includes(request.recipient));
    assert.match(dialog.textContent!, /正文.*引用.*对话历史/);
    assert.match(dialog.textContent!, /搜索网页/);
    assert.equal(approved, 0);
    // A native Escape raises cancel on the dialog.
    await act(async () => { dialog.dispatchEvent(new window.Event("cancel", { bubbles: false, cancelable: true })); });
    assert.equal(cancelled, 1);
    assert.equal(approved, 0);
    for (const current of [{ ...target, connectionId: "api:other" }, { ...target, page: { ...page, navigationEpoch: 3 } }]) {
      await act(async () => root.render(React.createElement(SendConfirmation, { request, current, onCancel: () => { cancelled++; } })));
      assert.equal(control("同意并发送").disabled, true);
      assert.ok(dialog.querySelector('[role="alert"]'));
      assert.equal(approved, 0);
    }
    await click("取消");
    assert.equal(cancelled, 2);
    await act(async () => root.render(React.createElement(SendConfirmation, { request, current: target, onCancel: () => { cancelled++; } })));
    assert.equal(approved, 0);
    await click("同意并发送");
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
  await act(async () => { await setChecked("记住这台设备", true); await credentialVault.flush(); });
  assert.equal(credentialVault.rememberDevice, true);
  assert.equal(JSON.stringify(saved).includes("synthetic-retained-key"), false);
  await act(async () => { await setChecked("记住这台设备", false); await credentialVault.flush(); });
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
