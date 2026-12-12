import { snapshotDocumentIdentity, type DocumentIdentity, type MaterialSnapshot } from "../materials/types";
import { cachedFavicon, isTrustedPageSender, sameDocument, type PageInfo } from "./policy";
import { installSidebarDocument, type CropBox, type Viewport } from "./sidebar-document";
import type { SidebarScreenshot } from "./sidebar-bridge";

interface PageAccess {
  info(identity: DocumentIdentity): Promise<PageInfo>;
  readable(identity: DocumentIdentity, active?: boolean): Promise<PageInfo>;
  selection(identity: DocumentIdentity): Promise<MaterialSnapshot>;
  captureGesture(identity: DocumentIdentity): boolean;
}
interface DocumentLink {
  identity: DocumentIdentity;
  token: string;
  mark: boolean;
  observe: boolean;
  selectionRevision: number;
  port?: chrome.runtime.Port;
}
interface Crop {
  id: string;
  link: DocumentLink;
  page: PageInfo;
  viewport?: Viewport;
  bitmap?: ImageBitmap;
  capturedAt: number;
  revision: number;
}
interface Panel {
  port: chrome.runtime.Port;
  closed: boolean;
  windowId?: number;
  current?: DocumentIdentity;
  pages: DocumentIdentity[];
  crop?: Crop;
  revision: number;
  links: Map<number, DocumentLink>;
  flushes: Map<string, DocumentLink>;
}

/** Validate viewport coordinates from the isolated document before using privileged pixels. */
export function cropPixels(rect: CropBox, viewport: Viewport, width: number, height: number) {
  if (!viewport || !rect || ![viewport.width, viewport.height, width, height].every(n => Number.isFinite(n) && n > 0) ||
    ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.x < 0 || rect.y < 0 ||
    rect.width < 4 || rect.height < 4 || rect.x + rect.width > viewport.width + 0.01 || rect.y + rect.height > viewport.height + 0.01 ||
    viewport.scale !== 1 || viewport.left !== 0 || viewport.top !== 0) throw new Error("page_capture_view_changed");
  const x = Math.round(rect.x * width / viewport.width), y = Math.round(rect.y * height / viewport.height);
  const right = Math.round((rect.x + rect.width) * width / viewport.width);
  const bottom = Math.round((rect.y + rect.height) * height / viewport.height);
  if (right <= x || bottom <= y) throw new Error("page_capture_view_changed");
  return { x, y, width: right - x, height: bottom - y };
}
function sameViewport(a: Viewport, b: Viewport | undefined) {
  return !!b && a.width === b.width && a.height === b.height && a.scrollX === b.scrollX && a.scrollY === b.scrollY &&
    a.scale === b.scale && a.left === b.left && a.top === b.top;
}

