/** Isolated DOM capture and exact source relocation, with bounded traversal and output. */
/** These data-only types also describe the result of an isolated-world injection. */
export interface ExtractScope {
  kind: "main" | "body" | "selection";
  complete: boolean;
  description: string;
}
/** Preserve the quote, neighboring text, and original UTF-16 offsets for relocation. */
export interface TextAnchor { exact: string; prefix: string; suffix: string; start: number; end: number }
/** The worker supplies the expected URL; injected code never chooses another document. */
export type PageDocumentAction =
  | { action: "capture"; mode: "page" | "selection"; expectedUrl: string; maxChars?: number; expectedSelection?: string }
  | { action: "locate"; expectedUrl: string; text: string; scope: ExtractScope; anchor?: TextAnchor };
/** Capture output contains text and provenance only, never executable page markup. */
export interface CapturedDocument {
  ok: true; url: string; title: string; text: string; contentHash: string; scope: ExtractScope; anchor?: TextAnchor;
}
export type LocatedDocument = { ok: true; status: "located" | "changed" | "ambiguous" | "not_found" | "unsupported" };
export type PageDocumentResult = CapturedDocument | LocatedDocument | { ok: false; error: string };

/**
 * Serialized by chrome.scripting.executeScript. Keep ALL runtime helpers inside
 * this function: an injected function has no access to its module's closures.
 * It only reads DOM after the trusted worker has verified document authorization.
 */
