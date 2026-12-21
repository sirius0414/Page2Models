import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";
import { IDBFactory } from "fake-indexeddb";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pageDocumentAction } from "../src/pages/extract";
import { MaterialCard } from "../src/ui/materials";
import { createMaterialSnapshot, snapshotMaterial, type OmittedRegions } from "../src/materials/types";
import { prepareContext } from "../src/execution/context";
import { selectionFallback } from "../src/execution/preflight";
import { TurnRepository } from "../src/execution/repository";
import { ExecutionError } from "../src/execution/types";
import { capture, dom, selectSingleNode, url } from "./fixtures/page-dom";

const page = { action: "capture", mode: "page", expectedUrl: url } as const;
const selection = { ...page, mode: "selection" } as const;
const identity = { url, tabId: 7, frameId: 0, documentId: "guide", navigationEpoch: 1, documentKey: "guide" } as const;

test("open shadow content and assigned slots follow visible order for page and selection capture", async () => {
  const fixture = dom('<main><demo-doc><p slot="example">Slotted</p><p>Unassigned</p></demo-doc></main>');
  const root = fixture.document.querySelector("demo-doc")!.attachShadow({ mode: "open" });
  root.innerHTML = '<h2>Example</h2><slot name="example">Unused fallback</slot><nested-doc></nested-doc><nav>Navigation</nav>';
  const nested = root.querySelector("nested-doc")!.attachShadow({ mode: "open" });
  const code = "  first();\n    second();";
  nested.innerHTML = '<p style="display:none">Hidden<iframe></iframe></p><form>Private</form><script>Script</script><pre><code>' + code + '</code></pre>';
  const value = capture(await pageDocumentAction(page));
  assert.equal(value.scope.complete, true);
  assert.equal(value.text, "## Example\nSlotted\n```\n" + code + "\n```");
  const node = nested.querySelector("code")!.firstChild as Text;
  selectSingleNode(fixture, node);
  const quote = capture(await pageDocumentAction(selection));
  assert.equal(quote.text, code);
  assert.deepEqual(quote.anchor, { exact: code, prefix: "ExampleSlotted", suffix: "Navigation",
    start: "ExampleSlotted".length, end: "ExampleSlotted".length + code.length });
  assert.deepEqual(await pageDocumentAction({ action: "locate", expectedUrl: url, text: quote.text, scope: quote.scope, anchor: quote.anchor }), { ok: true, status: "unsupported" });
  assert.equal(fixture.highlights.size, 0);
});

test("a selection retargeted to an open shadow host recovers its exact composed range", async () => {
  const fixture = dom("<main><demo-doc></demo-doc></main>");
  const root = fixture.document.querySelector("demo-doc")!.attachShadow({ mode: "open" });
  root.innerHTML = "<p>Before <code>chosen()</code> After</p>";
  const node = root.querySelector("code")!.firstChild!;
  const bounds = { startContainer: node, endContainer: node, startOffset: 0, endOffset: 8 };
  fixture.globals.getSelection = () => ({ rangeCount: 1, isCollapsed: false,
    getRangeAt: () => { throw new Error("retargeted to host"); },
    getComposedRanges: ({ shadowRoots }: { shadowRoots: ShadowRoot[] }) => {
      assert.deepEqual(shadowRoots, [root]);
      return [bounds];
    },
  });
  Object.assign(globalThis, { getSelection: fixture.globals.getSelection });
  const quote = capture(await pageDocumentAction(selection));
  assert.deepEqual(quote.anchor, { exact: "chosen()", prefix: "Before ", suffix: " After", start: 7, end: 15 });
});

test("Chromium without composed ranges can resolve a retargeted selection inside its open root", async () => {
  const fixture = dom("<demo-doc></demo-doc>");
  const shadow = fixture.document.querySelector("demo-doc")!.attachShadow({ mode: "open" });
  shadow.innerHTML = "<pre>  legacy()</pre>";
  selectSingleNode(fixture, shadow.querySelector("pre")!.firstChild as Text);
  Object.assign(shadow, { getSelection: fixture.globals.getSelection });
  Object.assign(globalThis, { getSelection: () => ({ rangeCount: 1, isCollapsed: true, toString: () => "  legacy()",
    getRangeAt: () => ({ collapsed: true }) }) });
  assert.equal(capture(await pageDocumentAction(selection)).text, "  legacy()");
});

