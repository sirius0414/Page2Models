import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import type { CapturedDocument, PageDocumentResult } from "../../src/pages/extract";

export const url = "https://docs.example.test/guide";
/** Supply only the browser primitives used by the serialized injection and inspect its effects. */
export function dom(body: string) {
  const { document } = parseHTML(`<html><head><title>Guide v2</title></head><body>${body}</body></html>`);
  Object.defineProperties(document, { contentType: { value: "text/html", configurable: true }, readyState: { value: "complete", configurable: true } });
  const highlights = new Map<string, unknown>();
  const observers: { active: boolean; callback: () => void }[] = [];
  class TestMutationObserver {
    readonly state: { active: boolean; callback: () => void };
    constructor(callback: () => void) { this.state = { active: false, callback }; observers.push(this.state); }
    observe() { this.state.active = true; }
    disconnect() { this.state.active = false; }
  }
  let scrolled = false;
  for (const element of document.querySelectorAll("*")) (element as unknown as HTMLElement).scrollIntoView = () => { scrolled = true; };
  class TestRange {
    startContainer: Node = document.body; startOffset = 0; endContainer: Node = document.body; endOffset = 0;
    setStart(node: Node, offset: number) { this.startContainer = node; this.startOffset = offset; }
    setEnd(node: Node, offset: number) { this.endContainer = node; this.endOffset = offset; }
    selectNodeContents(node: Node) { this.startContainer = node; this.endContainer = node; }
    intersectsNode(node: Node) { return node === this.startContainer && node === this.endContainer; }
    toString() { return this.startContainer.textContent?.slice(this.startOffset, this.endOffset) ?? ""; }
  }
  document.createRange = (() => new TestRange()) as unknown as typeof document.createRange;
  const globals = {
    document,
    location: new URL(url),
    getComputedStyle: (element: HTMLElement) => ({
      display: element.style.display || "block",
      visibility: element.style.visibility || "visible",
      contentVisibility: element.style.contentVisibility || "visible",
      clip: element.style.clip || "auto",
      clipPath: element.style.clipPath || "none",
      overflow: element.style.overflow || "visible",
      width: element.style.width || "auto",
      height: element.style.height || "auto",
      position: element.style.position || "static",
    }),
    getSelection: () => null as unknown,
    Highlight: class { constructor(public range: Range) {} },
    CSS: { highlights },
    MutationObserver: TestMutationObserver,
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
    TextEncoder,
    URL,
  };
  Object.assign(globalThis, { document, location: globals.location, getComputedStyle: globals.getComputedStyle, getSelection: globals.getSelection, Highlight: globals.Highlight, CSS: globals.CSS, MutationObserver: globals.MutationObserver });
  return { document, globals, highlights, observers, scrolled: () => scrolled };
}
/** Narrow successful capture results while surfacing unexpected error details in assertions. */
export function capture(result: PageDocumentResult): CapturedDocument {
  assert.ok(result.ok && "text" in result, JSON.stringify(result));
  return result as CapturedDocument;
}
/** Model a precise Range so whitespace preservation is checked independently of menu hints. */
export function selectSingleNode(fixture: ReturnType<typeof dom>, target: string | Text, start = 0, end?: number) {
  const node = typeof target === "string" ? fixture.document.querySelector(target)!.firstChild as Text : target;
  const finish = end ?? node.length;
  fixture.globals.getSelection = () => ({ rangeCount: 1, isCollapsed: false, getRangeAt: () => ({
    startContainer: node, endContainer: node, startOffset: start, endOffset: finish,
    intersectsNode: (candidate: Node) => candidate === node,
    toString: () => node.data.slice(start, finish),
  }) });
  Object.assign(globalThis, { getSelection: fixture.globals.getSelection });
}
/** Model a multi-node browser Range spanning document-order Text nodes (including hidden/skipped ones). */
export function selectRange(fixture: ReturnType<typeof dom>, startNode: Text, startOffset: number, endNode: Text, endOffset: number, renderedText?: string) {
  const collectTextNodes = (root: Node): Text[] => {
    const out: Text[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === 3) { out.push(node as Text); return; }
      for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
    };
    walk(root);
    return out;
  };
  const rangeText = () => {
    const nodes = collectTextNodes(fixture.document.body);
    const from = nodes.indexOf(startNode);
    const to = nodes.indexOf(endNode);
    if (from < 0 || to < from) return "";
    return nodes.slice(from, to + 1).map(node => {
      const a = node === startNode ? startOffset : 0;
      const b = node === endNode ? endOffset : node.data.length;
      return node.data.slice(a, b);
    }).join("");
  };
  const intersectsNode = (candidate: Node) => {
    const nodes = collectTextNodes(fixture.document.body);
    const from = nodes.indexOf(startNode);
    const to = nodes.indexOf(endNode);
    const idx = nodes.indexOf(candidate as Text);
    return from >= 0 && idx >= from && idx <= to;
  };
  fixture.globals.getSelection = () => ({
    rangeCount: 1, isCollapsed: false,
    toString: () => renderedText ?? rangeText(),
    getRangeAt: () => ({
      startContainer: startNode, endContainer: endNode, startOffset, endOffset,
      intersectsNode,
      toString: rangeText,
    }),
  });
  Object.assign(globalThis, { getSelection: fixture.globals.getSelection });
}
