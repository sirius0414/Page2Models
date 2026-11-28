/** Verify bounded DOM extraction, literal selections, and exact source relocation. */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import vm from "node:vm";
import { pageDocumentAction, type PageDocumentAction } from "../src/pages/extract";

import { capture, dom, selectSingleNode, url } from "./fixtures/page-dom";

const scope = { kind: "selection" as const, complete: true, description: "saved selection" };

test("page capture preserves code indentation, headings, actual links and explicit scope", async () => {
  dom('<nav>Navigation</nav><main><h1>API v2</h1><p>Hello <a href="/guide/ref">reference</a>.</p><pre><code>function x() {\n\treturn 1;\n  // 两格\n}</code></pre></main><footer>Footer</footer>');
  const value = capture(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }));
  assert.match(value.text, /# API v2/);
  assert.match(value.text, /\[reference\]\(https:\/\/docs\.example\.test\/guide\/ref\)/);
  assert.match(value.text, /function x\(\) \{\n\treturn 1;\n  \/\/ 两格\n\}/);
  assert.ok(!value.text.includes("Navigation"));
  assert.ok(!value.text.includes("Footer"));
  assert.equal(value.title, "Guide v2");
  assert.equal(value.scope.kind, "main");
  assert.equal(value.scope.complete, true);
  assert.match(value.scope.description, /当前已加载/);
  assert.equal(value.contentHash, createHash("sha256").update(value.text).digest("hex"));
});

test("page content is text only; scripts, forms, hidden content and unsafe links are excluded", async () => {
  dom('<main><p>Visible <a href="javascript:alert(1)">label</a></p><script>globalThis.__p2mInjected = true</script><style>SECRET_STYLE</style><form>PRIVATE_FORM<input value="password"></form><p hidden>HIDDEN</p><p style="display:none">CSS_HIDDEN</p><pre>&lt;script&gt;literal code&lt;/script&gt;</pre></main>');
  const value = capture(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }));
  assert.ok(value.text.includes("Visible label"));
  assert.ok(value.text.includes("<script>literal code</script>"));
  for (const marker of ["globalThis", "SECRET_STYLE", "PRIVATE_FORM", "password", "HIDDEN", "javascript:"]) assert.ok(!value.text.includes(marker), marker);
  assert.equal((globalThis as Record<string, unknown>).__p2mInjected, undefined);
});

test("visible text survives omitted regions while size budgets still reject truncated material", async () => {
  for (const [fragment, omitted] of [
    ['<iframe src="/frame"></iframe>', { embedded: 1 }],
    ['<details><summary>More</summary>Hidden chapter</details>', { collapsed: 1 }],
    ['<div data-virtualized="true">Only row one</div>', { virtualized: 1 }],
    ['<div role="grid" aria-rowcount="20"><div role="row">One</div></div>', { virtualized: 1 }],
  ] as const) {
    dom(`<main><p>Introduction</p>${fragment}</main>`);
    const value = capture(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }));
    assert.equal(value.scope.complete, false);
    assert.deepEqual(value.scope.omitted, omitted);
    assert.ok(value.text.includes("Introduction"));
  }
  dom("<main><p>1234567890</p></main>");
  assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url, maxChars: 5 }), { ok: false, error: "page_budget_exceeded" });
});

test("URL identity and unsupported document type are checked before body extraction", async () => {
  const fixture = dom("<main>Never read</main>");
  assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: "https://docs.example.test/other" }), { ok: false, error: "document_changed" });
  Object.defineProperty(fixture.document, "contentType", { value: "application/pdf" });
  assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }), { ok: false, error: "page_unsupported" });
});

test("selection retains literal indentation and contextual anchors, without reading full page into material", async () => {
  const fixture = dom('<main><p>Before context</p><pre>  const one = 1;\n    return one;</pre><p>After context</p></main>');
  selectSingleNode(fixture, "pre");
  const value = capture(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url }));
  assert.equal(value.text, "  const one = 1;\n    return one;");
  assert.equal(value.scope.kind, "selection");
  assert.equal(value.anchor?.prefix, "Before context");
  assert.equal(value.anchor?.suffix, "After context");
  assert.equal(value.anchor?.exact, value.text);
  assert.equal(value.anchor?.start, "Before context".length);
  assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url, expectedSelection: "different selection" }), { ok: false, error: "selection_changed" });
});

