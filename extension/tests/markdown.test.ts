/** Static-render regressions for Markdown fidelity, safe navigation, citation verification, and accessibility. */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownAnswer, CopyButton, safeMarkdownUrl } from "../src/ui/markdown";
import type { ProviderTranscript } from "../src/providers/adapter";

// Exercise the production Markdown component without mounting a browser or loading remote assets.
const render = (text: string) => renderToStaticMarkup(React.createElement(MarkdownAnswer, { text }));

test("source-shaped links require the actual turn-scoped label and URL, ordinary links stay navigable", () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownAnswer, {
    text: "[E1](https://docs.example.com/wrong) [E999](https://docs.example.com/unknown) [**E999**](https://docs.example.com/unknown) [`E999`](https://docs.example.com/unknown) [prior:E2](https://docs.example.com/read) [Documentation home](https://docs.example.com/)",
    sourceReferences: [{ label: "E1", url: "https://docs.example.com/right" }, { label: "prior:E2", url: "https://docs.example.com/read" }],
  }));
  assert.doesNotMatch(html, /href="https:\/\/docs.example.com\/(?:wrong|unknown)"/);
  assert.match(html, /href="https:\/\/docs.example.com\/read"/);
  assert.match(html, /href="https:\/\/docs.example.com\/"/);
  assert.equal((html.match(/unverified source/g) ?? []).length, 4);
});

test("a provider-annotated Markdown link remains a single clickable citation", () => {
  const url = "https://docs.example.org/read", linked = `[E1](${url})`, text = linked + " and [E2](https://unverified.org)";
  const transcript: ProviderTranscript = { protocol: "siwc", pendingCalls: [], items: [{
    type: "message", role: "assistant", content: [{ type: "output_text", text,
      annotations: [{ type: "url_citation", title: "Official guide", url, start_index: 0, end_index: linked.length }] }],
  }] };
  const html = renderToStaticMarkup(React.createElement(MarkdownAnswer, { text, transcript, sourceReferences: [] }));
  assert.match(html, /href="https:\/\/docs.example.org\/read"[^>]*class="web-citation"[^>]*>E1<\/a>/);
  assert.equal((html.match(/<a /g) ?? []).length, 1);
  assert.doesNotMatch(html, /href="https:\/\/unverified.org/);
});

test("Markdown renders headings, emphasis, lists, links and GFM tables", () => {
  const html = render("## Explanation\n\nHere is **emphasis** and `inline`.\n\n- First item\n- Second item\n\n[Docs](https://example.org/docs)\n\n| Parameter | Value |\n| --- | --- |\n| name | value |");
  for (const content of ["<h2>Explanation</h2>", "<strong>emphasis</strong>", "<code>inline</code>", "<ul>", "<li>First item</li>", "<table>", "<th>Parameter</th>", "<td>value</td>"]) assert.ok(html.includes(content), content);
  assert.match(html, /href="https:\/\/example\.org\/docs"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);
  assert.match(html, /class="markdown-table-scroll"[^>]*tabindex="0"/);
});

// Adversarial markup is intentionally literal code and must remain escaped in the rendered output.
test("fenced and indented code preserve literal text and supply accessible copy controls", () => {
  const html = render("```typescript\nconst html = '<img src=x onerror=alert(1)>';\n  // Indentation\n```\n\n    indented();");
  assert.equal((html.match(/class="code-block"/g) ?? []).length, 2);
  assert.equal((html.match(/aria-label="Copy code"/g) ?? []).length, 2);
  assert.match(html, /class="code-language">typescript</);
  assert.match(html, /aria-label="typescript code"/);
  assert.match(html, /\n  \/\/ Indentation/);
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("<code>indented();</code>"));
});

// Real streams may stop mid-fence; the partial answer must remain readable and copyable.
test("partially streamed Markdown keeps visible content without requiring a closing fence", () => {
  const html = render("Here is the answer.\n\n```js\nconst count = 1;\nconsole.log(");
  assert.ok(html.includes("Here is the answer."));
  assert.ok(html.includes("const count = 1;\nconsole.log("));
  assert.match(html, /aria-label="Copy code"/);
});

test("HTML, event handlers and unsafe destinations never become active DOM", () => {
  const html = render('<script>alert(1)</script>\n\n<img src="https://tracker.example/pixel" onerror="alert(1)">\n\n[x](javascript:alert%281%29) [data](data:text/html,evil) [extension](chrome-extension://abc/index.html) [relative](./settings) [protocol-relative](//tracker.example)');
  for (const forbidden of ["<script", "<img", "onerror=", "href=", "javascript:", "chrome-extension:", "data:text"]) assert.ok(!html.includes(forbidden), forbidden);
  assert.ok(html.includes("<span>x</span>"));
});

test("Markdown images render as explicit links and do not load remote content", () => {
  const html = render("![Chart](https://images.example/chart.png)\n\n![Invalid image](data:image/svg+xml,evil)");
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("<link"));
  assert.ok(!html.includes("src="));
  assert.match(html, /href="https:\/\/images\.example\/chart\.png"/);
  assert.ok(html.includes("Image · Chart"));
  assert.ok(html.includes("Image · Invalid image"));
});

test("link policy rejects encoded scheme confusion and extension navigation", () => {
  for (const link of ["javascript:alert(1)", "java\nscript:alert(1)", " javascript:alert(1)", "data:text/html,x", "file:///tmp/x", "//example.com", "/settings", "settings", "#bad space", "https://safe.example\n.evil.example"]) assert.equal(safeMarkdownUrl(link), "", link);
  for (const link of ["https://example.com/a?b=c#d", "http://localhost:3000", "mailto:hello@example.com", "#answer-a-fn-1"]) assert.equal(safeMarkdownUrl(link), link);
});

// Repeated footnote numbers in different answers must resolve to different DOM targets.
test("footnotes stay unique across answers and remain local links", () => {
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null,
    React.createElement(MarkdownAnswer, { text: "First note[^1]\n\n[^1]: First footnote" }),
    React.createElement(MarkdownAnswer, { text: "Second note[^1]\n\n[^1]: Second footnote" })));
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(html.includes("First footnote"));
  assert.ok(html.includes("Second footnote"));
  for (const match of html.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(match[1]), `missing destination ${match[1]}`);
});

test("answer copy is explicitly labelled and unavailable for empty content", () => {
  const html = renderToStaticMarkup(React.createElement(CopyButton, { text: "" }));
  assert.match(html, /disabled=""/);
  assert.match(html, /aria-label="Copy answer"/);
  assert.match(html, /role="status"/);
});
