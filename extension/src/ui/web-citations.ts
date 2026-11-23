/** Place the provider's URL annotations in the rendered answer without changing its Markdown or saved text. */
import type { Element, Root } from "hast";
import type { ProviderTranscript } from "../providers/adapter";

interface CitationLink { end: number; url: string; title: string }

/** Responses offsets belong to one output_text part. A turn may contain several parts and requests. */
export function webCitations(transcript: ProviderTranscript | undefined, answer: string): CitationLink[] {
  if (!transcript || transcript.protocol === "chat-completions") return [];
  const links: CitationLink[] = [];
  let cursor = 0;
  for (const item of transcript.items) {
    if (item.type !== "message") continue;
    for (const part of item.content) {
      const text = part.type === "output_text" ? part.text : part.refusal;
      const start = answer.indexOf(text, cursor);
      if (start >= 0) cursor = start + text.length;
      if (part.type !== "output_text" || !part.annotations.length) continue;
      // Convert character indexes to the UTF-16 offsets used by the Markdown parser.
      let chars = 0, units = 0;
      for (const citation of [...part.annotations].sort((a, b) => a.end_index - b.end_index)) {
        while (chars < citation.end_index && units < text.length) {
          units += text.codePointAt(units)! > 0xffff ? 2 : 1;
          chars++;
        }
        // If the delivered text differs, keep the reference accessible after the answer.
        const end = start >= 0 && chars === citation.end_index ? start + units : Infinity;
        links.push({ end, url: citation.url, title: citation.title });
      }
    }
  }
  return links.sort((a, b) => a.end - b.end);
}

function citationAnchor(citation: CitationLink): Element {
  const host = new URL(citation.url).hostname;
  return { type: "element", tagName: "a",
    properties: { href: citation.url, title: citation.title, className: ["web-citation"], ariaLabel: `网页引用：${citation.title || host}` },
    children: [{ type: "text", value: host }] };
}

/** Insert links in the parsed tree so a citation cannot break a table, code fence, or Markdown link. */
export function placeWebCitations(citations: CitationLink[]) {
  return (tree: Root) => {
    let next = 0;
    function insert(parent: Root | Element) {
      const children: Element["children"] = [];
      const inline = parent.type === "root" || /^(p|li|td|th|h[1-6])$/.test(parent.tagName);
      for (const child of parent.children) {
        if (child.type === "doctype") continue;
        if (child.type === "element" && !["a", "pre", "code"].includes(child.tagName) && next < citations.length) insert(child);
        const start = child.position?.start.offset, end = child.position?.end.offset;
        if (!inline || start === undefined || end === undefined || !(citations[next]?.end <= end)) {
          children.push(child);
          continue;
        }
        // Escapes and entities can change a text node's length. In that case attach the link
        // after the node, just as for formatted spans, rather than splitting the wrong word.
        const plain = child.type === "text" && child.value.length === end - start;
        if (!plain) children.push(child);
        let from = 0;
        while (next < citations.length && citations[next].end <= end) {
          const citation = citations[next++];
          if (plain) {
            const cut = Math.max(0, citation.end - start);
            children.push({ type: "text", value: child.value.slice(from, cut) });
            from = cut;
          }
          // Markdown may already contain the exact link at the annotated position.
          const anchor = citationAnchor(citation);
          if (citation.end >= start && child.type === "element" && child.tagName === "a" && child.properties.href === citation.url) {
            Object.assign(child.properties, anchor.properties);
          } else children.push(anchor);
        }
        if (plain) children.push({ type: "text", value: child.value.slice(from) });
      }
      parent.children = children;
    }
    insert(tree);
    tree.children.push(...citations.slice(next).map(citationAnchor));
  };
}
