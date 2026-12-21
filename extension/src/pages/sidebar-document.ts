import type { DocumentIdentity } from "../materials/types";

export interface Viewport { width: number; height: number; scrollX: number; scrollY: number; scale: number; left: number; top: number }
export interface CropBox { x: number; y: number; width: number; height: number }

/** Injected into a single top-frame isolated world. No page code gets the screenshot pixels. */
export function installSidebarDocument(identity: DocumentIdentity, token: string) {
  if (location.href !== identity.url || !["text/html", "application/xhtml+xml"].includes(document.contentType)) return false;
  const local = globalThis as typeof globalThis & { __p2mSidebar?: { token: string; close(): void } };
  if (local.__p2mSidebar?.token === token) return true;
  const port = chrome.runtime.connect({ name: "page2models-source:" + token });
  const lifetime = new AbortController();
  const options = { signal: lifetime.signal };
  let mark: HTMLLinkElement | undefined;
  let marked = false;
  let iconRevision = 0;
  let iconTimer = 0;
  let icons: MutationObserver | undefined;
  let observe = false;
  let timer = 0;
  let endCrop: ((save: boolean) => void) | undefined;
  let cropId: string | undefined;
  let previousFocus: HTMLElement | null = null;
  const viewport = () => ({
    width: innerWidth, height: innerHeight, scrollX, scrollY,
    scale: visualViewport?.scale ?? 1, left: visualViewport?.offsetLeft ?? 0, top: visualViewport?.offsetTop ?? 0
  });
  function post(value: object) {
    try { port.postMessage(value); } catch { close(); }
  }
  function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    clearTimeout(timer);
    endCrop?.(false);
    icons?.disconnect();
    clearTimeout(iconTimer);
    mark?.remove();
    if (local.__p2mSidebar?.token === token) delete local.__p2mSidebar;
    port.disconnect();
  }
  const instance = { token, close };
  port.onDisconnect.addListener(close);
  window.addEventListener("pagehide", close, options);
  function currentHasRange(): boolean {
    const selection = getSelection();
    return !!selection && !selection.isCollapsed && !!selection.rangeCount;
  }
  function sample() {
    if (!observe || endCrop || location.href !== identity.url || document.hidden) return;
    post({ type: "selection", hasRange: currentHasRange() });
  }
  document.addEventListener("selectionchange", () => {
    clearTimeout(timer);
    timer = window.setTimeout(sample, 95);
  }, options);
  function originalIcon() {
    return [...document.querySelectorAll<HTMLLinkElement>('head link[rel~="icon" i]')].filter(link => link !== mark).at(-1)?.href;
  }
  function paintIcon(cached?: string) {
    if (!marked || !document.head) return;
    const original = originalIcon();
    // Data favicons are already present in this document. For all other icons use Chrome's local cache.
    const base = original?.length && original.length < 90_000 && /^data:image\/(?:png|gif|jpeg|webp|svg\+xml)[;,]/i.test(original)
      ? original : cached;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 32 32");
    if (base) {
      const image = document.createElementNS(ns, "image");
      image.setAttribute("href", base);
      image.setAttribute("width", "32");
      image.setAttribute("height", "32");
      svg.append(image);
    } else {
      const glyph = document.createElementNS(ns, "path");
      glyph.setAttribute("d", "M5 2h15l6 6v21H5z M18 3v8h7 M9 16h12 M9 21h8");
      glyph.setAttribute("fill", "#ededed");
      glyph.setAttribute("stroke", "#444");
      glyph.setAttribute("stroke-width", "2");
      svg.append(glyph);
    }
    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", "25");
    dot.setAttribute("cy", "25");
    dot.setAttribute("r", "6");
    dot.setAttribute("fill", "#181818");
    dot.setAttribute("stroke", "white");
    dot.setAttribute("stroke-width", "2.5");
    svg.append(dot);
    mark ??= document.createElement("link");
    mark.rel = "icon";
    mark.type = "image/svg+xml";
    mark.sizes.value = "any";
    const href = "data:image/svg+xml," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
    if (mark.href !== href) mark.href = href;
    if (!mark.isConnected) document.head.append(mark);
  }
  function refreshIcon() {
    const revision = ++iconRevision;
    mark?.remove();
    clearTimeout(iconTimer);
    // Let Chrome register changed site icons before requesting the newest cached bitmap.
    iconTimer = window.setTimeout(() => {
      if (!marked || revision !== iconRevision) return;
      if (originalIcon()?.startsWith("data:image/")) paintIcon(); else post({ type: "favicon_request", revision });
    }, 120);
  }
  function icon(enabled: boolean) {
    if (marked === enabled) return;
    marked = enabled;
    if (!enabled) {
      icons?.disconnect();
      clearTimeout(iconTimer);
      mark?.remove();
      return;
    }
    const siteIcon = (node: Node) => node instanceof HTMLLinkElement && node !== mark && node.relList.contains("icon");
    icons = new MutationObserver(records => {
      const changed = records.some(record => {
        if (record.type === "childList") return [...record.addedNodes, ...record.removedNodes].some(siteIcon);
        if (record.target === mark) return false;
        return siteIcon(record.target) || record.attributeName === "rel" && record.oldValue?.split(/\s+/).includes("icon");
      });
      if (changed) refreshIcon();
    });
    if (document.head) icons.observe(document.head, {
      childList: true, subtree: true, attributes: true, attributeOldValue: true,
      attributeFilter: ["href", "rel", "sizes", "media"],
    });
    refreshIcon();
  }
  function startCrop(id: string) {
    endCrop?.(false);
    cropId = id;
    const startViewport = viewport();
    const host = document.createElement("div");
    host.setAttribute("data-page2models-overlay", "");
    host.style.cssText = [
      "all:initial!important", "position:fixed!important", "inset:0!important",
      "display:block!important", "z-index:2147483647!important", "pointer-events:auto!important",
    ].join(";");
    const shadow = host.attachShadow({ mode: "closed" });
    const sheet = document.createElement("style");
    sheet.textContent = `
      :host { color-scheme: light }
      .surface {
        position: absolute; inset: 0; overflow: hidden; cursor: crosshair; touch-action: none;
        user-select: none; outline: none; font: 13px/1.4 system-ui,sans-serif;
      }
      .surface.empty { background: #0003 }
      .box {
        position: absolute; box-sizing: border-box; outline: 2px solid white;
        box-shadow: 0 0 0 3px #111, 0 0 0 9999px #0006; cursor: move;
      }
      .box[hidden] { display: none }
      .handle {
        position: absolute; width: 12px; height: 12px; border-radius: 3px; background: white;
        border: 2px solid #181818; box-sizing: border-box; transform: translate(-50%, -50%);
        box-shadow: 0 0 0 1px white, 0 1px 4px #0004;
      }
      .toolbar {
        position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); display: flex;
        align-items: center; gap: 10px; background: #181818ed; color: white; border-radius: 24px;
        padding: 6px 9px 6px 14px; border: 1px solid #fff4; white-space: nowrap; cursor: default;
        box-shadow: inset 0 1px 1px #fff2, 0 4px 18px #0005; backdrop-filter: blur(18px);
      }
      @media (prefers-reduced-transparency: reduce) {
        .toolbar { background: #181818; backdrop-filter: none }
      }
      button { font: inherit; cursor: pointer; border: 0; border-radius: 14px; padding: 5px 10px; color: white; background: #494949 }
      button:first-of-type { background: white; color: #161616; font-weight: 550 }
      button:focus-visible { outline: 2px solid white; outline-offset: 2px }
      button:disabled { opacity: .45 }
      .surface { animation: overlay-in 140ms ease-out }
      .toolbar { animation: toolbar-in 240ms cubic-bezier(.22,1.16,.36,1) }
      .handle, button { transition: transform 140ms ease-out, background-color 140ms }
      .handle:hover { transform: translate(-50%, -50%) scale(1.15); background: #e5e5e5 }
      button:enabled:hover { transform: scale(1.04) }
      button:enabled:active { transform: scale(.97) }
      @keyframes overlay-in { from { opacity: 0 } }
      @keyframes toolbar-in { from { opacity: 0; translate: 0 7px } }
      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after { animation: none !important; transition: none !important }
      }
    `;
    const surface = document.createElement("div");
    surface.className = "surface empty";
    surface.tabIndex = 0;
    surface.setAttribute("role", "dialog");
    surface.setAttribute("aria-label", "Capture area");
    const box = document.createElement("div");
    box.className = "box";
    box.hidden = true;
    for (const side of ["nw", "n", "ne", "e", "se", "s", "sw", "w"]) {
      const handle = document.createElement("i");
      handle.className = "handle";
      handle.dataset.side = side;
      handle.style.left = side.includes("w") ? "0" : side.includes("e") ? "100%" : "50%";
      handle.style.top = side.includes("n") ? "0" : side.includes("s") ? "100%" : "50%";
      handle.style.cursor = side + "-resize";
      box.append(handle);
    }
    const bar = document.createElement("div");
    bar.className = "toolbar";
    const hint = document.createElement("span");
    hint.textContent = "Drag to select an area";
    const done = document.createElement("button");
    done.textContent = "Done";
    done.disabled = true;
    const cancel = document.createElement("button");
    cancel.textContent = "Cancel";
    bar.append(hint, done, cancel);
    surface.append(box, bar);
    shadow.append(sheet, surface);
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.documentElement.append(host);
    surface.focus({ preventScroll: true });
    const control = new AbortController();
    let rect: CropBox | undefined;
    let lastPreview = 0;
    let drag: { id: number; x: number; y: number; kind: string; original?: CropBox } | undefined;
    const clamp = (value: number, limit: number) => Math.max(0, Math.min(value, limit));
    const valid = () => !!rect && rect.width >= 4 && rect.height >= 4;
    function finish(save: boolean) {
      if (control.signal.aborted) return;
      control.abort();
      host.remove();
      endCrop = undefined;
      cropId = undefined;
      if (document.hasFocus()) previousFocus?.focus({ preventScroll: true });
      post({ type: "crop_end", id, rect: save && valid() ? rect : null, viewport: startViewport });
    }
    endCrop = finish;
    done.onclick = event => { if (event.isTrusted) finish(true); };
    cancel.onclick = event => { if (event.isTrusted) finish(false); };
    window.addEventListener("resize", () => finish(false), { signal: control.signal });
    window.addEventListener("scroll", () => finish(false), { signal: control.signal });
    visualViewport?.addEventListener("resize", () => finish(false), { signal: control.signal });
    visualViewport?.addEventListener("scroll", () => finish(false), { signal: control.signal });
    surface.addEventListener("wheel", event => event.preventDefault(), { passive: false });
    surface.addEventListener("keydown", event => {
      if (!event.isTrusted) return;
      if (event.key === "Escape" || event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        finish(true);
      }
    });
    surface.addEventListener("pointerdown", event => {
      if (!event.isTrusted || event.button !== 0 || drag || bar.contains(event.target as Node)) return;
      const target = event.target as HTMLElement;
      drag = {
        id: event.pointerId, x: event.clientX, y: event.clientY,
        kind: target.dataset.side ?? (target === box ? "move" : "new"), original: rect,
      };
      surface.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    surface.addEventListener("pointermove", event => {
      if (!drag || drag.id !== event.pointerId || !event.isTrusted) return;
      const x = clamp(event.clientX, innerWidth), y = clamp(event.clientY, innerHeight);
      const { original, kind } = drag;
      if (!original || kind === "new") {
        rect = { x: Math.min(drag.x, x), y: Math.min(drag.y, y), width: Math.abs(drag.x - x), height: Math.abs(drag.y - y) };
      } else if (kind === "move") {
        rect = {
          ...original,
          x: clamp(original.x + x - drag.x, innerWidth - original.width),
          y: clamp(original.y + y - drag.y, innerHeight - original.height),
        };
      } else {
        let left = original.x, right = left + original.width, top = original.y, bottom = top + original.height;
        if (kind.includes("w")) left = Math.min(x, right - 4);
        if (kind.includes("e")) right = Math.max(x, left + 4);
        if (kind.includes("n")) top = Math.min(y, bottom - 4);
        if (kind.includes("s")) bottom = Math.max(y, top + 4);
        rect = { x: left, y: top, width: right - left, height: bottom - top };
      }
      box.hidden = false;
      surface.classList.remove("empty");
      Object.assign(box.style, { left: rect.x + "px", top: rect.y + "px", width: rect.width + "px", height: rect.height + "px" });
      done.disabled = !valid();
      if (kind !== "new" && valid() && performance.now() - lastPreview >= 120) {
        lastPreview = performance.now();
        post({ type: "crop_preview", id, rect, viewport: startViewport });
      }
    });
    surface.addEventListener("pointerup", event => {
      if (!event.isTrusted || !drag || drag.id !== event.pointerId) return;
      drag = undefined;
      if (valid()) {
        hint.textContent = "Drag to move or resize";
        post({ type: "crop_preview", id, rect, viewport: startViewport });
      }
    });
    surface.addEventListener("pointercancel", () => finish(false));
  }
  port.onMessage.addListener(message => {
    if (message.type === "close") close();
    else if (message.type === "favicon" && iconRevision === message.revision) paintIcon(message.image);
    else if (message.type === "sync") {
      // Only a worker-accepted connection may replace a newer chat's document listener.
      if (local.__p2mSidebar !== instance) {
        local.__p2mSidebar?.close();
        local.__p2mSidebar = instance;
      }
      icon(message.mark === true);
      const next = message.observe === true;
      if (observe !== next) {
        observe = next;
        if (observe) sample();
      }
    } else if (message.type === "selection_probe" && typeof message.id === "string") {
      clearTimeout(timer);
      if (!observe || endCrop || location.href !== identity.url || document.hidden) {
        post({ type: "selection_probe_result", id: message.id, unchanged: true });
      } else {
        post({ type: "selection_probe_result", id: message.id, hasRange: currentHasRange() });
      }
    } else if (message.type === "viewport") post({ type: "viewport", id: message.id, viewport: viewport() });
    else if (message.type === "crop_start") startCrop(message.id);
    else if (message.type === "crop_finish" && cropId === message.id) endCrop?.(true);
    else if (message.type === "crop_cancel" && cropId === message.id) endCrop?.(false);
  });
  return true;
}
