// The worker build is a data-only DOM implementation. It does not mount HTML,
// execute script, instantiate a browser frame or fetch linked resources.
import { DOMParser } from "linkedom/worker";
import { ToolError } from "./errors";
import { publicSourceUrl } from "./policy";
import type { SourceVersion } from "./types";

/** Convert supported public responses to bounded text without rendering their HTML. */
export function extractPublicDocument(body: string, url: string, contentType: string): { title: string; text: string } {
  if (["text/plain", "text/markdown"].includes(contentType)) {
    const text = body.trim();
    if (!text) throw new ToolError("source_unreadable");
    return { title: new URL(url).hostname, text };
  }
  if (!["text/html", "application/xhtml+xml"].includes(contentType)) throw new ToolError("source_content_type_unsupported");
  const started = Date.now();
  const document = new DOMParser().parseFromString(body, "text/html");
  if (Date.now() - started > 2000) throw new ToolError("source_parse_budget_exceeded");
  if (document.querySelector('input[type="password"],embed[type="application/pdf"],object[type="application/pdf"]')) throw new ToolError("source_private_or_pdf_unsupported");
  const root = document.querySelector('main,[role="main"],article') ?? document.body;
  if (!root) throw new ToolError("source_unreadable");
  const excluded = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "NAV", "HEADER", "FOOTER", "ASIDE", "FORM", "INPUT", "BUTTON", "TEXTAREA", "SELECT", "IFRAME", "EMBED", "OBJECT", "SVG", "CANVAS"]);
  const blocks = new Set(["P", "DIV", "MAIN", "ARTICLE", "SECTION", "BLOCKQUOTE", "LI", "UL", "OL", "TABLE", "TR", "PRE", "H1", "H2", "H3", "H4", "H5", "H6"]);
  let text = "", nodes = 0;
  const add = (part: string) => { text += part; if (text.length > 1_000_000) throw new ToolError("source_parse_budget_exceeded"); };
  const line = () => { if (text && !text.endsWith("\n")) add("\n"); };
  // Bound depth, node count, elapsed time, and output size independently.
  const walk = (node: Node, depth: number, pre: boolean) => {
    if (++nodes > 50_000 || depth > 200 || Date.now() - started > 2000) throw new ToolError("source_parse_budget_exceeded");
    if (node.nodeType === 3) { add(pre ? node.textContent ?? "" : (node.textContent ?? "").replace(/\s+/g, " ")); return; }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (excluded.has(element.tagName) || element.hasAttribute("hidden") || element.hasAttribute("inert") || element.getAttribute("aria-hidden") === "true" ||
        /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(element.getAttribute("style") ?? "")) return;
    if (element.tagName === "DETAILS" && !element.hasAttribute("open")) return;
    if (element.tagName === "BR") { add("\n"); return; }
    const block = blocks.has(element.tagName);
    if (block) line();
    if (element.tagName === "PRE") add("```\n");
    if (/^H[1-6]$/.test(element.tagName)) add(`${"#".repeat(Number(element.tagName[1]))} `);
    if (element.tagName === "LI") add("- ");
    let link: string | undefined;
    if (element.tagName === "A" && element.hasAttribute("href")) {
      try { link = publicSourceUrl(new URL(element.getAttribute("href")!, url).href); } catch { /* Keep only visible link text. */ }
    }
    if (link) add("[");
    for (const child of element.childNodes) walk(child, depth + 1, pre || element.tagName === "PRE");
    if (link) add(`](${link.replace(/[()\\\s]/g, value => encodeURIComponent(value))})`);
    if (element.tagName === "PRE") { line(); add("```\n"); }
    if (["TD", "TH"].includes(element.tagName)) add("\t");
    if (block) line();
  };
  walk(root as unknown as Node, 0, false);
  text = text.trim();
  if (text.length < 20) throw new ToolError("source_unreadable");
  return { title: (document.querySelector("title")?.textContent ?? "").slice(0, 2000), text };
}

/** Report narrow version evidence; requested product metadata does not prove a match. */
export function detectSourceVersion(url: string, text: string, product: string | null, requested: string | null): SourceVersion {
  // Dates, "latest" and arbitrary digits are deliberately not version evidence.
  const explicit = /\b(?:version|release)\s*[:=]?\s*v?(\d+(?:\.\d+){0,3}(?:[-+][\w.-]+)?)/i.exec(text.slice(0, 8000));
  const path = /\/(?:versions?\/)?v(\d+(?:\.\d+){0,3})(?:\/|$)/i.exec(new URL(url).pathname) ?? /\/(\d+\.\d+(?:\.\d+)?)(?:\/|$)/.exec(new URL(url).pathname);
  const detected = explicit?.[1] ?? path?.[1] ?? null;
  const normalized = requested?.replace(/^v/i, "");
  const match = !detected || !normalized ? "unknown" : detected === normalized ? "same" : "different";
  return { product, requested, detected, evidence: (explicit?.[0] ?? path?.[0] ?? "").slice(0, 300), confidence: explicit ? "explicit" : path ? "url" : "unknown", match };
}