test("lost selection never guesses a range or falls back to the full page", async () => {
  dom("<main><p>Some text</p></main>");
  assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url }), { ok: false, error: "selection_lost" });
});

test("source locator requires one exact quote with matching saved context", async () => {
  let fixture = dom("<main><p>repeat</p><p>repeat</p></main>");
  const input: PageDocumentAction = { action: "locate", expectedUrl: url, text: "repeat", scope, anchor: { exact: "repeat", prefix: "", suffix: "", start: 0, end: 6 } };
  assert.deepEqual(await pageDocumentAction(input), { ok: true, status: "ambiguous" });
  assert.equal(fixture.highlights.size, 0);
  fixture = dom("<main><p>before unique after</p></main>");
  assert.deepEqual(await pageDocumentAction({ ...input, text: "unique", anchor: { exact: "unique", prefix: "before ", suffix: " after", start: 7, end: 13 } }), { ok: true, status: "located" });
  assert.equal(fixture.highlights.size, 1);
  assert.equal(fixture.scrolled(), true);
  fixture = dom("<main><p>changed unique after</p></main>");
  assert.deepEqual(await pageDocumentAction({ ...input, text: "unique", anchor: { exact: "unique", prefix: "before ", suffix: " after", start: 7, end: 13 } }), { ok: true, status: "changed" });
  assert.equal(fixture.highlights.size, 0);
});

test("changed page snapshot falls back without highlighting, while unchanged snapshot locates", async () => {
  const fixture = dom("<main><h1>Heading</h1><p>Original paragraph</p></main>");
  const value = capture(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }));
  assert.deepEqual(await pageDocumentAction({ action: "locate", expectedUrl: url, text: value.text, scope: value.scope }), { ok: true, status: "located" });
  fixture.document.querySelector("p")!.textContent = "Changed paragraph";
  assert.deepEqual(await pageDocumentAction({ action: "locate", expectedUrl: url, text: value.text, scope: value.scope }), { ok: true, status: "changed" });
  assert.equal(fixture.highlights.size, 0);
});

// Execute the built function in a separate VM to detect accidental module-closure dependencies.
test("production bundled injection works after serialization with no module closure", async () => {
  const fixture = dom("<main><h1>Standalone</h1><pre>  code();</pre></main>");
  const bundled = await build({ entryPoints: ["extension/src/pages/extract.ts"], bundle: true, format: "iife", globalName: "Extractor", target: "chrome120", write: false });
  const exported = vm.runInNewContext(`${bundled.outputFiles[0].text}; Extractor.pageDocumentAction`, fixture.globals);
  const isolated = vm.runInNewContext(`(${exported.toString()})`, fixture.globals) as typeof pageDocumentAction;
  const value = capture(await isolated({ action: "capture", mode: "page", expectedUrl: url }));
  assert.ok(value.text.includes("Standalone"));
  assert.ok(value.text.includes("  code();"));
});

// Hashing is an asynchronous boundary where navigation or page edits can invalidate a snapshot.
test("capture rechecks document URL and body after asynchronous hashing", async () => {
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  try {
    let fixture = dom("<main><p>Version one</p></main>");
    crypto.subtle.digest = (async (...args: Parameters<typeof originalDigest>) => {
      const hash = await originalDigest(...args);
      fixture.globals.location.pathname = "/different-document";
      return hash;
    }) as typeof crypto.subtle.digest;
    assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }), { ok: false, error: "document_changed" });
    fixture = dom("<main><p>Version one</p></main>");
    crypto.subtle.digest = (async (...args: Parameters<typeof originalDigest>) => {
      const hash = await originalDigest(...args);
      fixture.document.querySelector("p")!.textContent = "Version two";
      return hash;
    }) as typeof crypto.subtle.digest;
    assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }), { ok: false, error: "page_changed" });
  } finally { crypto.subtle.digest = originalDigest; }
});


