import assert from "node:assert/strict";
import test from "node:test";
import { cropPixels, createSidebarWorker } from "../src/pages/sidebar-worker";
import { watchSidebarContext } from "../src/pages/sidebar-bridge";
import { createMaterialSnapshot, type DocumentIdentity, type MaterialSnapshot } from "../src/materials/types";

const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 200, scale: 1, left: 0, top: 0 };
test("screenshot crops use bitmap dimensions for browser zoom and never clamp an unverified rectangle", () => {
  const rect = { x: 20, y: 11, width: 103, height: 40 };
  assert.deepEqual(cropPixels(rect, viewport, 1200, 900), { x: 30, y: 17, width: 155, height: 60 });
  assert.throws(() => cropPixels({ ...rect, x: -1 }, viewport, 1200, 900), /view_changed/);
  assert.throws(() => cropPixels({ ...rect, width: 2000 }, viewport, 1200, 900), /view_changed/);
  assert.throws(() => cropPixels(rect, { ...viewport, scale: 1.1 }, 1200, 900), /view_changed/);
});
function event() {
  const handlers: ((...args: any[]) => void)[] = [];
  return { addListener: (fn: (...args: any[]) => void) => handlers.push(fn), emit: (...args: any[]) => handlers.forEach(fn => fn(...args)) };
}
function port(name: string, sender: object) {
  const messages: any[] = [];
  let closed = false;
  return {
name, sender, messages, onDisconnect: event(), onMessage: event(), postMessage: (value: object) => messages.push(value),
    disconnect() { closed = true; }, get closed() { return closed; }
};
}
test("source documents receive lifecycle and geometry commands only; navigation and disconnect remove marks", async () => {
  const identity: DocumentIdentity = { url: "https://source.example/article", documentKey: "https://source.example/article", tabId: 10, frameId: 0, documentId: "doc", navigationEpoch: 44 };
  const connected = event();
  const injections: any[] = [];
  const api = {
runtime: { id: "ours", getURL: (path: string) => "chrome-extension://ours/" + path, onConnect: connected },
    tabs: { get: async () => ({ windowId: 1, active: true }) },
    scripting: { executeScript: async (value: any) => { injections.push(value); return [{ result: true }]; } }
};
  const page = { identity, origin: "https://source.example", title: "Title", permission: "document" as const, browserPermission: true };
  const coordinator = createSidebarWorker(api as unknown as typeof chrome, {
info: async () => page, readable: async () => page,
    selection: async () => { throw new Error("empty"); }, captureGesture: () => false
});
  coordinator.install();
  const panel = port("page2models-sidebar", { id: "ours", url: "chrome-extension://ours/index.html" });
  connected.emit(panel);
  const sync = { type: "sync", windowId: 1, sessionId: "one", current: identity, pages: [identity] };
  panel.onMessage.emit(sync);
  await new Promise(r => setTimeout(r, 0));
  const token = injections[0].args[1];
  const wrong = port("page2models-source:" + token, { id: "ours", url: identity.url, documentId: "wrong", frameId: 0, tab: { id: 10, windowId: 1 } });
  connected.emit(wrong); assert.equal(wrong.closed, true);
  const doc = port("page2models-source:" + token, { id: "ours", url: identity.url, documentId: "doc", frameId: 0, tab: { id: 10, windowId: 1 } });
  connected.emit(doc); assert.deepEqual(doc.messages, [{ type: "sync", mark: true, observe: true }]);
  panel.onMessage.emit(sync); await new Promise(r => setTimeout(r, 0)); assert.equal(injections.length, 1);
  panel.onMessage.emit({ type: "crop_start", id: "shot", identity }); await new Promise(r => setTimeout(r, 0));
  assert.equal(panel.messages.at(-1).code, "page_capture_gesture_required");
  coordinator.invalidateTab(10);
  assert.deepEqual(doc.messages.at(-1), { type: "close" });
  assert.equal(doc.closed, true); assert.equal(panel.messages.at(-1).material, null);
});

