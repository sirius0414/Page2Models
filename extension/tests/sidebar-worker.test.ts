import assert from "node:assert/strict";
import test from "node:test";
import { cropPixels, createSidebarWorker } from "../src/pages/sidebar-worker";
import type { DocumentIdentity } from "../src/materials/types";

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
