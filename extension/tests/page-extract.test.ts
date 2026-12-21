/** Verify bounded DOM extraction, literal selections, and exact source relocation. */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import vm from "node:vm";
import { pageDocumentAction, type PageDocumentAction } from "../src/pages/extract";

import { capture, dom, selectRange, selectSingleNode, url } from "./fixtures/page-dom";

const scope = { kind: "selection" as const, complete: true, description: "saved selection" };

test("page capture preserves code indentation, headings, actual links and explicit scope", async () => {
  dom('<nav>Navigation</nav><main><h1>API v2</h1><p>Hello <a href="/guide/ref">reference</a>.</p><pre><code>function x() {\n\treturn 1;\n  // Two spaces\n}</code></pre></main><footer>Footer</footer>');
  const value = capture(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }));
  assert.match(value.text, /# API v2/);
  assert.match(value.text, /\[reference\]\(https:\/\/docs\.example\.test\/guide\/ref\)/);
  assert.match(value.text, /function x\(\) \{\n\treturn 1;\n  \/\/ Two spaces\n\}/);
  assert.ok(!value.text.includes("Navigation"));
  assert.ok(!value.text.includes("Footer"));
  assert.equal(value.title, "Guide v2");
  assert.equal(value.scope.kind, "main");
  assert.equal(value.scope.complete, true);
  assert.match(value.scope.description, /loaded/);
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

test("MathJax 4 CHTML aria-hidden formulas are preserved in selection, relocation and whole-page capture", async () => {
  const math = (glyph: string, latex: string) =>
    `<mjx-container class="MathJax" jax="CHTML"><mjx-math data-latex="${latex}" aria-hidden="true">` +
    `<mjx-mi><mjx-c style="clip-path: polygon(-19.12px -2px, calc(100% + 19.12px) -2px, calc(100% + 19.12px) calc(100% + 2px), -19.12px calc(100% + 2px)) padding-box">${glyph}</mjx-c></mjx-mi>` +
    `</mjx-math><mjx-speech aria-label="${latex}" role="img"></mjx-speech></mjx-container>`;
  const fixture = dom(`<main><p>前缀。此时第 0－63 维作为 ${math("𝒒", "\\boldsymbol{q}")} 向量，64－127 维作为 ${math("𝒌", "\\boldsymbol{k}")} 向量，而 128－192 维作为 ${math("𝒗", "\\boldsymbol{v}")} 向量。后缀</p></main>`);
  const page = capture(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }));
  assert.equal(page.text, "前缀。此时第 0－63 维作为 𝒒 向量，64－127 维作为 𝒌 向量，而 128－192 维作为 𝒗 向量。后缀");

  const p = fixture.document.querySelector("p")!;
  const startNode = p.firstChild as Text;
  const endNode = p.lastChild as Text;
  const expected = "此时第 0－63 维作为 𝒒 向量，64－127 维作为 𝒌 向量，而 128－192 维作为 𝒗 向量。";
  selectRange(fixture, startNode, 3, endNode, endNode.data.length - 2);
  const selected = capture(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url }));
  assert.equal(selected.text, expected);
  assert.equal(selected.anchor?.exact, expected);
  assert.equal(selected.anchor?.prefix, "前缀。");
  assert.equal(selected.anchor?.suffix, "后缀");
  const withHint = capture(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url, expectedSelection: expected }));
  assert.equal(withHint.text, expected);
  assert.deepEqual(await pageDocumentAction({ action: "locate", expectedUrl: url, text: selected.text, scope: selected.scope, anchor: selected.anchor }), { ok: true, status: "located" });
});

