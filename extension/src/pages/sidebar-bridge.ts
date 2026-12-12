import { ExecutionError } from "../execution/types";
import type { DocumentIdentity, MaterialSnapshot } from "../materials/types";
import { permissionPattern, type PageInfo } from "./policy";
import type { CaptureDisclosure } from "./send-consent";
import { pageRequest } from "./bridge";

export interface SidebarScreenshot {
  dataUrl: string;
  width: number;
  height: number;
  capturedAt: number;
  source: DocumentIdentity & { title: string };
}
interface PendingScreenshot {
  id: string;
  resolve(value: SidebarScreenshot | null): void;
  reject(error: Error): void;
  preview?: (value: SidebarScreenshot) => void;
}

export interface FlushedSelection {
  material: MaterialSnapshot | null;
  error?: string;
  unchanged?: boolean;
}
export interface SidebarContext {
  setPages(pages: DocumentIdentity[], current: DocumentIdentity | null): void;
  flushSelection?(timeoutMs?: number): Promise<FlushedSelection | null>;
  captureScreenshot(page: PageInfo, onPreview?: (shot: SidebarScreenshot) => void): Promise<SidebarScreenshot | null>;
  finishScreenshot(): void;
  dispose(): void;
}

export async function listPageTabs(): Promise<PageInfo[]> {
  const window = await chrome.windows.getCurrent();
  return pageRequest("list_tabs", { windowId: window.id });
}
/** Request missing origins together while the confirmation click still carries user activation. */
export async function authorizeSelectedPages(pages: PageInfo[], apiHostPattern?: string): Promise<void> {
  const origins = [...new Set(pages.filter(page => !page.browserPermission).map(page => permissionPattern(page.origin)))];
  if (apiHostPattern && !origins.includes(apiHostPattern)) origins.push(apiHostPattern);
  let added: string[] = [];
  if (origins.length) {
    const already = Promise.all(origins.map(origin => chrome.permissions.contains({ origins: [origin] })));
    const granted = await chrome.permissions.request({ origins }).catch(() => false);
    if (!granted) throw new ExecutionError(apiHostPattern ? "api_permission_required" : "page_permission_denied");
    const existing = await already;
    added = origins.filter((origin, index) => origin !== apiHostPattern && !existing[index]);
  }
  const results = await Promise.allSettled(pages.filter(page => !page.browserPermission || page.permission === "required").map(page => pageRequest("grant_selected", {
    identity: page.identity, addedBrowserPermission: added.includes(permissionPattern(page.origin)),
  })));
  const failed = results.find(result => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}
export function captureSelectedPage(identity: DocumentIdentity, disclosure: CaptureDisclosure): Promise<MaterialSnapshot> {
  return pageRequest("capture_selected", { identity, disclosure });
}
export async function reopenSelectedPage(identity: DocumentIdentity): Promise<PageInfo> {
  const window = await chrome.windows.getCurrent();
  return pageRequest("reopen_page", { identity, windowId: window.id });
}

/** A panel lifetime keeps transient selection and crop events scoped to the owning chat. */
export function watchSidebarContext(sessionId: string, onSelection: (value: MaterialSnapshot | null, error?: string) => void): SidebarContext {
  let disposed = false;
  let replaced = false;
  let workerReady = false;
  let port: chrome.runtime.Port | undefined;
  let windowId: number | undefined;
  let pages: DocumentIdentity[] = [];
  let current: DocumentIdentity | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let shot: PendingScreenshot | undefined;
  const flushes = new Map<string, { resolve(value: FlushedSelection | null): void; timer: ReturnType<typeof setTimeout> }>();
  const clearFlushes = () => {
    for (const [id, pending] of flushes) {
      flushes.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
  };
  const sync = () => { if (windowId !== undefined) port?.postMessage({ type: "sync", sessionId, windowId, pages, current }); };
  function connect() {
    if (disposed || windowId === undefined) return;
    const live = chrome.runtime.connect({ name: "page2models-sidebar" });
    port = live;
    workerReady = false;
    live.onMessage.addListener(event => {
      if (port !== live || disposed) return;
      if (event.type === "ready") workerReady = true;
      if (event.type === "panel_replaced") replaced = true;
      if (event.type === "selection") onSelection(event.material ?? null, typeof event.error === "string" ? event.error : undefined);
      if (event.type === "selection_flushed" && typeof event.id === "string") {
        const pending = flushes.get(event.id);
        if (pending) {
          flushes.delete(event.id);
          clearTimeout(pending.timer);
          pending.resolve(event.unchanged === true
            ? { material: null, unchanged: true }
            : { material: event.material ?? null, ...(typeof event.error === "string" ? { error: event.error } : {}) });
        }
        return;
      }
      if (!shot || event.id !== shot.id) return;
      if (event.type === "crop_preview") shot.preview?.(event.shot);
      else if (event.type === "crop_done") {
        const pending = shot;
        shot = undefined;
        pending.resolve(event.shot ?? null);
      }
      else if (event.type === "error") {
        const pending = shot;
        shot = undefined;
        pending.reject(new ExecutionError(event.code));
      }
    });
    live.onDisconnect.addListener(() => {
      if (port !== live) return;
      port = undefined;
      workerReady = false;
      clearFlushes();
      if (shot) {
        shot.reject(new ExecutionError("page_bridge_unavailable"));
        shot = undefined;
      }
      if (!disposed) {
        onSelection(null);
        if (!replaced) retry = setTimeout(connect, 300);
      }
    });
    sync();
  }
  // A hidden panel displaced by a sibling in its window must wait until it is shown again.
  function resume() {
    if (!replaced || port || document.visibilityState === "hidden") return;
    replaced = false;
    connect();
  }
  window.addEventListener("focus", resume);
  document.addEventListener("visibilitychange", resume);
  void chrome.windows.getCurrent().then(window => {
    windowId = window.id;
    connect();
  }).catch(() => { });
  const heartbeat = setInterval(() => port?.postMessage({ type: "alive" }), 20_000);
  return {
    setPages(next, active) {
      pages = next;
      current = active;
      sync();
    },
    flushSelection(timeoutMs = 350) {
      if (disposed || !port || !workerReady || !current) return Promise.resolve(null);
      const live = port;
      return new Promise(resolve => {
        const id = crypto.randomUUID();
        const timer = setTimeout(() => {
          if (flushes.delete(id)) resolve(null);
        }, Math.max(0, timeoutMs));
        flushes.set(id, { resolve, timer });
        try {
          live.postMessage({ type: "selection_flush", id });
        } catch {
          if (flushes.delete(id)) {
            clearTimeout(timer);
            resolve(null);
          }
        }
      });
    },
    captureScreenshot(page, preview) {
      if (!port || shot) return Promise.reject(new ExecutionError("page_bridge_unavailable"));
      const live = port;
      return new Promise((resolve, reject) => {
        const id = crypto.randomUUID();
        shot = { id, resolve, reject, preview };
        live.postMessage({ type: "crop_start", id, identity: page.identity });
      });
    },
    finishScreenshot() { if (shot) port?.postMessage({ type: "crop_finish", id: shot.id }); },
    dispose() {
      disposed = true;
      workerReady = false;
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
      clearTimeout(retry);
      clearInterval(heartbeat);
      clearFlushes();
      if (shot) {
        shot.resolve(null);
        shot = undefined;
      }
      port?.disconnect();
      port = undefined;
    },
  };
}