export function createSidebarWorker(api: typeof chrome, access: PageAccess) {
  const panels = new Map<number, Panel>();
  const send = (port: chrome.runtime.Port | undefined, value: object) => { try { port?.postMessage(value); } catch { /* closed */ } };
  const safeError = (error: unknown) => error instanceof Error && /^page_[a-z_]+$/.test(error.message) ? error.message : "page_read_failed";
  const liveSelectionErrors = new Set([
    "selection_unsupported", "selection_changed",
    "page_budget_exceeded", "page_node_budget_exceeded", "page_read_failed",
  ]);
  const liveSelectionError = (error: unknown) =>
    error instanceof Error && liveSelectionErrors.has(error.message) ? error.message : undefined;

  function cancelFlushes(owner: Panel, link?: DocumentLink) {
    for (const [id, target] of owner.flushes) {
      if (link && target !== link) continue;
      owner.flushes.delete(id);
      if (!owner.closed) send(owner.port, { type: "selection_flushed", id, unchanged: true });
    }
  }
  function stopCrop(owner: Panel, value?: SidebarScreenshot, code?: string) {
    const crop = owner.crop;
    if (!crop) return;
    owner.crop = undefined;
    crop.revision++;
    crop.bitmap?.close();
    send(crop.link.port, { type: "crop_cancel", id: crop.id });
    send(owner.port, code ? { type: "error", id: crop.id, code } : { type: "crop_done", id: crop.id, shot: value });
  }
  function drop(owner: Panel, link: DocumentLink) {
    if (owner.links.get(link.identity.tabId) !== link) return;
    owner.links.delete(link.identity.tabId);
    cancelFlushes(owner, link);
    if (owner.crop?.link === link) stopCrop(owner, undefined, "page_document_changed");
    if (link.observe) send(owner.port, { type: "selection", material: null });
    send(link.port, { type: "close" });
    link.port?.disconnect();
  }
  function close(owner: Panel) {
    if (owner.closed) return;
    owner.closed = true;
    if (owner.windowId !== undefined && panels.get(owner.windowId) === owner) panels.delete(owner.windowId);
    owner.revision++;
    owner.flushes.clear();
    stopCrop(owner);
    for (const link of owner.links.values()) drop(owner, link);
  }
  function refreshLink(link: DocumentLink) { send(link.port, { type: "sync", mark: link.mark, observe: link.observe }); }

  async function sendFavicon(owner: Panel, link: DocumentLink, revision: number) {
    let image: string | undefined;
    try {
      const response = await fetch(cachedFavicon(api.runtime, link.identity.url), { cache: "no-store" });
      if (response.ok) {
        const blob = await response.blob();
        if (blob.type === "image/png" && blob.size <= 64_000) {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          image = "data:image/png;base64," + btoa(String.fromCharCode(...bytes));
        }
      }
    } catch { /* missing cache entry uses the page-local fallback */ }
    if (!owner.closed && owner.links.get(link.identity.tabId) === link && link.mark) send(link.port, { type: "favicon", image, revision });
  }

  async function reconcile(owner: Panel) {
    const revision = ++owner.revision;
    const wanted = new Map(owner.pages.map(identity => [identity.tabId, identity]));
    if (owner.current) wanted.set(owner.current.tabId, owner.current);
    for (const link of owner.links.values()) {
      const next = wanted.get(link.identity.tabId);
      if (!next || !sameDocument(next, link.identity)) drop(owner, link);
    }
    await Promise.all([...wanted.values()].map(async identity => {
      const active = () => !owner.closed && owner.revision === revision;
      try {
        const page = await access.info(identity);
        const tab = await api.tabs.get(identity.tabId);
        if (!active()) return;
        if (tab.windowId !== owner.windowId || !page.browserPermission || page.permission === "required") {
          const old = owner.links.get(identity.tabId);
          if (old) drop(owner, old);
          return;
        }
        const mark = owner.pages.some(item => sameDocument(item, identity));
        const observe = !!owner.current && sameDocument(owner.current, identity) && tab.active;
        let link = owner.links.get(identity.tabId);
        if (link) {
          if (link.mark !== mark || link.observe !== observe) {
            if (link.observe && !observe) {
              link.selectionRevision++;
              cancelFlushes(owner, link);
              send(owner.port, { type: "selection", material: null });
            }
            link.mark = mark;
            link.observe = observe;
            refreshLink(link);
          }
          return;
        }
        link = { token: crypto.randomUUID(), identity, mark, observe, selectionRevision: 0 };
        owner.links.set(identity.tabId, link);
        const results = await api.scripting.executeScript({
          target: { tabId: identity.tabId, documentIds: [identity.documentId] },
          world: "ISOLATED", func: installSidebarDocument, args: [identity, link.token],
        });
        if (!results[0]?.result && owner.links.get(identity.tabId) === link) drop(owner, link);
      } catch {
        const old = owner.links.get(identity.tabId);
        if (active() && old && sameDocument(old.identity, identity)) drop(owner, old);
      }
    }));
  }

  async function sampleSelection(owner: Panel, link: DocumentLink, hasRange: boolean): Promise<{ material: MaterialSnapshot | null; error?: string; stale?: boolean }> {
    const revision = ++link.selectionRevision;
    const current = () => !owner.closed && owner.links.get(link.identity.tabId) === link &&
      link.observe && revision === link.selectionRevision;
    if (!current()) return { material: null, stale: true };
    if (!hasRange) {
      send(owner.port, { type: "selection", material: null });
      return { material: null };
    }
    try {
      await access.readable(link.identity, true);
      const material = await access.selection(link.identity);
      await access.readable(link.identity, true);
      if (!current()) return { material: null, stale: true };
      send(owner.port, { type: "selection", material });
      return { material };
    } catch (error) {
      if (!current()) return { material: null, stale: true };
      const code = liveSelectionError(error);
      send(owner.port, code ? { type: "selection", material: null, error: code } : { type: "selection", material: null });
      return { material: null, ...(code ? { error: code } : {}) };
    }
  }

  async function verifiedCrop(owner: Panel, crop: Crop) {
    if (owner.crop !== crop || owner.closed || !access.captureGesture(crop.link.identity)) throw new Error("page_capture_gesture_required");
    await access.readable(crop.link.identity, true);
    const [active] = await api.tabs.query({ windowId: owner.windowId, active: true });
    if (owner.crop !== crop || active?.id !== crop.link.identity.tabId) throw new Error("page_document_changed");
  }
  async function startCrop(owner: Panel, raw: unknown, id: string) {
    const identity = snapshotDocumentIdentity(raw as DocumentIdentity);
    if (!owner.current || !sameDocument(identity, owner.current)) throw new Error("page_document_changed");
    if (!access.captureGesture(identity)) throw new Error("page_capture_gesture_required");
    const page = await access.readable(identity, true);
    // Granting a new page and the panel metadata refresh can finish in either order.
    if (!owner.links.get(identity.tabId)?.port) await reconcile(owner);
    const deadline = Date.now() + 2500;
    while (!owner.closed && !owner.links.get(identity.tabId)?.port && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const link = owner.links.get(identity.tabId);
    if (!link?.port || !sameDocument(link.identity, identity) || owner.closed ||
        !owner.current || !sameDocument(owner.current, identity)) {
      throw new Error("page_document_changed");
    }
    stopCrop(owner);
    owner.crop = { id, link, page, capturedAt: Date.now(), revision: 0 };
    send(link.port, { type: "viewport", id });
  }
  async function captureViewport(owner: Panel, crop: Crop, viewport: Viewport) {
    if (!viewport || viewport.scale !== 1 || viewport.left !== 0 || viewport.top !== 0) throw new Error("page_capture_view_changed");
    if (crop.viewport) {
      if (!sameViewport(crop.viewport, viewport)) throw new Error("page_capture_view_changed");
      send(crop.link.port, { type: "crop_start", id: crop.id });
      return;
    }
    crop.viewport = viewport;
    await verifiedCrop(owner, crop);
    const url = await api.tabs.captureVisibleTab(owner.windowId!, { format: "png" }).catch(() => {
      throw new Error("page_capture_gesture_required");
    });
    await verifiedCrop(owner, crop);
    // The original image never leaves this service worker. Only a confirmed region is encoded.
    if (!url.startsWith("data:image/png;base64,")) throw new Error("page_read_failed");
    const bytes = Uint8Array.from(atob(url.slice("data:image/png;base64,".length)), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    if (owner.crop !== crop) {
      bitmap.close();
      return;
    }
    crop.bitmap = bitmap;
    send(crop.link.port, { type: "viewport", id: crop.id });
  }
  async function cropRegion(owner: Panel, crop: Crop, rect: CropBox, viewport: Viewport, final: boolean) {
    const revision = ++crop.revision;
    const bitmap = crop.bitmap;
    if (!bitmap || !crop.viewport || !sameViewport(crop.viewport, viewport)) throw new Error("page_capture_view_changed");
    await verifiedCrop(owner, crop);
    if (revision !== crop.revision) return;
    const pixels = cropPixels(rect, viewport, bitmap.width, bitmap.height);
    const ratio = Math.min(1, 2048 / Math.max(pixels.width, pixels.height));
    const width = Math.max(1, Math.round(pixels.width * ratio)), height = Math.max(1, Math.round(pixels.height * ratio));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("page_read_failed");
    ctx.drawImage(bitmap, pixels.x, pixels.y, pixels.width, pixels.height, 0, 0, width, height);
    let blob = await canvas.convertToBlob({ type: "image/png" });
    if (blob.size > 8 * 1024 * 1024) blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.92 });
    if (blob.size > 8 * 1024 * 1024) throw new Error("page_capture_too_large");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let start = 0; start < bytes.length; start += 8192) binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
    const shot: SidebarScreenshot = {
      width, height, capturedAt: crop.capturedAt, source: { ...crop.link.identity, title: crop.page.title },
      dataUrl: "data:" + blob.type + ";base64," + btoa(binary),
    };
    await verifiedCrop(owner, crop);
    if (revision !== crop.revision || owner.crop !== crop) return;
    if (final) stopCrop(owner, shot); else send(owner.port, { type: "crop_preview", id: crop.id, shot });
  }

  function sourcePort(port: chrome.runtime.Port, token: string) {
    const sender = port.sender;
    const owner = sender?.tab?.windowId === undefined ? undefined : panels.get(sender.tab.windowId);
    const link = sender?.tab?.id === undefined ? undefined : owner?.links.get(sender.tab.id);
    if (!owner || !link || link.token !== token || sender?.id !== api.runtime.id || sender.frameId !== 0 ||
      sender.documentId !== link.identity.documentId || sender.url !== link.identity.url || sender.tab?.windowId !== owner.windowId) {
      port.disconnect();
      return;
    }
    link.port = port;
    refreshLink(link);
    port.onDisconnect.addListener(() => { if (owner.links.get(link.identity.tabId) === link) drop(owner, link); });
    port.onMessage.addListener(message => {
      if (owner.closed || owner.links.get(link.identity.tabId) !== link) return;
      if (message.type === "favicon_request" && link.mark && Number.isSafeInteger(message.revision)) {
        void sendFavicon(owner, link, message.revision);
        return;
      }
      if (message.type === "selection") {
        void sampleSelection(owner, link, message.hasRange === true);
        return;
      }
      if (message.type === "selection_probe_result" && typeof message.id === "string") {
        if (owner.flushes.get(message.id) !== link) return;
        owner.flushes.delete(message.id);
        if (message.unchanged === true || !link.observe) {
          send(owner.port, { type: "selection_flushed", id: message.id, unchanged: true });
          return;
        }
        void sampleSelection(owner, link, message.hasRange === true).then(result => {
          if (owner.closed) return;
          if (result.stale) send(owner.port, { type: "selection_flushed", id: message.id, unchanged: true });
          else send(owner.port, { type: "selection_flushed", id: message.id, material: result.material, ...(result.error ? { error: result.error } : {}) });
        });
        return;
      }
      const crop = owner.crop;
      if (!crop || crop.link !== link || crop.id !== message.id) return;
      let work: Promise<void>;
      if (message.type === "viewport") work = captureViewport(owner, crop, message.viewport);
      else if (message.type === "crop_preview" || message.type === "crop_end") {
        if (!message.rect) {
          stopCrop(owner);
          return;
        }
        work = cropRegion(owner, crop, message.rect, message.viewport, message.type === "crop_end");
      } else return;
      void work.catch(error => { if (owner.crop === crop) stopCrop(owner, undefined, safeError(error)); });
    });
  }

  function install() {
    api.runtime.onConnect?.addListener(port => {
      if (port.name.startsWith("page2models-source:")) {
        sourcePort(port, port.name.slice("page2models-source:".length));
        return;
      }
      if (port.name !== "page2models-sidebar") return;
      if (!port.sender || !isTrustedPageSender(port.sender, api.runtime.id, api.runtime.getURL("index.html"))) {
        port.disconnect();
        return;
      }
      const owner: Panel = { port, closed: false, pages: [], links: new Map(), flushes: new Map(), revision: 0 };
      port.onDisconnect.addListener(() => close(owner));
      port.onMessage.addListener(message => {
        if (owner.closed) return;
        if (message.type === "sync") {
          if (!Number.isSafeInteger(message.windowId) || message.windowId < 0 || (owner.windowId !== undefined && owner.windowId !== message.windowId) ||
              !Array.isArray(message.pages) || message.pages.length > 100) return;
          try {
            const next = message.current ? snapshotDocumentIdentity(message.current) : undefined;
            const pages = message.pages.map(snapshotDocumentIdentity);
            const previous = panels.get(message.windowId);
            if (previous && previous !== owner) {
              close(previous);
              send(previous.port, { type: "panel_replaced" });
              previous.port.disconnect();
            }
            if (owner.crop && (!next || !sameDocument(next, owner.crop.link.identity))) stopCrop(owner, undefined, "page_document_changed");
            owner.windowId = message.windowId;
            panels.set(message.windowId, owner);
            owner.current = next;
            owner.pages = pages;
            send(port, { type: "ready" });
            void reconcile(owner);
          } catch { /* invalid request */ }
        }
        if (message.type === "selection_flush" && typeof message.id === "string" && message.id.length <= 200) {
          const link = owner.current ? owner.links.get(owner.current.tabId) : undefined;
          if (!link || !link.observe || !link.port || !sameDocument(link.identity, owner.current!) || owner.flushes.size >= 16) {
            send(port, { type: "selection_flushed", id: message.id, unchanged: true });
            return;
          }
          owner.flushes.set(message.id, link);
          send(link.port, { type: "selection_probe", id: message.id });
          return;
        }
        if (message.type === "crop_start" && typeof message.id === "string") {
          void startCrop(owner, message.identity, message.id).catch(error => {
            send(port, { type: "error", id: message.id, code: safeError(error) });
          });
        }
        if (message.type === "crop_finish" && owner.crop?.id === message.id) {
          send(owner.crop?.link.port, { type: "crop_finish", id: message.id });
        }
      });
    });
  }
  function invalidateTab(tabId: number) {
    for (const panel of panels.values()) {
      const link = panel.links.get(tabId);
      if (link || panel.current?.tabId === tabId || panel.pages.some(page => page.tabId === tabId)) panel.revision++;
      if (link) drop(panel, link);
    }
  }
  function invalidateOrigins(matches: (origin: string) => boolean) {
    for (const panel of panels.values()) for (const link of panel.links.values()) {
      if (matches(new URL(link.identity.url).origin)) { panel.revision++; drop(panel, link); }
    }
  }
  function activation(windowId?: number, tabId?: number) {
    for (const panel of panels.values()) {
      if (windowId !== undefined && windowId !== panel.windowId) continue;
      if (panel.crop && (tabId === undefined || tabId !== panel.crop.link.identity.tabId)) stopCrop(panel, undefined, "page_document_changed");
      for (const link of panel.links.values()) if (link.observe && link.identity.tabId !== tabId) {
        link.observe = false;
        link.selectionRevision++;
        cancelFlushes(panel, link);
        refreshLink(link);
        send(panel.port, { type: "selection", material: null });
      }
    }
  }
  return { install, invalidateTab, invalidateOrigins, activation };
}