test("shadow descendants consume the same node allowance for page extraction and selection anchoring", async () => {
  const fixture = dom("<main><p>Chosen</p><demo-doc></demo-doc></main>");
  const shadow = fixture.document.querySelector("demo-doc")!.attachShadow({ mode: "open" });
  shadow.innerHTML = "<span></span>".repeat(50_001);
  selectSingleNode(fixture, "p");
  for (const input of [page, selection]) {
    assert.deepEqual(await pageDocumentAction(input), { ok: false, error: "page_node_budget_exceeded" });
  }
});

test("ARIA declared counts are compared with visible rows, items or direct non-presentation children", async () => {
  const rows = Array.from({ length: 20 }, (_, i) => `<tr role="row"><td>Row ${i + 1}</td></tr>`).join("");
  const fixture = dom(`<main><table aria-rowcount="20"><tbody>${rows}</tbody></table>
    <ul aria-setsize="2"><li>First</li><li>Second</li></ul>
    <div aria-setsize="1"><span>Direct</span><span role="presentation">Decoration</span></div>
    <div aria-rowcount="-1"></div><div aria-setsize="1.5"></div><div aria-setsize="unknown"></div></main>`);
  const full = capture(await pageDocumentAction(page));
  assert.equal(full.scope.complete, true);
  assert.equal(full.scope.omitted, undefined);
  assert.match(full.text, /Row 20/);
  fixture.document.querySelector("tr")!.setAttribute("hidden", "");
  const partial = capture(await pageDocumentAction(page));
  assert.equal(partial.scope.complete, false);
  assert.deepEqual(partial.scope.omitted, { virtualized: 1 });
  assert.match(partial.text, /Row 20/);
  fixture.document.querySelector("ul")!.setAttribute("aria-setsize", "3");
  fixture.document.querySelector('div[aria-setsize="1"]')!.setAttribute("aria-setsize", "2");
  assert.deepEqual(capture(await pageDocumentAction(page)).scope.omitted, { virtualized: 3 });
});

test("nested lists, tables and tree groups count rendered members only for their nearest owning collection", async () => {
  for (const markup of [
    '<ul aria-setsize="2"><li>Outer<ul><li>Nested</li></ul></li></ul>',
    '<table aria-rowcount="2"><tbody><tr><td>Outer<table><tr><td>Nested</td></tr></table></td></tr></tbody></table>',
    '<div role="tree"><div role="treeitem" aria-setsize="2">Outer<div role="group"><span role="treeitem" aria-setsize="1">Nested</span></div></div></div>',
  ]) {
    dom(`<main>${markup}</main>`);
    const { scope, text } = capture(await pageDocumentAction(page));
    assert.match(text, /Nested/);
    assert.equal(scope.complete, false);
    assert.deepEqual(scope.omitted, { virtualized: 1 });
  }
});

test("item-level aria-setsize describes the owning collection once", async () => {
  for (const markup of [
    '<ul><li aria-setsize="2">First</li><li aria-setsize="2">Second</li></ul>',
    '<div role="listbox"><div role="presentation"><span role="option" aria-setsize="2">First</span><span role="option" aria-setsize="2">Second</span></div></div>',
  ]) {
    const fixture = dom(`<main>${markup}</main>`);
    const full = capture(await pageDocumentAction(page));
    assert.equal(full.scope.complete, true);
    assert.deepEqual(full.scope.omitted ?? {}, {});
    fixture.document.querySelectorAll("[aria-setsize]").forEach(item => item.setAttribute("aria-setsize", "3"));
    const partial = capture(await pageDocumentAction(page));
    assert.equal(partial.scope.complete, false);
    assert.deepEqual(partial.scope.omitted, { virtualized: 1 });
  }
});

test("a landmark inside an unrendered region cannot redirect capture to hidden text", async () => {
  const fixture = dom("<demo-doc><main>Unassigned content</main></demo-doc>");
  const shadow = fixture.document.querySelector("demo-doc")!.attachShadow({ mode: "open" });
  shadow.innerHTML = "<p>Rendered content</p><canvas></canvas>";
  const host = capture(await pageDocumentAction(page));
  assert.equal(host.text, "Rendered content");
  assert.deepEqual(host.scope.omitted, { embedded: 1 });
  dom("<details><summary>Summary</summary><main>Closed content</main></details>");
  const details = capture(await pageDocumentAction(page));
  assert.equal(details.text, "Summary");
  assert.deepEqual(details.scope.omitted, { collapsed: 1 });
});

