import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { parseHTML } from "linkedom";
import { harness, tick } from "./page-worker";

export async function until(check: () => boolean, description: string) {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await tick();
  assert.ok(check(), description);
}

export async function sidebarFixture(t: TestContext, h: Awaited<ReturnType<typeof harness>>) {
  t.after(async () => { await h.request("dispose", { channel: "page2models.execution" }).catch(() => {}); });
  // Exercise the worker owner on Node versions without native Web Locks.
  if (!globalThis.navigator?.locks) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    let ownerHeld = false;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: {
      async request(name: string, options: { ifAvailable?: boolean } | (() => unknown), callback: (lock: object | null) => unknown) {
        if (typeof options === "function") return options();
        if (!options.ifAvailable) return callback({ name });
        if (ownerHeld) return callback(null);
        ownerHeld = true;
        try { return await callback({ name }); } finally { ownerHeld = false; }
      },
    } } });
    t.after(() => { if (previous) Object.defineProperty(globalThis, "navigator", previous); else Reflect.deleteProperty(globalThis, "navigator"); });
  }
  // Run the shipped React entry point with the real worker and IDB. Only the DOM, Chrome and model I/O are synthetic.
  const bundle = await build({ entryPoints: ["extension/src/app.tsx"], bundle: true, write: false, format: "iife",
    loader: { ".css": "empty" }, define: { "process.env.NODE_ENV": '"production"' } });
  // Pending saves can outlive pagehide. Each panel must keep its own browser globals
  // when the next test creates a new window and replaces the process-wide doubles.
  const launch = new Function("chrome", "window", "document", "indexedDB", bundle.outputFiles[0].text);
  let dialogs = 0, opened = 0;
  const openedPanels: chrome.sidePanel.OpenOptions[] = [];
  h.api.sidePanel.open = async options => { opened++; openedPanels.push(options); };
  async function openPanel(readOnly = false) {
    const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node,
      ResizeObserver: class { observe() {} disconnect() {} }, IntersectionObserver: class { observe() {} disconnect() {} } });
    document.oninput = null;
    let focused: Element | undefined;
    window.HTMLElement.prototype.focus = function() { focused = this; };
    const dialogPrototype = Object.getPrototypeOf(document.createElement("dialog"));
    dialogPrototype.showModal = function(this: Element) { dialogs++; this.setAttribute("open", ""); };
    dialogPrototype.close = function(this: Element) { this.removeAttribute("open"); };
    launch(h.api, window, document, globalThis.indexedDB);
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      window.dispatchEvent(new window.Event("pagehide"));
      // Simulate Chrome destroying the side-panel context and its runtime listeners.
      h.api.runtime.onMessage.listeners.splice(1);
    }
    t.after(close);
    const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent === text && !el.closest("[hidden]"))!;
    const prompt = () => document.querySelector<HTMLTextAreaElement>("#prompt")!;
    const submitted = () => document.querySelector("form.composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    async function fill(text: string) {
      const field = prompt();
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
      field.dispatchEvent(new window.Event("input", { bubbles: true }));
      await until(() => document.querySelector<HTMLButtonElement>('button[type="submit"].send-button')?.disabled === false, "typed question is sendable");
    }
    if (readOnly) await until(() => !!document.querySelector(".turn") && !!prompt()?.disabled, "historical turn restored");
    else await until(() => !!prompt() && !prompt().disabled &&
      (!prompt().value || document.querySelector<HTMLButtonElement>("button.send-button")?.disabled === false), "panel restored");
    async function menuAction(label: string) {
      document.querySelector<HTMLButtonElement>('[aria-label="More chat options"]')!.click();
      await until(() => !!button(label), "chat menu opened");
      button(label).click();
    }
    return { menuAction, button, prompt, submitted, fill, document, close, get focused() { return focused; } };
  }
  return { openPanel, openedPanels, get dialogs() { return dialogs; }, get opened() { return opened; } };
}