test("a panel replaces only the previous owner of its window on a valid sync", async () => {
  const connected = event();
  const injections = new Map<number, string>();
  const api = {
    runtime: { id: "ours", getURL: (path: string) => "chrome-extension://ours/" + path, onConnect: connected },
    tabs: { get: async (id: number) => ({ windowId: id, active: true }) },
    scripting: { executeScript: async ({ target, args }: any) => { injections.set(target.tabId, args[1]); return [{ result: true }]; } },
  };
  const info = async (identity: DocumentIdentity) => ({ identity, origin: new URL(identity.url).origin,
    title: "Title", permission: "document" as const, browserPermission: true });
  const worker = createSidebarWorker(api as unknown as typeof chrome, {
    info, readable: info, selection: async () => { throw new Error("empty"); }, captureGesture: () => false,
  });
  worker.install();
  const newPanel = () => {
    const panel = port("page2models-sidebar", { id: "ours", url: api.runtime.getURL("index.html") });
    connected.emit(panel);
    return panel;
  };
  async function connectWindow(windowId: number) {
    const panel = newPanel();
    const url = "https://example.org/" + windowId;
    const identity = { tabId: windowId, url, documentKey: url, documentId: String(windowId), navigationEpoch: 0, frameId: 0 };
    const sync = { type: "sync", windowId, current: identity, pages: [identity] };
    panel.onMessage.emit(sync);
    await new Promise(resolve => setTimeout(resolve, 0));
    const doc = port("page2models-source:" + injections.get(windowId), { id: "ours", url, documentId: identity.documentId,
      frameId: 0, tab: { id: windowId, windowId } });
    connected.emit(doc);
    assert.deepEqual(doc.messages, [{ type: "sync", mark: true, observe: true }]);
    return { panel, doc, sync };
  }
  const a = await connectWindow(1), b = await connectWindow(2);
  worker.activation(2, 9);
  assert.equal(a.doc.messages.length, 1);
  assert.deepEqual(b.doc.messages.at(-1), { type: "sync", mark: true, observe: false });
  const replacement = newPanel();
  replacement.onMessage.emit({ ...a.sync, pages: [null] });
  assert.equal(a.panel.closed, false);
  replacement.onMessage.emit(a.sync);
  assert.equal(a.panel.closed, true);
  assert.deepEqual(a.panel.messages.at(-1), { type: "panel_replaced" });
  assert.equal(a.doc.closed, true);
  a.panel.onDisconnect.emit();
  assert.equal(b.panel.closed, false);
  assert.equal(b.doc.closed, false);
  worker.invalidateTab(2);
  assert.equal(b.doc.closed, true);
});