test("source highlights clear on DOM mutation and successive lookups replace observers", async () => {
  const fixture = dom("<main><p>Stable quote</p></main>");
  const value = capture(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }));
  const input: PageDocumentAction = { action: "locate", expectedUrl: url, text: value.text, scope: value.scope };
  assert.deepEqual(await pageDocumentAction(input), { ok: true, status: "located" });
  assert.equal(fixture.observers.filter(observer => observer.active).length, 1);
  assert.deepEqual(await pageDocumentAction(input), { ok: true, status: "located" });
  assert.equal(fixture.observers.filter(observer => observer.active).length, 1);
  fixture.observers.find(observer => observer.active)!.callback();
  assert.equal(fixture.highlights.size, 0);
  assert.equal(fixture.observers.filter(observer => observer.active).length, 0);
  assert.deepEqual(await pageDocumentAction(input), { ok: true, status: "located" });
  assert.deepEqual(await pageDocumentAction({ ...input, expectedUrl: "https://docs.example.test/elsewhere" }), { ok: false, error: "document_changed" });
  assert.equal(fixture.highlights.size, 0);
  assert.equal(fixture.observers.filter(observer => observer.active).length, 0);
});

test("intentional selections can quote visible notes, headers and navigation without reading them as full-page chrome", async () => {
  for (const tag of ["aside", "header", "nav"]) {
    const fixture = dom(`<${tag}>  Explicit selected text</${tag}><main><p>Body text</p></main>`);
    selectSingleNode(fixture, tag);
    const selected = capture(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url }));
    assert.equal(selected.text, "  Explicit selected text");
    assert.deepEqual(await pageDocumentAction({ action: "locate", expectedUrl: url, text: selected.text, scope: selected.scope, anchor: selected.anchor }), { ok: true, status: "located" });
    const page = capture(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }));
    assert.equal(page.text, "Body text");
  }
});

test("document headers and notes within semantic main are captured, unlike site navigation", async () => {
  dom('<header>Site title</header><main><header><h1>Document title</h1></header><p>Body</p><aside>Important note</aside><nav>Local navigation</nav></main>');
  const value = capture(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }));
  assert.ok(value.text.includes("# Document title"));
  assert.ok(value.text.includes("Important note"));
  assert.ok(!value.text.includes("Site title"));
  assert.ok(!value.text.includes("Local navigation"));
});

test("page serialization enforces the node budget", async () => {
  dom(`<main>${"<span></span>".repeat(50_001)}</main>`);
  assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }), { ok: false, error: "page_node_budget_exceeded" });
});

test("context-menu whitespace hint accepts the same code Range without changing original indentation", async () => {
  const fixture = dom('<main><pre>if (fd == -1) {\n    return -1;\n}\n</pre></main>');
  selectSingleNode(fixture, "pre");
  const value = capture(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url, expectedSelection: "if (fd == -1) { return -1; }" }));
  assert.equal(value.text, "if (fd == -1) {\n    return -1;\n}\n");
  assert.equal(value.anchor?.exact, value.text);
  assert.equal(value.contentHash, createHash("sha256").update(value.text).digest("hex"));
  assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url, expectedSelection: "if (fd == -1) { return +1; }" }), { ok: false, error: "selection_changed" });
});

// Equal quote text is insufficient when the selected DOM boundaries change during hashing.
test("a same-text Range change during hashing is rejected instead of using the event hint to guess", async () => {
  const fixture = dom("<main><pre id='first'>  same code</pre><pre id='second'>  same code</pre></main>");
  selectSingleNode(fixture, "#first");
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  try {
    crypto.subtle.digest = (async (...args: Parameters<typeof originalDigest>) => {
      const hash = await originalDigest(...args);
      selectSingleNode(fixture, "#second");
      return hash;
    }) as typeof crypto.subtle.digest;
    assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url, expectedSelection: "same code" }), { ok: false, error: "selection_changed" });
  } finally { crypto.subtle.digest = originalDigest; }
});
