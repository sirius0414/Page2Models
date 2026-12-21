/** Isolated DOM capture and exact source relocation, with bounded traversal and output. */
/** These data-only types also describe the result of an isolated-world injection. */
export interface OmittedRegions {
  embedded?: number;
  collapsed?: number;
  virtualized?: number;
}
export interface ExtractScope {
  kind: "main" | "body" | "selection";
  complete: boolean;
  omitted?: OmittedRegions;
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
  ok: true; url: string; title: string; text: string; contentHash: string; scope: ExtractScope; anchor?: TextAnchor; selectionText?: string;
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
  if (!/^https?:$/.test(location.protocol) || !["text/html", "application/xhtml+xml"].includes(document.contentType) || !document.body) return fail("page_unsupported");
  if (document.readyState === "loading") return fail("page_loading");
  // Fail when content exceeds the allowance instead of labeling a partial capture complete.
  const maxChars = input.action === "capture" ? Math.min(Math.max(input.maxChars ?? 100_000, 1), 100_000) : 100_000;
  const excluded = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "NAV", "FORM", "INPUT", "TEXTAREA", "SELECT", "BUTTON", "IFRAME", "OBJECT", "EMBED", "SVG", "CANVAS"]);
  const embedded = new Set(["IFRAME", "OBJECT", "EMBED", "CANVAS"]);
  const blocks = new Set(["ADDRESS", "ARTICLE", "BLOCKQUOTE", "DD", "DETAILS", "DIV", "DL", "DT", "FIGCAPTION", "FIGURE", "H1", "H2", "H3", "H4", "H5", "H6", "HR", "LI", "MAIN", "OL", "P", "PRE", "SECTION", "SUMMARY", "TABLE", "TR", "UL"]);
  let visited = 0;
  const checkNode = (depth: number) => { if (++visited > 50_000 || depth > 1000) throw new Error("page_node_budget_exceeded"); };
  const visuallyClipped = (style: CSSStyleDeclaration): boolean => {
    const clip = style.clip?.replace(/\s+/g, "") ?? "";
    const clipPath = style.clipPath?.replace(/\s+/g, "").toLowerCase() ?? "";
    const clipped = clip === "rect(0px,0px,0px,0px)" || clip === "rect(0,0,0,0)" ||
      clip === "rect(1px,1px,1px,1px)" || clip === "rect(1,1,1,1)" ||
      clipPath === "inset(50%)" || clipPath === "inset(100%)";
    if (!clipped) return false;
    return style.overflow === "hidden" || style.overflow === "clip" ||
      style.width === "1px" || style.width === "0px" ||
      style.height === "1px" || style.height === "0px";
  };
  const mathAssistive = (element: Element): boolean =>
    element.localName === "mjx-assistive-mml" ||
    element.classList.contains("MJX_Assistive_MathML") ||
    element.classList.contains("katex-mathml");
  const isMathVisualRoot = (element: Element): boolean =>
    element.localName === "mjx-math" ||
    element.classList.contains("mjx-math") ||
    element.classList.contains("katex-html") ||
    element.classList.contains("MathJax_CHTML") ||
    element.classList.contains("MathJax");
  const visuallyHidden = (element: Element): boolean => {
    if (element.hasAttribute("hidden") || element.hasAttribute("inert")) return true;
    const style = getComputedStyle(element);
    return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" ||
      style.contentVisibility === "hidden" || visuallyClipped(style);
  };
  // MathJax/KaTeX mark their visibly rendered formula trees aria-hidden="true" for screen readers.
  // Keep visually rendered math while continuing to hide decorative aria-hidden chrome and sr-only copies.
  const hidden = (element: Element, inMath = false): boolean =>
    visuallyHidden(element) || mathAssistive(element) || (!inMath && element.getAttribute("aria-hidden") === "true");
  const skip = (element: Element, bodyScope: boolean, inMath = false) => hidden(element, inMath) ||
    (bodyScope && ["header", "footer", "aside"].includes(element.localName)) ||
    element.matches('[contenteditable=""],[contenteditable="true"],[role="navigation"],[role="banner"],[role="contentinfo"]');
  // Explicit selection is a narrower user instruction than whole-page reading.
  // Visually rendered text (including aria-hidden math glyphs) and notes remain quotable;
  // visually hidden, sr-only math copies, and executable/form contents do not.
  const skipSelection = (element: Element) => (excluded.has(element.localName.toUpperCase()) && element.localName !== "nav") ||
    visuallyHidden(element) || mathAssistive(element) ||
    element.matches('[contenteditable=""],[contenteditable="true"]');
  let root: Element = document.body;
  const shadowRoots = new Set<ShadowRoot>();
  const closedDetails = (element: Element) => element.localName === "details" && !element.hasAttribute("open");
  const pageRoot = (): Element => {
    visited = 0;
    const candidate = document.querySelector("main") ?? document.querySelector('[role="main"]') ?? document.querySelector("article") ?? document.body;
    // A light-DOM landmark may be hidden behind a shadow host or a closed disclosure.
    // Starting at the body in that case lets the rendered traversal choose visible children.
    let depth = 0;
    for (let ancestor: Element | null = candidate; ancestor; ancestor = ancestor.parentElement) {
      checkNode(depth++);
      if (skip(ancestor, false) || excluded.has(ancestor.localName.toUpperCase()) ||
          (ancestor !== candidate && (ancestor.shadowRoot || closedDetails(ancestor)))) return document.body;
    }
    return candidate;
  };
  // Follow rendered content: open hosts replace their light tree, slots project assigned nodes,
  // and only the first direct summary is visible when a disclosure is closed.
  const renderedChildren = (element: Element, depth: number): Iterable<Node> => {
    if (closedDetails(element)) {
      for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1 && (child as Element).localName === "summary") return [child];
        checkNode(depth + 1);
      }
      return [];
    }
    if (element.shadowRoot) {
      shadowRoots.add(element.shadowRoot);
      return element.shadowRoot.childNodes;
    }
    if (element.localName === "slot") {
      const assigned = (element as HTMLSlotElement).assignedNodes();
      if (assigned.length) return assigned;
    }
    return element.childNodes;
  };
  const declaredCount = (declared: string | null) => {
    const count = Number(declared);
    return Number.isInteger(count) && count > 0 ? count : 0;
  };
  const collectionTags = new Set(["UL", "OL", "MENU", "TABLE"]);
  const collectionRoles = new Set(["list", "listbox", "tree", "menu", "menubar", "tablist", "radiogroup", "grid", "treegrid", "table"]);
  const itemRoles = new Set(["option", "listitem", "treeitem", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "radio"]);
  type Collection = { rows: number; items: number; setSize: number; tree: boolean };
  // Produce readable text with Markdown structure while preserving literal code blocks.
  const serialize = () => {
    visited = 0;
    let text = "";
    const omitted = { embedded: 0, collapsed: 0, virtualized: 0 };
    const add = (value: string) => { text += value; if (text.length > maxChars) throw new Error("page_budget_exceeded"); };
    const line = () => { if (text && !text.endsWith("\n")) add("\n"); };
    // Return one for a rendered non-presentation child (ARIA's fallback when no rows/items match).
    const walk = (node: Node, depth: number, inPre: boolean, owner?: Collection, inMath = false): number => {
      checkNode(depth);
      if (node.nodeType === 3) { add(inPre ? node.textContent ?? "" : (node.textContent ?? "").replace(/\s+/g, " ")); return 0; }
      if (node.nodeType !== 1) return 0;
      const element = node as HTMLElement;
      const math = inMath || isMathVisualRoot(element);
      if (skip(element, root === document.body, math)) return 0;
      const tag = element.localName.toUpperCase();
      if (embedded.has(tag)) omitted.embedded++;
      if (closedDetails(element) || element.matches('[aria-expanded="false"][aria-controls]')) omitted.collapsed++;
      const role = element.getAttribute("role") ?? "";
      const nonPresentation = role === "presentation" || role === "none" ? 0 : 1;
      const item = role ? itemRoles.has(role) : tag === "LI";
      const setSize = declaredCount(element.getAttribute("aria-setsize"));
      if (owner && (role === "row" || (!role && tag === "TR"))) owner.rows++;
      if (owner && item) {
        owner.items++;
        owner.setSize = Math.max(owner.setSize, setSize);
      }
      if (excluded.has(tag)) return nonPresentation;
      if (tag === "BR") { add("\n"); return nonPresentation; }
      const block = blocks.has(tag);
      if (block) line();
      if (tag === "PRE") add("```\n");
      if (/^H[1-6]$/.test(tag)) add(`${"#".repeat(Number(tag[1]))} `);
      if (tag === "LI") add("- ");
      const href = tag === "A" ? element.getAttribute("href") : null;
      let link = "";
      if (href) {
        try { const url = new URL(href, location.href); if (/^https?:$/.test(url.protocol) && !url.username && !url.password) link = url.href; } catch { /* plain link text only */ }
      }
      if (link) add("[");
      // Count through wrappers and slots, but start a fresh count inside each nested collection.
      const rowCount = declaredCount(element.getAttribute("aria-rowcount"));
      const tree = role === "tree" || (role === "group" && owner?.tree === true);
      const semanticCollection = tree || (role ? collectionRoles.has(role) : collectionTags.has(tag));
      const collection = semanticCollection || rowCount || (!item && setSize)
        ? { rows: 0, items: 0, setSize: item ? 0 : setSize, tree } : undefined;
      let directChildren = 0;
      for (const child of renderedChildren(element, depth)) directChildren += walk(child, depth + 1, inPre || tag === "PRE", collection ?? owner, math);
      const fallbackCount = semanticCollection ? 0 : directChildren;
      if (element.hasAttribute("data-virtualized") || element.hasAttribute("data-virtualizer") ||
          (collection && (rowCount > (collection.rows || fallbackCount) ||
            collection.setSize > (collection.items || fallbackCount)))) omitted.virtualized++;
      if (link) add(`](${link.replace(/[()\\\s]/g, char => encodeURIComponent(char))})`);
      if (tag === "PRE") { line(); add("```\n"); }
      if (tag === "TD" || tag === "TH") add("\t");
      if (block) line();
      return nonPresentation;
    };
    walk(root, 0, false);
    const regions: OmittedRegions = {};
    for (const key of ["embedded", "collapsed", "virtualized"] as const) {
      if (omitted[key]) regions[key] = omitted[key];
    }
    return { text: text.trim(), omitted: regions };
  };
  type Segment = { node: Text; start: number; end: number };
  // Map visible text offsets back to DOM Text nodes without inserting formatting characters.
  const rawText = (): { text: string; segments: Segment[] } => {
    visited = 0;
    let text = "";
    const segments: Segment[] = [];
    const walk = (node: Node, depth: number) => {
      checkNode(depth);
      if (node.nodeType === 3) {
        const value = node.textContent ?? "";
        segments.push({ node: node as Text, start: text.length, end: text.length + value.length });
        text += value;
        if (text.length > 1_000_000) throw new Error("page_budget_exceeded");
        return;
      }
      if (node.nodeType !== 1 || skipSelection(node as Element)) return;
      for (const child of renderedChildren(node as Element, depth)) walk(child, depth + 1);
    };
    walk(document.body, 0);
    return { text, segments };
  };
  // Chrome can retarget getRangeAt() to a shadow host. Resolve the real boundaries
  // only inside open roots reached by the same visibility-filtered traversal.
  const selectionRange = (selection: Selection): Range | undefined => {
    if (shadowRoots.size && selection.getComposedRanges) {
      const [bounds] = selection.getComposedRanges({ shadowRoots: [...shadowRoots] });
      if (!bounds || bounds.startContainer.getRootNode() !== bounds.endContainer.getRootNode()) return;
      const range = document.createRange();
      range.setStart(bounds.startContainer, bounds.startOffset);
      range.setEnd(bounds.endContainer, bounds.endOffset);
      return range;
    }
    const range = selection.getRangeAt(0);
    // Older Chromium exposes shadowRoot.getSelection() instead of composed ranges.
    if (range.collapsed) {
      for (const shadow of shadowRoots) {
        const scoped = (shadow as ShadowRoot & { getSelection?(): Selection | null }).getSelection?.();
        if (scoped?.rangeCount !== 1 || scoped.isCollapsed) continue;
        const local = scoped.getRangeAt(0);
        if (local.startContainer.getRootNode() === shadow && local.endContainer.getRootNode() === shadow) return local;
      }
    }
    return range;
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
      if (first.node.getRootNode() !== document || last.node.getRootNode() !== document) return { ok: true, status: "unsupported" };
      try {
        range = document.createRange();
        range.setStart(first.node, start - first.start);
        range.setEnd(last.node, end - last.start);
      } catch { return { ok: true, status: "unsupported" }; }
    } else {
      if (serialize().text !== input.text) return { ok: true, status: "changed" };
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
      const options = { subtree: true, childList: true, characterData: true };
      highlightState.observer.observe(document.body, options);
      for (const shadow of shadowRoots) highlightState.observer.observe(shadow, options);
    }
    highlightState.timer = setTimeout(clearHighlight, 30_000);
    (highlightState.timer as unknown as { unref?: () => void }).unref?.();
    const element = range.startContainer.nodeType === 1 ? range.startContainer as Element : range.startContainer.parentElement;
    element?.scrollIntoView({ block: "center", behavior: "instant" });
    return { ok: true, status: "located" };
  };
  const sliceSelection = (raw: { text: string; segments: Segment[] }, range: Range) => {
    const selected = raw.segments.filter(segment =>
      segment.end > segment.start &&
      range.intersectsNode(segment.node) &&
      !(range.startContainer === segment.node && range.startOffset >= segment.node.length) &&
      !(range.endContainer === segment.node && range.endOffset <= 0),
    );
    if (!selected.length) return;
    const first = selected[0];
    const last = selected[selected.length - 1];
    const start = first.start + (range.startContainer === first.node ? range.startOffset : 0);
    const end = last.start + (range.endContainer === last.node ? range.endOffset : last.node.length);
    if (end < start) return;
    const text = raw.text.slice(start, end);
    const direct = selected.map(segment => {
      const from = range.startContainer === segment.node ? range.startOffset : 0;
      const to = range.endContainer === segment.node ? range.endOffset : segment.node.length;
      return (segment.node.textContent ?? "").slice(from, to);
    }).join("");
    // Reject non-contiguous slices (e.g. reordered shadow slots) rather than sweeping in unselected text.
    if (text !== direct) return;
    return { text, start, end };
  };
  try {
    if (input.action === "locate" ? input.scope.kind !== "selection" : input.mode === "page") root = pageRoot();
    if (input.action === "locate") return locate();
    let text: string;
    let anchor: TextAnchor | undefined;
    let selectionText: string | undefined;
    let selectedBoundary: { startContainer: Node; startOffset: number; endContainer: Node; endOffset: number; rangeText: string } | undefined;
    let scope: ExtractScope;
    if (input.mode === "selection") {
      const selection = getSelection();
      if (!selection || selection.rangeCount !== 1 || (selection.isCollapsed && !selection.toString())) return fail("selection_lost");
      const raw = rawText();
      const range = selectionRange(selection);
      if (!range) return fail("selection_unsupported");
      const sliced = sliceSelection(raw, range);
      if (!sliced) return fail("selection_unsupported");
      text = sliced.text;
      if (!text.trim()) return fail("selection_lost");
      const rangeText = range.toString();
      const renderedSelection = (typeof selection.toString === "function" ? selection.toString() : "") || rangeText;
      // The context-menu hint can normalize rendered whitespace or include text from
      // excluded inline controls/assistive nodes. It only checks consistency; the
      // visibility-filtered Range remains the authoritative quote.
      const hint = (value: string) => value.replace(/\s+/gu, " ").trim();
      if (input.expectedSelection !== undefined) {
        const expectedHint = hint(input.expectedSelection);
        if (hint(text) !== expectedHint && hint(renderedSelection) !== expectedHint && hint(rangeText) !== expectedHint) return fail("selection_changed");
        if (hint(text) !== expectedHint) selectionText = expectedHint;
      }
      selectedBoundary = { startContainer: range.startContainer, startOffset: range.startOffset, endContainer: range.endContainer, endOffset: range.endOffset, rangeText };
      if (text.length > maxChars) return fail("page_budget_exceeded");
      anchor = { exact: text, prefix: raw.text.slice(Math.max(0, sliced.start - 64), sliced.start), suffix: raw.text.slice(sliced.end, sliced.end + 64), start: sliced.start, end: sliced.end };
      scope = { kind: "selection", complete: true, description: "Only the text or code you selected. The rest of the page was not read." };
    } else {
      const serialized = serialize();
      text = serialized.text;
      if (!text) return fail("page_empty");
      const { omitted } = serialized;
      const missing = [];
      if (omitted.embedded) missing.push(`${omitted.embedded} embedded ${omitted.embedded === 1 ? "item" : "items"}`);
      if (omitted.collapsed) missing.push(`${omitted.collapsed} collapsed ${omitted.collapsed === 1 ? "section" : "sections"}`);
      if (omitted.virtualized) missing.push(`unrendered content in ${omitted.virtualized} virtualized ${omitted.virtualized === 1 ? "region" : "regions"}`);
      const scopeKind = root === document.body ? "body" : "main";
      const label = scopeKind === "main" ? "the loaded main section" : "the visible, loaded page";
      scope = missing.length
        ? { kind: scopeKind, complete: false, omitted, description: `Read text and code from ${label}. Skipped ${missing.join(", ")}.` }
        : { kind: scopeKind, complete: true, description: `Read text and code from ${label}. Excluded forms, hidden content and recognized navigation.` };
    }
    // Hashing yields to the page, so revalidate both the URL and captured content afterward.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    if (location.href !== input.expectedUrl) return fail("document_changed");
    if (selectedBoundary) {
      const selection = getSelection();
      if (!selection || selection.rangeCount !== 1 || (selection.isCollapsed && !selection.toString())) return fail("selection_changed");
      const currentRange = selectionRange(selection);
      if (!currentRange || !selectedBoundary.startContainer.isConnected || !selectedBoundary.endContainer.isConnected ||
          currentRange.startContainer !== selectedBoundary.startContainer || currentRange.startOffset !== selectedBoundary.startOffset ||
          currentRange.endContainer !== selectedBoundary.endContainer || currentRange.endOffset !== selectedBoundary.endOffset ||
          currentRange.toString() !== selectedBoundary.rangeText) return fail("selection_changed");
      const currentSlice = sliceSelection(rawText(), currentRange);
      if (!currentSlice || currentSlice.text !== text) return fail("selection_changed");
    }
    if (input.mode === "page") {
      if (pageRoot() !== root) return fail("page_changed");
      const current = serialize();
      if (current.text !== text || JSON.stringify(current.omitted) !== JSON.stringify(scope.omitted ?? {})) return fail("page_changed");
    }
    return {
      ok: true, url: location.href, title: document.title.slice(0, 1000), text,
      contentHash: [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join(""),
      scope, ...(anchor ? { anchor } : {}), ...(selectionText ? { selectionText } : {}),
    };
  } catch (error) {
    const code = error instanceof Error && ["page_budget_exceeded", "page_node_budget_exceeded"].includes(error.message) ? error.message : "page_read_failed";
    return fail(code);
  }
}
