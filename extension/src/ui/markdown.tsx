/** Render model Markdown with restricted links, verified source labels, and accessible copy controls. */
import React, { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ProviderTranscript } from "../providers/adapter";
import { placeWebCitations } from "./web-citations";
import { webCitations } from "../execution/verified-sources";
import { placeLocalCitations, type LocalCitation } from "./answer-citations";

/** No relative URL should navigate the privileged extension document. */
export function safeMarkdownUrl(value: string): string {
  if (/\s|[\u0000-\u001f\u007f]/u.test(value)) return "";
  if (value.startsWith("#") && value.length > 1) return value;
  try {
    const url = new URL(value);
    return ["https:", "http:", "mailto:"].includes(url.protocol) ? value : "";
  } catch { return ""; }
}

/** Copy supplied text and ignore attempts invalidated by new text or unmounting. */
export function CopyButton({ text, label = "Copy answer" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  // Generation numbers stop slow clipboard responses from updating a newer button state.
  const attempt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    attempt.current++;
    clearTimeout(timer.current);
    setState("idle");
    return () => { attempt.current++; clearTimeout(timer.current); };
  }, [text]);

  /** Keep a short success state while leaving failures visible for manual-copy recovery. */
  async function copy() {
    const current = ++attempt.current;
    clearTimeout(timer.current);
    setState("copying");
    try {
      await navigator.clipboard.writeText(text);
      if (current !== attempt.current) return;
      setState("copied");
      timer.current = setTimeout(() => setState("idle"), 1800);
    } catch {
      if (current === attempt.current) setState("failed");
    }
  }

  return <span className="copy-control">
    <button type="button" className="copy-button" data-state={state} title={label} disabled={!text || state === "copying"}
      aria-label={state === "copied" ? `${label} · Copied` : label}
      onClick={() => void copy()}>
      <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        {state === "copied" ? <path d="m4 10 4 4 8-8" /> : <><rect x="7" y="7" width="9" height="10" rx="2" /><path d="M5 13H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v1" /></>}
      </svg>
      <span>{state === "copied" ? "Copied" : state === "copying" ? "Copying" : label}</span>
    </button>
    <span className={state === "failed" ? "copy-error" : "sr-only"} role="status">
      {state === "failed" ? "Could not copy. Select the text and copy it manually." : state === "copied" ? "Copied to clipboard" : ""}
    </span>
  </span>;
}

// Per-answer contexts isolate footnote targets and supply evidence for citation validation.
const FootnotePrefix = createContext("");
/** A citation label and URL confirmed by persisted material or completed request evidence. */
export interface SourceReference { label: string; url: string }
const SourceReferences = createContext<SourceReference[] | undefined>(undefined);
interface CitationActions {
  sources: ReadonlyMap<string, LocalCitation>;
  open: (label: string, trigger: HTMLButtonElement) => void;
}
const LocalCitations = createContext<CitationActions | undefined>(undefined);
/** Flatten formatted link children before checking whether the label claims a tracked source ID. */
function childText(value: React.ReactNode): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(childText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(value)) return childText(value.props.children);
  return "";
}
// Custom renderers control navigation and remote resource loading while preserving readable Markdown.
const components: Components = {
  button({ node, children }) {
    const actions = useContext(LocalCitations);
    const label = node?.properties.dataCitation;
    const target = typeof label === "string" ? actions?.sources.get(label) : undefined;
    if (!actions || !target) return <span>{children}</span>;
    return <button type="button" className="answer-reference" title={target.title} aria-haspopup="dialog"
      aria-label={`View citation ${label} · ${target.title}`} onClick={event => actions.open(String(label), event.currentTarget)}>{children}</button>;
  },
  a({ href, children, title, ...props }) {
    const prefix = useContext(FootnotePrefix);
    const sources = useContext(SourceReferences);
    const safe = href ? safeMarkdownUrl(href) : "";
    if (!safe) return <span>{children}</span>;
    const label = childText(children).trim().replace(/^\[(.*)\]$/, "$1");
    const unverifiedAttachment = !safe.startsWith("#") && /^(?:[^\s:]+:)?A[1-9]\d*$/.test(label);
    // Source-shaped labels require both the recorded label and normalized URL to match.
    if (props.className !== "web-citation" && (unverifiedAttachment || sources && /^(?:[^\s:]+:)?[SE][1-9]\d*$/.test(label) && !sources.some(source => {
      try { return source.label === label && new URL(source.url).href === new URL(safe).href; } catch { return false; }
    }))) return <span title="This citation does not match a source used in this turn">{children} (unverified source)</span>;
    const local = safe.startsWith("#");
    return <a href={safe} title={title} className={props.className} target={local ? undefined : "_blank"} rel={local ? undefined : "noopener noreferrer"}
      id={props.id} aria-label={props["aria-label"]}
      aria-describedby={props["aria-describedby"] === "footnote-label" ? `${prefix}footnote-label` : props["aria-describedby"]}>{children}</a>;
  },
  // Keep the footnote heading consistent with links scoped to this answer.
  h2({ node: _node, id, ...props }) {
    const prefix = useContext(FootnotePrefix);
    return <h2 {...props} id={id === "footnote-label" ? `${prefix}footnote-label` : id} />;
  },
  // Explicit links avoid automatically fetching remote images when an answer is viewed.
  img({ src, alt }) {
    const href = typeof src === "string" ? safeMarkdownUrl(src) : "";
    return href && !href.startsWith("#")
      ? <a className="markdown-image-link" href={href} target="_blank" rel="noopener noreferrer">Image · {alt || "Open image"}</a>
      : <span className="markdown-image-link">Image · {alt || "Link unavailable"}</span>;
  },
  // Read literal fenced-code text from the AST for faithful display and clipboard contents.
  pre({ node, children }) {
    const code = node?.children.find(child => child.type === "element" && child.tagName === "code");
    if (!code || code.type !== "element") return <pre tabIndex={0}>{children}</pre>;
    const text = code.children.map(child => child.type === "text" ? child.value : "").join("").replace(/\n$/, "");
    const classes = Array.isArray(code.properties.className) ? code.properties.className : [];
    const language = String(classes.find(value => String(value).startsWith("language-")) ?? "").slice(9, 49);
    return <div className="code-block">
      <div className="code-toolbar"><span className="code-language">{language || "Code"}</span><CopyButton text={text} label="Copy code" /></div>
      <pre tabIndex={0} aria-label={language ? `${language} code` : "Code"}><code>{text}</code></pre>
    </div>;
  },
  // Wide tables scroll in a keyboard-focusable region instead of widening the panel.
  table({ children }) {
    return <div className="markdown-table-scroll" tabIndex={0} role="region" aria-label="Table, scroll horizontally"><table>{children}</table></div>;
  },
};
const plugins = [remarkGfm];

