/** Minimal event bus lets tests inject browser lifecycle events in a controlled order. */
function event() {
  const listeners: ((...args: any[]) => any)[] = [];
  return { addListener: (fn: (...args: any[]) => any) => listeners.push(fn), removeListener: (fn: (...args: any[]) => any) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }, emit: (...args: any[]) => listeners.map(fn => fn(...args)), listeners };
}
export const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let harnessSequence = 0;
/** Create isolated browser/storage doubles and load a fresh worker module per scenario. */
export async function harness(seed: { session?: Record<string, any>; local?: Record<string, any>; origins?: string[]; selectionText?: string; selectionHint?: string; denyHostRequest?: boolean; noSessionStorage?: boolean } = {}) {
  const session: Record<string, any> = structuredClone(seed.session ?? {});
  const local: Record<string, any> = structuredClone(seed.local ?? {});
  const origins = new Set<string>(seed.origins);
  const permissionRequests: string[][] = [];
  const frames = new Map<number, { url: string; documentId: string; documentLifecycle: string }>([[1, { url: "https://private.example/doc-a", documentId: "doc-a", documentLifecycle: "active" }]]);
  const tabs = new Map<number, any>([[1, { id: 1, active: true, url: "https://private.example/doc-a", title: "A", status: "complete", windowId: 1 }]]);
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
  const storage = (data: Record<string, any>) => ({
    remove: async (key: string) => { delete data[key]; },
    setAccessLevel: async () => {},
    get: async (keys: string | string[], callback?: (values: Record<string, unknown>) => void) => {
      const result = Object.fromEntries([keys].flat().map(key => [key, structuredClone(data[key])]));
      if (callback) queueMicrotask(() => callback(result));
      return result;
    },
    set: async (input: Record<string, any>) => { Object.assign(data, structuredClone(input)); },
  });
  const api = {
    runtime: { id: "extension-test", connect: () => ({ onMessage: event(), onDisconnect: event(), postMessage() {}, disconnect() {} }), getURL: (path: string) => `chrome-extension://extension-test/${path}`, onMessage, onInstalled: event(), onStartup: event(), sendMessage: async (message: Record<string, unknown>) => {
      if (message.channel !== "page2models.pages" && message.channel !== "page2models.execution") { onMessage.emit(message, { id: "extension-test" }); return; }
      try { return { ok: true, value: await request(String(message.type), message) }; }
      catch (error) { return { ok: false, error: (error as Error).message }; }
    } },
    storage: { session: storage(session), local: storage(local) },
    permissions, webNavigation: nav,
    tabs: { get: async (id: number) => { if (!tabs.has(id)) throw new Error("no tab"); return tabs.get(id); }, query: async (query: { active?: boolean }) => query.active ? [tabs.get(active)] : [...tabs.values()], update: async (id: number) => { active = id; return tabs.get(id); }, create: async ({ url }: { url: string }) => ({ id: 99, url }), onRemoved: event(), onUpdated: event(), onActivated: event() },
    windows: { getCurrent: async () => ({ id: 1 }), update: async () => {}, onFocusChanged: event() },
    sidePanel: { open: async (_options: chrome.sidePanel.OpenOptions) => {}, setOptions: async (_options: chrome.sidePanel.PanelOptions) => {},
      setPanelBehavior: async (_options: chrome.sidePanel.PanelBehavior) => {} }, action: { onClicked: event() }, commands: { onCommand: event() },
    contextMenus: { onClicked: event(), removeAll: (cb: () => void) => cb(), create: (_: unknown, cb: () => void) => cb() },
    scripting: { executeScript: async ({ target, args }: any) => {
      injectionCalls++;
      const input = args[0];
      const value = input.action === "locate" ? { ok: true, status: "located" } : {
        ok: true, url: frames.get(target.tabId)?.url, title: "A", text: input.mode === "selection" ? seed.selectionText ?? "  selected code" : "Document A body",
        contentHash: "a".repeat(64), scope: { kind: input.mode === "selection" ? "selection" : "main", complete: true, description: "Read main region" },
        ...(input.mode === "selection" ? { anchor: { exact: seed.selectionText ?? "  selected code", prefix: "", suffix: "", start: 0, end: (seed.selectionText ?? "  selected code").length }, ...(seed.selectionHint ? { selectionText: seed.selectionHint } : {}) } : {}),
      };
      if (beforeInjectionReturn) await beforeInjectionReturn();
      return [{ documentId: target.documentIds[0], frameId: 0, result: value }];
    } },
  };
  if (seed.noSessionStorage) Reflect.deleteProperty(api.storage, "session");
  (globalThis as any).chrome = api;
  const { installPageWorker } = await import(`../../src/pages/worker.ts?test=${++harnessSequence}`);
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
  return { api, request, navigate, session, local, origins, permissionRequests, tabs, frames, get injectionCalls() { return injectionCalls; }, setBeforeInjectionReturn(fn: () => Promise<void>) { beforeInjectionReturn = fn; }, setBeforeFrameRead(fn: () => Promise<void>) { beforeFrameRead = fn; }, setActive(id: number) { active = id; for (const tab of tabs.values()) tab.active = tab.id === id; api.tabs.onActivated.emit({ tabId: id, windowId: 1 }); } };
}