test("a replaced sidebar reconnects when it is shown again without taking the window back on a timer", async t => {
  const ports: ReturnType<typeof port>[] = [];
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  const api = {
    windows: { getCurrent: async () => ({ id: 1 }) },
    runtime: { connect: () => { const p = port("page2models-sidebar", {}); ports.push(p); return p; } },
  };
  const original = ["window", "document", "chrome"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.assign(globalThis, { window, document, chrome: api });
  t.after(() => { for (const [key, value] of original) {
    if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key);
  } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const watcher = watchSidebarContext("session", () => {});
  try {
    await Promise.resolve();
    ports[0].onMessage.emit({ type: "panel_replaced" });
    ports[0].onDisconnect.emit();
    t.mock.timers.tick(500);
    window.dispatchEvent(new Event("focus"));
    assert.equal(ports.length, 1);
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(ports.length, 2);
  } finally { watcher.dispose(); }
});

test("live selection surfaces actionable capture errors and clears them when selection disappears", async () => {
  const identity: DocumentIdentity = { url: "https://source.example/article", documentKey: "https://source.example/article", tabId: 10, frameId: 0, documentId: "doc", navigationEpoch: 1 };
  const connected = event();
  const injections: any[] = [];
  let nextSelection: () => Promise<MaterialSnapshot> = async () => { throw new Error("selection_unsupported"); };
  const api = {
    runtime: { id: "ours", getURL: (path: string) => "chrome-extension://ours/" + path, onConnect: connected },
    tabs: { get: async () => ({ windowId: 1, active: true }) },
    scripting: { executeScript: async (value: any) => { injections.push(value); return [{ result: true }]; } },
  };
  const page = { identity, origin: "https://source.example", title: "Title", permission: "document" as const, browserPermission: true };
  const coordinator = createSidebarWorker(api as unknown as typeof chrome, {
    info: async () => page, readable: async () => page,
    selection: () => nextSelection(), captureGesture: () => false,
  });
  coordinator.install();
  const panel = port("page2models-sidebar", { id: "ours", url: "chrome-extension://ours/index.html" });
  connected.emit(panel);
  panel.onMessage.emit({ type: "sync", windowId: 1, sessionId: "one", current: identity, pages: [identity] });
  assert.deepEqual(panel.messages[0], { type: "ready" });
  await new Promise(r => setTimeout(r, 0));
  const doc = port("page2models-source:" + injections[0].args[1], { id: "ours", url: identity.url, documentId: "doc", frameId: 0, tab: { id: 10, windowId: 1 } });
  connected.emit(doc);

  doc.onMessage.emit({ type: "selection", hasRange: true });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(panel.messages.at(-1), { type: "selection", material: null, error: "selection_unsupported" });

  // Transient selection_lost clears silently without leaving a stale warning.
  nextSelection = async () => { throw new Error("selection_lost"); };
  doc.onMessage.emit({ type: "selection", hasRange: true });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(panel.messages.at(-1), { type: "selection", material: null });

  // Actionable budget failure reports its code, then clearing selection resets it.
  nextSelection = async () => { throw new Error("page_budget_exceeded"); };
  doc.onMessage.emit({ type: "selection", hasRange: true });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(panel.messages.at(-1), { type: "selection", material: null, error: "page_budget_exceeded" });

  doc.onMessage.emit({ type: "selection", hasRange: false });
  assert.deepEqual(panel.messages.at(-1), { type: "selection", material: null });
});

test("flushSelection probes the active document immediately and settles cleanly on disconnect or drop", async t => {
  const identity: DocumentIdentity = { url: "https://source.example/article", documentKey: "https://source.example/article", tabId: 10, frameId: 0, documentId: "doc", navigationEpoch: 1 };
  const connected = event();
  const injections: any[] = [];
  const quote = await createMaterialSnapshot({
    kind: "selection", source: { ...identity, title: "Title" }, capturedAt: 1, text: "Selected formula 𝒒",
    scope: { kind: "selection", complete: true, description: "selection" },
  });
  const workerApi = {
    runtime: { id: "ours", getURL: (path: string) => "chrome-extension://ours/" + path, onConnect: connected },
    tabs: { get: async () => ({ windowId: 1, active: true }) },
    scripting: { executeScript: async (value: any) => { injections.push(value); return [{ result: true }]; } },
  };
  const page = { identity, origin: "https://source.example", title: "Title", permission: "document" as const, browserPermission: true };
  const coordinator = createSidebarWorker(workerApi as unknown as typeof chrome, {
    info: async () => page, readable: async () => page,
    selection: async () => quote, captureGesture: () => false,
  });
  coordinator.install();

  const windowObj = new EventTarget();
  const docObj = Object.assign(new EventTarget(), { visibilityState: "visible" });
  // Connect bridge client port directly to the worker's onConnect listener.
  const clientApi = {
    windows: { getCurrent: async () => ({ id: 1 }) },
    runtime: {
      connect: ({ name }: { name: string }) => {
        const clientSide = event();
        const workerSide = event();
        const clientDisc = event();
        const workerDisc = event();
        const wPort = {
          name, sender: { id: "ours", url: "chrome-extension://ours/index.html" },
          onMessage: workerSide, onDisconnect: workerDisc,
          postMessage: (value: unknown) => clientSide.emit(value),
          disconnect: () => clientDisc.emit(),
        };
        const cPort = {
          name, onMessage: clientSide, onDisconnect: clientDisc,
          postMessage: (value: unknown) => workerSide.emit(value),
          disconnect: () => workerDisc.emit(),
        };
        connected.emit(wPort);
        return cPort;
      },
    },
  };
  const original = ["window", "document", "chrome"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.assign(globalThis, { window: windowObj, document: docObj, chrome: clientApi });
  t.after(() => { for (const [key, value] of original) {
    if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key);
  } });

  const updates: Array<{ material: MaterialSnapshot | null; error?: string }> = [];
  const watcher = watchSidebarContext("session", (material, error) => updates.push({ material, error }));
  try {
    watcher.setPages([identity], identity);
    await new Promise(r => setTimeout(r, 0));
    // Before document port attaches, flush resolves immediately as unchanged.
    assert.deepEqual(await watcher.flushSelection?.(), { material: null, unchanged: true });

    const docPort = port("page2models-source:" + injections[0].args[1], { id: "ours", url: identity.url, documentId: "doc", frameId: 0, tab: { id: 10, windowId: 1 } });
    connected.emit(docPort);

    // Flush probes the document immediately without waiting for selectionchange debounce.
    const pendingFlush = watcher.flushSelection?.(200);
    const probe = docPort.messages.at(-1);
    assert.equal(probe.type, "selection_probe");
    docPort.onMessage.emit({ type: "selection_probe_result", id: probe.id, hasRange: true });
    const flushed = await pendingFlush;
    assert.equal(flushed?.material?.id, quote.id);
    assert.equal(updates.at(-1)?.material?.id, quote.id);

    // Dropping the tab settles an in-flight flush as unchanged instead of hanging.
    const droppedFlush = watcher.flushSelection?.(500);
    coordinator.invalidateTab(10);
    assert.deepEqual(await droppedFlush, { material: null, unchanged: true });
  } finally { watcher.dispose(); }
});