export async function pageDocumentAction(input: PageDocumentAction): Promise<PageDocumentResult> {
  const fail = (error: string): PageDocumentResult => ({ ok: false, error });
  type HighlightState = { observer?: MutationObserver; timer?: ReturnType<typeof setTimeout> };
  const highlightKey = Symbol.for("page2models.source-highlight-state");
  const isolatedGlobal = globalThis as unknown as Record<symbol, HighlightState | undefined>;
  const clearHighlight = () => {
    const previous = isolatedGlobal[highlightKey];
    previous?.observer?.disconnect();
    if (previous?.timer !== undefined) clearTimeout(previous.timer);
    delete isolatedGlobal[highlightKey];
    if (typeof CSS !== "undefined" && "highlights" in CSS) CSS.highlights.delete("page2models-source");
  };
  // A failed lookup must not leave an earlier location looking like this match.
  if (input.action === "locate") clearHighlight();
  if (location.href !== input.expectedUrl) return fail("document_changed");
  if (!/^https?:$/.test(location.protocol) || !["text/html", "application/xhtml+xml"].includes(document.contentType) || !document.body || document.querySelector('embed[type="application/pdf"],object[type="application/pdf"]')) return fail("page_unsupported");
  if (document.readyState === "loading") return fail("page_loading");
  // Fail when content exceeds the allowance instead of labeling a partial capture complete.
  const maxChars = input.action === "capture" ? Math.min(Math.max(input.maxChars ?? 100_000, 1), 100_000) : 100_000;
  const excluded = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "NAV", "FORM", "INPUT", "TEXTAREA", "SELECT", "BUTTON", "IFRAME", "OBJECT", "EMBED", "SVG", "CANVAS"]);
  const blocks = new Set(["ADDRESS", "ARTICLE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT", "FIGCAPTION", "FIGURE", "H1", "H2", "H3", "H4", "H5", "H6", "HR", "LI", "MAIN", "OL", "P", "SECTION", "TABLE", "TR", "UL"]);
  let visited = 0;
  const checkNode = () => { if (++visited > 50_000) throw new Error("page_node_budget_exceeded"); };
  const hidden = (element: Element): boolean => {
    if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true" || element.hasAttribute("inert")) return true;
    const style = getComputedStyle(element);
    return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.contentVisibility === "hidden";
  };
  const skip = (element: Element) => excluded.has(element.tagName) || hidden(element) ||
    (root === document.body && ["HEADER", "FOOTER", "ASIDE"].includes(element.tagName)) ||
    element.matches('[contenteditable=""],[contenteditable="true"],[role="navigation"],[role="banner"],[role="contentinfo"]');
  // Explicit selection is a narrower user instruction than whole-page reading.
  // Visible chosen notes/navigation remain quotable; executable/form contents do not.
  const skipSelection = (element: Element) => (excluded.has(element.tagName) && element.tagName !== "NAV") || hidden(element) ||
    element.matches('[contenteditable=""],[contenteditable="true"]');
  const root = document.querySelector("main") ?? document.querySelector('[role="main"]') ?? document.querySelector("article") ?? document.body;
  const scopeKind = root === document.body ? "body" as const : "main" as const;
  // Reject known partial representations before promising a complete page snapshot.
  const hasMissingRegions = (): boolean => {
    visited = 0;
    const inspect = (element: Element, depth: number): boolean => {
      checkNode();
      if (depth > 1000) throw new Error("page_node_budget_exceeded");
      if (hidden(element) || element.matches('nav,form,[role="navigation"],[role="banner"],[role="contentinfo"]') ||
          (root === document.body && ["HEADER", "FOOTER", "ASIDE"].includes(element.tagName))) return false;
      if (["IFRAME", "OBJECT", "EMBED", "CANVAS"].includes(element.tagName) || element.shadowRoot ||
          element.matches("details:not([open]),[aria-expanded='false'][aria-controls],[data-virtualized],[data-virtualizer]")) return true;
      // A declared virtualized/partial collection is conservatively unsupported;
      // querying an unbounded descendant list just to count it is avoided.
      if (element.hasAttribute("aria-rowcount") || element.hasAttribute("aria-setsize")) return true;
      if (skip(element)) return false;
      for (const child of element.children) if (inspect(child, depth + 1)) return true;
      return false;
    };
    return inspect(root, 0);
  };
  // Produce readable text with Markdown structure while preserving literal code blocks.
  const serialize = (): string => {
    visited = 0;
    let text = "";
    const add = (value: string) => { text += value; if (text.length > maxChars) throw new Error("page_budget_exceeded"); };
    const line = () => { if (text && !text.endsWith("\n")) add("\n"); };
    const walk = (node: Node, inPre = false) => {
      checkNode();
      if (node.nodeType === 3) { add(inPre ? node.textContent ?? "" : (node.textContent ?? "").replace(/\s+/g, " ")); return; }
      if (node.nodeType !== 1) return;
      const element = node as HTMLElement;
      if (skip(element)) return;
      if (element.tagName === "BR") { add("\n"); return; }
      if (element.tagName === "DETAILS" && !element.hasAttribute("open")) return;
      const block = blocks.has(element.tagName) || element.tagName === "PRE";
      if (block) line();
      // Preformatted content is copied literally; no trim/collapse on code.
      if (element.tagName === "PRE") {
        add("```\n");
        for (const child of element.childNodes) walk(child, true);
        if (!text.endsWith("\n")) add("\n");
        add("```\n");
        return;
      }
      const heading = /^H[1-6]$/.test(element.tagName) ? Number(element.tagName[1]) : 0;
      if (heading) add(`${"#".repeat(heading)} `);
      if (element.tagName === "LI") add("- ");
      const anchor = element.tagName === "A" ? element as HTMLAnchorElement : undefined;
      const href = anchor?.getAttribute("href");
      let link = "";
      if (href) {
        try { const url = new URL(href, location.href); if (/^https?:$/.test(url.protocol) && !url.username && !url.password) link = url.href; } catch { /* plain link text only */ }
      }
      if (link) add("[");
      for (const child of element.childNodes) walk(child, inPre);
      if (link) add(`](${link.replace(/[()\\\s]/g, char => encodeURIComponent(char))})`);
      if (element.tagName === "TD" || element.tagName === "TH") add("\t");
      if (block) line();
    };
    walk(root);
    return text.trim();
  };
  type Segment = { node: Text; start: number; end: number };
  // Map visible text offsets back to DOM Text nodes without inserting formatting characters.
  const rawText = (): { text: string; segments: Segment[] } => {
    visited = 0;
    let text = "";
    const segments: Segment[] = [];
    const walk = (node: Node) => {
      checkNode();
      if (node.nodeType === 3) {
        const value = node.textContent ?? "";
        segments.push({ node: node as Text, start: text.length, end: text.length + value.length });
        text += value;
        if (text.length > 1_000_000) throw new Error("page_budget_exceeded");
        return;
      }
      if (node.nodeType !== 1 || skipSelection(node as Element)) return;
      if ((node as Element).tagName === "DETAILS" && !(node as Element).hasAttribute("open")) return;
      for (const child of node.childNodes) walk(child);
    };
    walk(document.body);
    return { text, segments };
  };
  const locate = (): LocatedDocument => {
    if (input.action !== "locate") return { ok: true, status: "unsupported" };
    let range: Range;
    if (input.scope.kind === "selection") {
      if (!input.anchor || input.anchor.exact !== input.text || !input.text) return { ok: true, status: "not_found" };
      const raw = rawText();
      // Require both neighboring contexts to match; offsets alone are unsafe after edits.
      const matches: number[] = [];
      let at = raw.text.indexOf(input.anchor.exact);
      while (at >= 0) {
        const end = at + input.anchor.exact.length;
        if (raw.text.slice(Math.max(0, at - input.anchor.prefix.length), at) === input.anchor.prefix && raw.text.slice(end, end + input.anchor.suffix.length) === input.anchor.suffix) matches.push(at);
        at = raw.text.indexOf(input.anchor.exact, at + 1);
      }
      if (matches.length !== 1) return { ok: true, status: matches.length > 1 ? "ambiguous" : raw.text.includes(input.anchor.exact) ? "changed" : "not_found" };
      const start = matches[0];
      const end = start + input.anchor.exact.length;
      const first = raw.segments.find(segment => segment.start <= start && segment.end > start);
      const last = raw.segments.find(segment => segment.start < end && segment.end >= end);
      if (!first || !last) return { ok: true, status: "not_found" };
      range = document.createRange();
      range.setStart(first.node, start - first.start);
      range.setEnd(last.node, end - last.start);
    } else {
      if (input.scope.kind !== scopeKind || hasMissingRegions() || serialize() !== input.text) return { ok: true, status: "changed" };
      range = document.createRange();
      range.selectNodeContents(root);
    }
    const highlighter = globalThis as typeof globalThis & { Highlight?: new (...ranges: Range[]) => unknown; CSS?: { highlights?: Map<string, unknown> } };
    if (!highlighter.Highlight || !highlighter.CSS?.highlights) return { ok: true, status: "unsupported" };
    // Fixed CSS only; neither page text nor saved source text becomes markup.
    let style = document.getElementById("page2models-source-highlight");
    if (style && style.tagName !== "STYLE") return { ok: true, status: "unsupported" };
    if (!style) {
      style = document.createElement("style");
      style.id = "page2models-source-highlight";
      style.textContent = "::highlight(page2models-source) { background-color: #ffe080; color: #181818; }";
      document.head.append(style);
    }
    highlighter.CSS.highlights.set("page2models-source", new highlighter.Highlight(range));
    const highlightState: HighlightState = {};
    isolatedGlobal[highlightKey] = highlightState;
    // Dynamic text edits must not silently move the saved source's highlight.
    // The observer is bounded and replaced on every lookup; it is not a task
    // executor or a way to keep the extension service worker alive.
    if (typeof MutationObserver !== "undefined") {
      highlightState.observer = new MutationObserver(clearHighlight);
      highlightState.observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    }
    highlightState.timer = setTimeout(clearHighlight, 30_000);
    (highlightState.timer as unknown as { unref?: () => void }).unref?.();
    const element = range.startContainer.nodeType === 1 ? range.startContainer as Element : range.startContainer.parentElement;
    element?.scrollIntoView({ block: "center", behavior: "instant" });
    return { ok: true, status: "located" };
  };
  try {
    if (input.action === "locate") return locate();
    let text: string;
    let anchor: TextAnchor | undefined;
    let selectedBoundary: { startContainer: Node; startOffset: number; endContainer: Node; endOffset: number } | undefined;
    let scope: ExtractScope;
    if (input.mode === "selection") {
      const selection = getSelection();
      if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return fail("selection_lost");
      const range = selection.getRangeAt(0);
      const raw = rawText();
      const selected = raw.segments.filter(segment => range.intersectsNode(segment.node));
      if (!selected.length) return fail("selection_unsupported");
      const first = selected[0]; const last = selected[selected.length - 1];
      const start = first.start + (range.startContainer === first.node ? range.startOffset : 0);
      const end = last.start + (range.endContainer === last.node ? range.endOffset : last.node.length);
      text = raw.text.slice(start, end);
      if (!text.trim()) return fail("selection_lost");
      // The context-menu hint can normalize rendered whitespace. It only checks
      // consistency; the actual current Range remains the authoritative quote.
      // Never replace the original code indentation with event.selectionText.
      const hint = (value: string) => value.replace(/\s+/gu, " ").trim();
      if (text !== range.toString() || (input.expectedSelection !== undefined && hint(text) !== hint(input.expectedSelection))) return fail("selection_changed");
      selectedBoundary = { startContainer: range.startContainer, startOffset: range.startOffset, endContainer: range.endContainer, endOffset: range.endOffset };
      if (text.length > maxChars) return fail("page_budget_exceeded");
      anchor = { exact: text, prefix: raw.text.slice(Math.max(0, start - 64), start), suffix: raw.text.slice(end, end + 64), start, end };
      scope = { kind: "selection", complete: true, description: "用户明确选择的文字或代码；仅此摘录，未读取全文" };
    } else {
      if (hasMissingRegions()) return fail("page_incomplete");
      text = serialize();
      if (!text) return fail("page_empty");
      scope = { kind: scopeKind, complete: true, description: scopeKind === "main" ? "当前已加载的主区域文本与代码；已排除表单、隐藏内容与可识别的导航" : "当前已加载的页面可见文本与代码；已排除表单、隐藏内容与可识别的导航" };
    }
    // Hashing yields to the page, so revalidate both the URL and captured content afterward.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    if (location.href !== input.expectedUrl) return fail("document_changed");
    if (selectedBoundary) {
      const selection = getSelection();
      if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return fail("selection_changed");
      const currentRange = selection.getRangeAt(0);
      if (!selectedBoundary.startContainer.isConnected || !selectedBoundary.endContainer.isConnected ||
          currentRange.startContainer !== selectedBoundary.startContainer || currentRange.startOffset !== selectedBoundary.startOffset ||
          currentRange.endContainer !== selectedBoundary.endContainer || currentRange.endOffset !== selectedBoundary.endOffset || currentRange.toString() !== text) return fail("selection_changed");
    }
    if (input.mode === "page" && serialize() !== text) return fail("page_changed");
    return { ok: true, url: location.href, title: document.title.slice(0, 1000), text, contentHash: [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join(""), scope, ...(anchor ? { anchor } : {}) };
  } catch (error) {
    const code = error instanceof Error && ["page_budget_exceeded", "page_node_budget_exceeded"].includes(error.message) ? error.message : "page_read_failed";
    return fail(code);
  }
}