test("KaTeX/MathJax assistive copies, sr-only clipped text and decorative aria-hidden icons stay excluded", async () => {
  const fixture = dom(
    '<main><p>值 ' +
    '<span class="katex"><span class="katex-mathml"><math><mi>x</mi><annotation encoding="application/x-tex">HIDDEN_TEX</annotation></math></span>' +
    '<span class="katex-html" aria-hidden="true"><span>x</span></span></span>' +
    ' 和 <mjx-container class="MathJax"><mjx-math aria-hidden="true"><mjx-c>y</mjx-c></mjx-math><mjx-assistive-mml><math><mi>HIDDEN_MML</mi></math></mjx-assistive-mml></mjx-container>' +
    '<span aria-hidden="true">DECORATIVE_ICON</span>' +
    '<span style="position:absolute;clip:rect(0px, 0px, 0px, 0px);width:1px;height:1px;overflow:hidden">SR_ONLY_SECRET</span>' +
    '<mjx-container style="display:none"><mjx-math aria-hidden="true"><mjx-c>HIDDEN_MATH</mjx-c></mjx-math></mjx-container>' +
    ' 结束</p></main>',
  );
  const page = capture(await pageDocumentAction({ action: "capture", mode: "page", expectedUrl: url }));
  assert.ok(page.text.includes("值 x 和 y 结束"), page.text);
  for (const leak of ["HIDDEN_TEX", "HIDDEN_MML", "DECORATIVE_ICON", "SR_ONLY_SECRET", "HIDDEN_MATH"]) {
    assert.ok(!page.text.includes(leak), leak);
  }
  const p = fixture.document.querySelector("p")!;
  const startNode = p.firstChild as Text;
  const endNode = p.lastChild as Text;
  selectRange(fixture, startNode, 0, endNode, endNode.data.length, "值 xHIDDEN_TEX x 和 yHIDDEN_MML DECORATIVE_ICON SR_ONLY_SECRET 结束");
  const selected = capture(await pageDocumentAction({
    action: "capture", mode: "selection", expectedUrl: url,
    expectedSelection: "值 xHIDDEN_TEX x 和 yHIDDEN_MML DECORATIVE_ICON SR_ONLY_SECRET 结束",
  }));
  assert.ok(selected.text.includes("值 x 和 y"));
  assert.ok(selected.text.endsWith("结束"));
  for (const leak of ["HIDDEN_TEX", "HIDDEN_MML", "SR_ONLY_SECRET", "HIDDEN_MATH"]) {
    assert.ok(!selected.text.includes(leak), leak);
  }
  assert.equal(selected.selectionText, "值 xHIDDEN_TEX x 和 yHIDDEN_MML DECORATIVE_ICON SR_ONLY_SECRET 结束");
});

test("selection crossing skipped inline controls or hidden spans succeeds without leaking them and still rejects mid-hash visibility edits", async () => {
  const fixture = dom('<main><p>Before <span id="secret" style="display:none">SECRET</span><script type="math/tex">TEX</script> after.</p><pre><button>Copy</button><code>const a = 1;</code></pre></main>');
  const p = fixture.document.querySelector("p")!;
  selectRange(fixture, p.firstChild as Text, 0, p.lastChild as Text, (p.lastChild as Text).data.length, "Before after.");
  const quote = capture(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url, expectedSelection: "Before after." }));
  assert.equal(quote.text, "Before  after.");
  assert.ok(!quote.text.includes("SECRET") && !quote.text.includes("TEX"));

  const buttonText = fixture.document.querySelector("button")!.firstChild as Text;
  const codeText = fixture.document.querySelector("code")!.firstChild as Text;
  selectRange(fixture, buttonText, 0, codeText, codeText.data.length, "Copy const a = 1;");
  const codeQuote = capture(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url, expectedSelection: "Copy const a = 1;" }));
  assert.equal(codeQuote.text, "const a = 1;");
  assert.equal(codeQuote.selectionText, "Copy const a = 1;");
  assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url, expectedSelection: "const a = 2;" }), { ok: false, error: "selection_changed" });

  // Hiding a selected visible span during async hashing invalidates the snapshot.
  const fixture2 = dom('<main><p>Start <span id="mid">middle</span> end</p></main>');
  const p2 = fixture2.document.querySelector("p")!;
  selectRange(fixture2, p2.firstChild as Text, 0, p2.lastChild as Text, (p2.lastChild as Text).data.length);
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  try {
    crypto.subtle.digest = (async (...args: Parameters<typeof originalDigest>) => {
      const hash = await originalDigest(...args);
      (fixture2.document.querySelector("#mid") as HTMLElement).style.display = "none";
      return hash;
    }) as typeof crypto.subtle.digest;
    assert.deepEqual(await pageDocumentAction({ action: "capture", mode: "selection", expectedUrl: url }), { ok: false, error: "selection_changed" });
  } finally { crypto.subtle.digest = originalDigest; }
});