test("closed details preserve only the first summary and omissions describe distinct visible regions", async () => {
  const fixture = dom('<main><details>Closed body<iframe></iframe><summary>Usage</summary><summary>Second summary</summary></details>' +
    '<details open><summary>Open</summary><p>Visible body</p></details><span aria-expanded="false" aria-controls="api">API</span>' +
    '<iframe></iframe><object type="application/pdf"></object><embed><canvas>Canvas fallback</canvas>' +
    '<div hidden><canvas></canvas></div><nav><iframe></iframe></nav><button aria-expanded="false" aria-controls="b">Button</button>' +
    '<div data-virtualizer data-virtualized aria-rowcount="500"><div role="row">First row</div></div></main>');
  const value = capture(await pageDocumentAction(page));
  assert.equal(value.text, "Usage\nOpen\nVisible body\nAPI\nFirst row");
  assert.deepEqual(value.scope.omitted, { embedded: 4, collapsed: 3, virtualized: 1 });
  assert.match(value.scope.description, /4 embedded items, 3 collapsed sections, unrendered content in 1 virtualized region/);
  selectSingleNode(fixture, "summary");
  const quote = capture(await pageDocumentAction(selection));
  assert.equal(quote.text, "Usage");
  assert.equal(quote.anchor?.prefix, "");
  assert.ok(!quote.anchor?.suffix.includes("Second summary"));
  dom("<main><canvas>Fallback</canvas><details>Closed</details></main>");
  assert.deepEqual(await pageDocumentAction(page), { ok: false, error: "page_empty" });
});

test("partial page relocation compares captured text and clears a stale highlight after visible edits", async () => {
  const fixture = dom("<main><p>Reference</p><iframe></iframe></main>");
  const value = capture(await pageDocumentAction(page));
  const locate = { action: "locate", expectedUrl: url, text: value.text, scope: value.scope } as const;
  fixture.document.querySelector("main")!.append(fixture.document.createElement("canvas"));
  assert.deepEqual(await pageDocumentAction(locate), { ok: true, status: "located" });
  assert.equal(fixture.highlights.size, 1);
  fixture.document.querySelector("p")!.textContent = "Revised";
  assert.deepEqual(await pageDocumentAction(locate), { ok: true, status: "changed" });
  assert.equal(fixture.highlights.size, 0);
});

test("a change in omission counts during hashing invalidates the captured provenance", async t => {
  const fixture = dom("<main><p>Stable text</p></main>");
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "digest", async (...args: Parameters<typeof digest>) => {
    const result = await digest(...args);
    fixture.document.querySelector("main")!.append(fixture.document.createElement("canvas"));
    return result;
  });
  assert.deepEqual(await pageDocumentAction(page), { ok: false, error: "page_changed" });
});

test("production-bundled extractor preserves shadow and omission behavior after standalone VM serialization", async () => {
  const fixture = dom("<main><demo-doc></demo-doc></main>");
  const root = fixture.document.querySelector("demo-doc")!.attachShadow({ mode: "open" });
  root.innerHTML = "<pre>  const x = 1;</pre><details><summary>Options</summary>Hidden</details><iframe></iframe>";
  const bundle = await build({ entryPoints: ["extension/src/pages/extract.ts"], bundle: true, format: "iife",
    globalName: "Extractor", minifySyntax: true, target: "chrome120", write: false });
  const exported = vm.runInNewContext(bundle.outputFiles[0].text + "; Extractor.pageDocumentAction", {});
  const isolated = vm.runInNewContext(`(${exported.toString()})`, fixture.globals) as typeof pageDocumentAction;
  const value = capture(await isolated(page));
  assert.equal(value.text, "```\n  const x = 1;\n```\nOptions");
  assert.deepEqual({ ...value.scope.omitted }, { embedded: 1, collapsed: 1 });
});

function partialMaterial(omitted: OmittedRegions) {
  return createMaterialSnapshot({ kind: "page", source: { ...identity, title: "Guide" }, text: "Visible source", capturedAt: 42,
    scope: { kind: "main", complete: false, omitted, description: "Read visible text" } });
}

test("a collapsed material card shows the partial badge and reading scope before opening its excerpt", async () => {
  const material = await partialMaterial({ collapsed: 1 });
  const html = renderToStaticMarkup(createElement(MaterialCard, { material }));
  assert.match(html, /Partial page/);
  assert.ok(html.includes(material.scope.description));
  assert.ok(!html.includes(material.text));
});

