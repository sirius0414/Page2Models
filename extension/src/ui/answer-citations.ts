import type { Element, Root } from "hast";

export interface LocalCitation { title: string; sourceUrl?: string; url?: string }

function citation(label: string): Element {
  return { type: "element", tagName: "button", properties: { dataCitation: label },
    children: [{ type: "text", value: "[" + label + "]" }] };
}

/** Link only exact labels belonging to this answer. Code and provider annotations stay intact. */
export function placeLocalCitations(sources: ReadonlyMap<string, LocalCitation>) {
  return (tree: Root) => {
    function visit(parent: Root | Element) {
      const result: Element["children"] = [];
      for (const node of parent.children) {
        if (node.type === "doctype") continue;
        if (node.type === "element" && node.tagName === "a") {
          const text = node.children.length === 1 && node.children[0].type === "text" ? node.children[0].value.trim() : "";
          const label = /^\[([AS][1-9]\d*)\]$/.exec(text)?.[1] ?? text;
          const local = sources.get(label);
          const annotated = Array.isArray(node.properties.className) && node.properties.className.includes("web-citation");
          const href = String(node.properties.href ?? "");
          const sourceUrl = local?.sourceUrl ?? local?.url;
          let matchesPage = !sourceUrl || href === "#" + label;
          if (sourceUrl && !matchesPage) {
            try { matchesPage = new URL(href).href === new URL(sourceUrl).href; } catch { /* An unverified link stays with the Markdown link policy. */ }
          }
          result.push(local && !annotated && matchesPage ? citation(label) : node);
        } else if (node.type === "text") {
          let start = 0;
          for (const match of node.value.matchAll(/\[([AS][1-9]\d*)\]/g)) {
            if (!sources.has(match[1]) || node.value[match.index - 1] === ":") continue;
            if (match.index > start) result.push({ type: "text", value: node.value.slice(start, match.index) });
            result.push(citation(match[1]));
            start = match.index + match[0].length;
          }
          if (!start) result.push(node);
          else if (start < node.value.length) result.push({ type: "text", value: node.value.slice(start) });
        } else {
          if (node.type === "element" && !["pre", "code", "button"].includes(node.tagName)) visit(node);
          result.push(node);
        }
      }
      parent.children = result;
    }
    visit(tree);
  };
}