/** Fade appended characters without delaying Markdown or splitting its links, code, and citations. */
function useStreamingText(streaming?: boolean) {
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = body.current;
    if (!streaming || !element || !globalThis.CSS?.highlights || typeof Highlight === "undefined") return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce), (forced-colors: active)");
    const name = "p2m-stream";
    const ink = new Highlight();
    let fade: Animation | undefined;
    const clear = () => {
      if (CSS.highlights.get(name) === ink) CSS.highlights.delete(name);
      ink.clear();
    };
    // New blocks have their own entrance. Only an existing text node's new suffix needs a range.
    const observer = new MutationObserver(records => {
      if (reduced.matches || !element.getClientRects().length) return;
      fade?.cancel();
      clear();
      for (const { target, oldValue } of records) {
        if (!oldValue || !target.nodeValue?.startsWith(oldValue) || target.nodeValue === oldValue) continue;
        const range = new Range();
        range.setStart(target, oldValue.length);
        range.setEnd(target, target.nodeValue.length);
        ink.add(range);
      }
      if (!ink.size) return;
      CSS.highlights.set(name, ink);
      fade = element.animate({ "--stream-ink": ["20%", "100%"] }, { duration: 200, easing: "ease-out" });
      fade.onfinish = clear;
    });
    observer.observe(element, { subtree: true, characterData: true, characterDataOldValue: true });
    return () => { observer.disconnect(); fade?.cancel(); clear(); };
  }, [streaming]);
  return body;
}

/** Memoize answers, disable raw HTML, and scope footnotes and source verification to each message. */
export const MarkdownAnswer = memo(function MarkdownAnswer({ text, streaming, sourceReferences, transcript, localCitations }: {
  text: string; streaming?: boolean; sourceReferences?: SourceReference[]; transcript?: ProviderTranscript; localCitations?: CitationActions;
}) {
  const body = useStreamingText(streaming);
  // Unique footnote IDs prevent answers from jumping to another message's notes.
  const prefix = `answer-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}-`;
  const citations = webCitations(transcript, text);
  const transforms: NonNullable<React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"]> = [];
  if (citations.length) transforms.push([placeWebCitations, citations]);
  if (localCitations?.sources.size) transforms.push([placeLocalCitations, localCitations.sources]);
  return <FootnotePrefix.Provider value={prefix}><SourceReferences.Provider value={sourceReferences}><LocalCitations.Provider value={localCitations}>
    <div className="markdown-body" ref={body}><ReactMarkdown remarkPlugins={plugins} components={components} rehypePlugins={transforms}
      skipHtml urlTransform={safeMarkdownUrl} remarkRehypeOptions={{ clobberPrefix: prefix, footnoteLabel: "Footnotes", footnoteBackLabel: "Back to reference" }}>{text}</ReactMarkdown></div>
  </LocalCitations.Provider></SourceReferences.Provider></FootnotePrefix.Provider>;
});