test("material versions canonicalize omission counts and reject inconsistent or unbounded provenance", async () => {
  const original = await partialMaterial({ embedded: 1, virtualized: 2 });
  assert.equal((await partialMaterial({ virtualized: 2, embedded: 1 })).id, original.id);
  assert.notEqual((await partialMaterial({ embedded: 1, virtualized: 3 })).id, original.id);
  for (const omitted of [{}, null, [], { unknown: 1 }, { collapsed: -1 }, { embedded: 0 }, { virtualized: 1.2 },
    { embedded: 1, collapsed: 100_001 }, { collapsed: "2" }]) {
    assert.throws(() => snapshotMaterial({ ...original, scope: { ...original.scope, omitted: omitted as OmittedRegions } }));
  }
  assert.throws(() => snapshotMaterial({ ...original, scope: { ...original.scope, complete: true } }));
  for (const complete of [false, true]) {
    assert.throws(() => snapshotMaterial({ ...original, kind: "selection", scope: { ...original.scope, kind: "selection", complete } }));
  }
});

test("only a frozen selection and a capture budget error allow selection-only sending", async () => {
  const oldPage = await partialMaterial({ embedded: 1 });
  const quote = await createMaterialSnapshot({ ...oldPage, kind: "selection", text: "Chosen quote",
    scope: { kind: "selection", complete: true, description: "Exact selection" } });
  for (const code of ["page_budget_exceeded", "page_node_budget_exceeded"]) {
    const error = new ExecutionError(code);
    assert.deepEqual(selectionFallback(error, [oldPage, quote]), [quote]);
    assert.throws(() => selectionFallback(error, [oldPage]), error);
    assert.throws(() => selectionFallback(error, []), error);
  }
  for (const error of [new ExecutionError("page_document_changed"), new ExecutionError("page_permission_revoked"), new Error("page_budget_exceeded")]) {
    assert.throws(() => selectionFallback(error, [quote]), error);
  }
});

test("partial scope survives storage, source reuse and model history while unexplained partials stop the turn", async t => {
  const repo = await TurnRepository.open({ name: crypto.randomUUID(), indexedDB: new IDBFactory() });
  t.after(() => repo.close());
  const material = await partialMaterial({ collapsed: 2 });
  const input = { sessionId: "conversation", requestId: crypto.randomUUID(), binding: {
    modelId: "test", accountRegistrationId: "test", connectionRevisionId: "test" }, prompt: "Explain", materials: [material], pageIdentity: identity };
  const bad = { ...input, materials: [{ ...material, scope: { ...material.scope, omitted: undefined } }] };
  for (const pending of [() => repo.startTurn(bad), () => prepareContext(repo, bad)]) {
    await assert.rejects(pending(), (error: unknown) => error instanceof ExecutionError && error.code === "material_scope_incomplete");
  }
  const prepared = await prepareContext(repo, input);
  assert.match(prepared.messages[0].content, /Never claim to have read those uncaptured regions/);
  const sources = (message: string) => JSON.parse(message.slice(message.indexOf("\n") + 1)).sources;
  assert.deepEqual(sources(prepared.messages[0].content)[0].scope, material.scope);
  let turn = (await repo.startTurn(input)).turn;
  for (const type of ["started", "completed"] as const) {
    turn = await repo.appendEvent({ protocolVersion: 1, turnId: turn.id, sessionId: turn.sessionId, requestId: turn.requestId,
      eventSeq: turn.eventSeq + 1, type, at: Date.now() });
  }
  assert.deepEqual((await repo.listSources(input.sessionId))[0].scope, material.scope);
  const reused = await repo.startTurn({ ...input, requestId: crypto.randomUUID(), materials: [], materialIds: [material.id] });
  assert.deepEqual(reused.turn.materialIds, [material.id]);
  const quote = await createMaterialSnapshot({ kind: "selection", source: { ...identity, documentKey: "other", url: url + "/other", title: "Other page" },
    text: "Exact quote", capturedAt: 43, scope: { kind: "selection", complete: true, description: "selection" } });
  const fallback = { ...input, requestId: crypto.randomUUID(), materials: [quote] };
  const followup = await prepareContext(repo, fallback);
  assert.deepEqual(sources(followup.messages[0].content)[0].scope, material.scope);
  assert.deepEqual(sources(followup.messages.at(-1)!.content).map((source: { kind: string }) => source.kind), ["selection"]);
  const saved = (await repo.startTurn(fallback)).turn;
  assert.deepEqual(saved.materialIds, [quote.id]);
  assert.deepEqual(saved.pageIdentity, identity);
});
