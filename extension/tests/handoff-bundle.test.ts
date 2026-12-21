import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { parseHTML } from "linkedom";
import type { AgentState, ContextManifestEntry } from "../src/execution/agent-state";
import type { TurnRecord } from "../src/execution/types";
import { buildHandoffBundle } from "../src/handoff/bundle";
import type { MaterialSnapshot } from "../src/materials/types";
import type { PageInfo } from "../src/pages/bridge";
import type { ExternalSource } from "../src/tools/types";
import { HandoffPanel } from "../src/ui/handoff-panel";

const identity = { url: "https://docs.example.test/code", tabId: 5, frameId: 0 as const,
  documentId: "private-document-id", documentKey: "private-document-key", navigationEpoch: 4 };
const page: PageInfo = { identity, title: "Sample document", origin: "https://docs.example.test", permission: "required", browserPermission: false };
const literal = "    fn() {\n\t// ````\n``````\n## Page Context\n    }  \n";
function material(id: string, kind: MaterialSnapshot["kind"], text: string): MaterialSnapshot {
  return { id, materialId: "logical-material", kind, source: { ...identity, title: page.title }, text,
    capturedAt: 90, contentHash: createHash("sha256").update(text).digest("hex"),
    scope: { kind: kind === "page" ? "main" : "selection", complete: true, description: "exact reading scope" } };
}
const quote = material("version-quote", "selection", literal);
const body = material("version-page", "page", "    Body only 🌍");
function turn(id: string, status: TurnRecord["status"] = "completed"): TurnRecord {
  return { id, status, requestId: "private-request", sessionId: "s", binding: {
    connectionRevisionId: "private-connection", accountRegistrationId: "private-account", modelId: "private-model",
  }, prompt: "question " + id, output: "answer " + id, materialIds: [quote.id, body.id], createdAt: 100, updatedAt: 101, eventSeq: 4 };
}
const completed = turn("one");
const options = { format: "markdown" as const, task: "Rewrite this example", includeDraftQuotes: true, includePageBody: true, includeHistory: true };
const input = { sessionId: "s", currentPage: { url: identity.url, title: page.title }, capturedPage: body,
  draftMaterials: [quote], savedMaterials: [body, quote], turns: [completed], now: 123, options };

test("Markdown preserves literal whitespace and encloses nested Markdown with a longer fence", () => {
  const bundle = buildHandoffBundle(input);
  const html = renderToStaticMarkup(React.createElement(ReactMarkdown, { children: bundle.content }));
  const rendered = parseHTML(html).document;
  assert.deepEqual([...rendered.querySelectorAll("h1, h2, h3")].map(heading => heading.textContent), [
    "Page2Models Context Handoff", "Task", "Highlighted Quotes", "Quote 1", "Page Context", "Page 1", "Prior Verified Q&A", "Turn one",
  ]);
  assert.ok([...rendered.querySelectorAll("pre code")].some(code => code.textContent === literal + "\n"));
  assert.ok(bundle.content.includes("`".repeat(7) + "\n" + literal + "\n" + "`".repeat(7)));
  for (const value of [page.title, identity.url, quote.contentHash, body.contentHash, quote.scope.description,
    options.task, completed.prompt, completed.output, body.text]) assert.ok(bundle.content.includes(value));
  assert.equal(bundle.quoteCount, 1);
  assert.equal(bundle.pageCount, 1);
  assert.equal(bundle.turnCount, 1);
  assert.match(bundle.filename, /\.md$/);
  assert.equal(bundle.charCount, bundle.content.length);
  assert.equal(bundle.byteCount, Buffer.byteLength(bundle.content));
  assert.ok(bundle.byteCount > bundle.charCount);
});

test("JSON exports only selected fields, never inspecting incidental data, routing, tools or transcripts", () => {
  // Throwing accessors catch accidental reads, even if a later step would remove the value.
  function forbid<T extends object>(value: T, ...keys: string[]): T {
    for (const key of keys) Object.defineProperty(value, key, { enumerable: true, get() { throw new Error("Read forbidden field " + key); } });
    return value;
  }
  const safeQuote = forbid({ ...quote, source: forbid({ ...quote.source }, "tabId", "accessToken"),
    scope: forbid({ ...quote.scope }, "apiKey") }, "anchor", "credentials");
  const state = forbid<AgentState>({ turnId: completed.id, sessionId: "s", requests: [], sources: [], tools: [] }, "tools", "transcript");
  const payload = { ...input, currentPage: forbid({ ...input.currentPage }, "token"),
    turns: [forbid({ ...completed }, "binding", "requestId", "token")], agentStates: [state], draftMaterials: [safeQuote],
    capturedPage: forbid({ ...body }, "text"), options: { ...options, includePageBody: false, format: "json" as const } };
  const bundle = buildHandoffBundle(payload);
  assert.deepEqual(buildHandoffBundle(payload), bundle);
  assert.match(bundle.filename, /\.json$/);
  const data = JSON.parse(bundle.content);
  assert.equal(bundle.content, JSON.stringify(data, null, 2));
  assert.deepEqual(Object.keys(data), ["schema", "exportedAt", "sessionId", "task", "quotes", "pages", "turns", "citations"]);
  assert.equal(data.schema, "page2models.handoff.v1");
  assert.equal(data.exportedAt, new Date(123).toISOString());
  assert.equal(data.task, options.task);
  assert.equal(data.quotes[0].text, literal);
  assert.deepEqual(data.pages, [{ url: identity.url, title: page.title, id: body.id, capturedAt: body.capturedAt, contentHash: body.contentHash, scope: body.scope }]);
  assert.deepEqual(data.turns, [{ id: completed.id, prompt: completed.prompt, output: completed.output,
    materials: [{ label: "S1", materialVersionId: quote.id }, { label: "S2", materialVersionId: body.id }] }]);
  assert.doesNotMatch(bundle.content, /apiKey|credentials|token|private-|binding|transcript|tools/i);
  assert.ok(!buildHandoffBundle({ ...payload, options: { ...payload.options, format: "markdown" } }).content.includes(body.text));
  const metadataOnly = buildHandoffBundle({ ...payload, capturedPage: null, turns: [] });
  assert.deepEqual(JSON.parse(metadataOnly.content).pages, [input.currentPage]);
});

test("focus includes only that completed turn's materials, independently of Q&A and quote toggles", () => {
  const other = material("different-version", "selection", "another quote at the same URL");
  const second = { ...turn("two"), materialIds: [other.id] };
  const history = { ...input, savedMaterials: [...input.savedMaterials, other], turns: [completed, second],
    capturedPage: null, draftMaterials: [other], options: { ...options, format: "json" as const, focusTurnId: "one", includeHistory: false } };
  const focused = JSON.parse(buildHandoffBundle(history).content);
  assert.deepEqual(focused.quotes.map((item: MaterialSnapshot) => item.id), [quote.id]);
  assert.deepEqual(focused.pages.map((item: MaterialSnapshot) => item.id), [body.id]);
  assert.deepEqual(focused.turns, []);
  const hidden = JSON.parse(buildHandoffBundle({ ...history, options: { ...history.options, includeHistory: true, includeDraftQuotes: false } }).content);
  assert.deepEqual(hidden.quotes, []);
  assert.deepEqual(hidden.turns.map((item: TurnRecord) => item.id), ["one"]);
  assert.deepEqual(hidden.turns[0].materials, [{ label: "S2", materialVersionId: body.id }]);
  assert.equal(buildHandoffBundle({ ...history, options }).quoteCount, 2);
  const compact = buildHandoffBundle({ ...history, draftMaterials: [], options: { ...options, includeHistory: false } });
  assert.doesNotMatch(compact.content, /Prior Verified Q&A|SHA-256|question one/);
  assert.ok(compact.content.includes(identity.url));
});

test("uncaptured tab metadata is opt-in for a focused or task-only export and omits URL tokens", () => {
  const currentPage = { title: "Unrelated tab", url: "https://elsewhere.test/doc?token=private#secret" };
  const payload = { ...input, currentPage, capturedPage: null, options: { ...options, format: "json" as const } };
  const off = { ...payload.options, includeDraftQuotes: false, includePageBody: false, includeHistory: false };
  for (const toggles of [off, { ...payload.options, focusTurnId: completed.id }, { ...payload.options, includeCurrentPage: false }]) {
    const content = buildHandoffBundle({ ...payload, options: toggles }).content;
    assert.doesNotMatch(content, /elsewhere|Unrelated tab|token=private|#secret/);
  }
  const metadata = { url: "https://elsewhere.test/doc", title: currentPage.title };
  for (const toggles of [payload.options, { ...off, focusTurnId: completed.id, includeCurrentPage: true }]) {
    const content = buildHandoffBundle({ ...payload, turns: [], options: toggles }).content;
    assert.deepEqual(JSON.parse(content).pages, [metadata]);
  }
  const fallback = buildHandoffBundle({ ...payload, turns: [], currentPage: { ...currentPage, url: "relative?token=private#secret" } });
  assert.deepEqual(JSON.parse(fallback.content).pages, [{ ...metadata, url: "relative" }]);
  const untitled = buildHandoffBundle({ ...payload, turns: [], currentPage: { ...currentPage, title: currentPage.url } });
  assert.deepEqual(JSON.parse(untitled.content).pages, [{ ...metadata, title: metadata.url }]);
});

test("JSON retains structured omission counts on partial captures with or without their text", () => {
  const omitted = { embedded: 1, collapsed: 2, virtualized: 3 };
  const scope = { ...body.scope, complete: false, omitted };
  for (const includePageBody of [true, false]) {
    const bundle = buildHandoffBundle({ ...input, capturedPage: { ...body, scope },
      options: { ...options, format: "json", includePageBody } });
    const [page] = JSON.parse(bundle.content).pages;
    assert.deepEqual(page.scope, scope);
    assert.equal(page.text, includePageBody ? body.text : undefined);
  }
});

test("focused handoffs resolve only verified historical S-labels once and respect the material switches", () => {
  const other = material("unused", "selection", "never supplied");
  const owner = { ...completed, materialIds: [quote.id, body.id, other.id] };
  const focused = { ...turn("two"), materialIds: [] };
  function entry(material: MaterialSnapshot, label: string): ContextManifestEntry {
    return { turnId: owner.id, sourceId: material.id, materialVersionId: material.id, label, kind: material.kind,
      capturedAt: material.capturedAt, contentHash: material.contentHash, range: { start: 0, end: material.text.length, total: material.text.length } };
  }
  const selection = entry(quote, "S1"), page = entry(body, "S2"), unused = entry(other, "S3");
  const state: AgentState = { turnId: focused.id, sessionId: "s", sources: [], tools: [], requests: [
    { index: 0, at: 0, inputChars: 10, status: "prepared", sources: [unused] },
    { index: 1, at: 1, inputChars: 10, status: "completed", sources: [selection, page, selection,
      { ...unused, materialVersionId: body.id }, { ...unused, sourceId: body.id }, { ...unused, contentHash: body.contentHash },
      { ...unused, kind: "page" }, { ...unused, label: "S2" }, { ...unused, turnId: "later" },
      { ...unused, turnId: "incomplete" }, { ...unused, turnId: "foreign" }] },
    { index: 2, at: 2, inputChars: 10, status: "completed", sources: [selection, page] },
  ] };
  const payload = { ...input, capturedPage: null, savedMaterials: [quote, body, other],
    turns: [owner, { ...owner, id: "incomplete", status: "interrupted" as const }, { ...owner, id: "foreign", sessionId: "elsewhere" },
      focused, { ...owner, id: "later" }],
    agentStates: [{ ...state, sessionId: "elsewhere", requests: [{ ...state.requests[1], sources: [unused] }] }, state],
    options: { ...options, focusTurnId: focused.id, format: "json" as const } };
  const quoteRef = { label: "one:S1", materialVersionId: quote.id };
  const pageRef = { label: "one:S2", materialVersionId: body.id };
  for (const includeDraftQuotes of [true, false]) for (const includePageBody of [true, false]) {
    const toggles = { ...payload.options, includeDraftQuotes, includePageBody };
    const data = JSON.parse(buildHandoffBundle({ ...payload, options: toggles }).content);
    assert.deepEqual(data.quotes.map((item: MaterialSnapshot) => [item.id, item.text]), includeDraftQuotes ? [[quote.id, quote.text]] : []);
    assert.deepEqual(data.pages.map((item: MaterialSnapshot) => [item.id, item.text]), [[body.id, includePageBody ? body.text : undefined]]);
    assert.deepEqual(data.turns, [{ id: focused.id, prompt: focused.prompt, output: focused.output,
      materials: includeDraftQuotes ? [quoteRef, pageRef] : [pageRef] }]);
    const md = buildHandoffBundle({ ...payload, options: { ...toggles, format: "markdown" } }).content;
    assert.equal(md.match(/^- one:S1 · version-quote$/gm)?.length ?? 0, Number(includeDraftQuotes));
    assert.equal(md.match(/^- one:S2 · version-page$/gm)?.length, 1);
    assert.equal(md.includes(body.text), includePageBody);
  }
});

test("only completed turns from this session can contribute answers, attachments or citation evidence", () => {
  const hidden = material("hidden-version", "selection", "excluded content");
  const incomplete = (["queued", "running", "cancelled", "failed", "interrupted"] as const)
    .map(status => ({ ...turn("excluded-" + status, status), materialIds: [hidden.id] }));
  const foreign = { ...turn("excluded-foreign"), sessionId: "another-session", materialIds: [hidden.id] };
  const source: ExternalSource = {
    id: "immutable-read", sourceId: "origin", turnId: "one", label: "E1", url: identity.url, finalUrl: identity.url,
    title: "Verified source", kind: "external_body", capturedAt: 90, text: body.text, contentHash: body.contentHash,
    range: { start: 0, end: body.text.length, total: body.text.length }, truncated: false,
    version: { product: null, detected: null, requested: null, evidence: "", confidence: "unknown", match: "unknown" },
  };
  const entry: ContextManifestEntry = { turnId: source.turnId, sourceId: source.id, label: source.label, kind: source.kind,
    capturedAt: source.capturedAt, contentHash: source.contentHash, range: source.range };
  const unconfirmed = { ...source, id: "excluded-prepared", label: "E2" };
  const state: AgentState = { sessionId: "s", turnId: "one", tools: [], sources: [source, unconfirmed], requests: [
    { index: 0, at: 1, inputChars: 10, status: "prepared", sources: [{ ...entry, sourceId: unconfirmed.id, label: unconfirmed.label }] },
  ] };
  const reused: AgentState = { sessionId: "s", turnId: "two", tools: [], sources: [], requests: [
    { index: 0, at: 2, inputChars: 10, status: "completed", sources: [entry, entry,
      { ...entry, sourceId: unconfirmed.id, label: unconfirmed.label, contentHash: "0".repeat(64) },
      { ...entry, sourceId: unconfirmed.id, label: unconfirmed.label, range: { ...source.range, total: 99 } }] },
  ] };
  const payload = { ...input, savedMaterials: [...input.savedMaterials, hidden], turns: [...incomplete, foreign, completed, turn("two")],
    agentStates: [state, reused, { ...reused, turnId: incomplete[0]!.id }, { ...state, sessionId: foreign.sessionId }],
    options: { ...options, format: "json" as const } };
  const bundle = buildHandoffBundle(payload);
  const data = JSON.parse(bundle.content);
  assert.equal(bundle.turnCount, 2);
  assert.deepEqual(data.citations, [{ turnId: "two", sourceTurnId: "one", sourceId: source.id, label: "E1", kind: source.kind,
    url: source.finalUrl, title: source.title, capturedAt: source.capturedAt, contentHash: source.contentHash, range: source.range }]);
  assert.doesNotMatch(bundle.content, /excluded/);
  assert.match(buildHandoffBundle({ ...payload, options: { ...options, focusTurnId: "two" } }).content, /one:E1 · Verified source/);
  assert.deepEqual(JSON.parse(buildHandoffBundle({ ...payload, options: { ...payload.options, includeHistory: false } }).content).citations, []);
});

test("handoff retains only the selected answer's verified hosted links in JSON and Markdown", () => {
  const text = "Rules 🌐 Local document D";
  const result = { ...completed, mode: "think" as const, output: text };
  const link = { type: "url_citation" as const, title: "Local document D", url: "https://docs.example.test/d?x=1#source",
    start_index: 5, end_index: Array.from(text).length };
  const state: AgentState = {
    sessionId: result.sessionId, turnId: result.id, tools: [], sources: [],
    requests: [{ index: 0, at: 1, inputChars: 12, status: "completed", sources: [] }],
    transcript: { protocol: "responses", pendingCalls: [], items: [
      { type: "web_search_call", status: "completed", action: { type: "search", query: "private-query",
        sources: [{ type: "url", url: "https://unlisted.example.test/" }] } },
      { type: "function_call_output", call_id: "private-tool", output: "private-output" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [
        link, link, { ...link, url: "javascript:alert(1)" }, { ...link, url: "https://private:password@example.test/" },
        { ...link, url: "https://wrong-range.test/", end_index: 999 },
      ] }] },
    ] },
  };
  const settings = { ...options, format: "json" as const, includePageBody: false, focusTurnId: result.id };
  const payload = { ...input, turns: [result, turn("two")], agentStates: [state], options: settings };
  const exported = buildHandoffBundle(payload).content;
  assert.deepEqual(JSON.parse(exported).citations, [
    { turnId: result.id, label: "W1", kind: "url_citation", url: link.url, title: link.title },
  ]);
  assert.doesNotMatch(exported, /private-|unlisted|password|javascript:|wrong-range|transcript|web_search_call/);
  const markdown = buildHandoffBundle({ ...payload, options: { ...settings, format: "markdown" } }).content;
  assert.ok(markdown.includes(`W1 · Local document D · <${link.url}> · Web citation`));
  assert.equal(markdown.split(link.url).length, 2);
  for (const excluded of [
    { options: { ...settings, includeHistory: false } }, { options: { ...settings, focusTurnId: "two" } },
    { agentStates: [{ ...state, sessionId: "other" }] }, { agentStates: [{ ...state, turnId: "other" }] },
    { agentStates: [{ ...state, requests: [{ ...state.requests[0], status: "prepared" as const }] }] },
    { turns: [{ ...result, status: "interrupted" as const }] }, { turns: [{ ...result, output: "Other text" }] },
  ]) assert.deepEqual(JSON.parse(buildHandoffBundle({ ...payload, ...excluded }).content).citations, []);
});

// Linkedom supplies the same DOM event route as the settings navigation tests.
const { window, document } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
document.oninput = null;
// React initializes textarea contents via defaultValue, which Linkedom does not implement.
Object.defineProperty(window.HTMLTextAreaElement.prototype, "defaultValue",
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!);
const { createRoot } = await import("react-dom/client");
const props = { sessionId: "s", draft: "Unsent task", draftMaterials: [quote], turns: [completed],
  savedMaterials: [body, quote], currentPage: page, onBack() {} };

async function panel(t: TestContext, overrides: Partial<React.ComponentProps<typeof HandoffPanel>> = {}) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  async function render(changes: Partial<React.ComponentProps<typeof HandoffPanel>> = {}) {
    await act(async () => root.render(React.createElement(HandoffPanel, { ...props, ...overrides, ...changes })));
  }
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await render();
  function preview() { return host.querySelector("pre")!.textContent!; }
  async function click(label: string) {
    const button = [...host.querySelectorAll("button")].find(item => item.textContent?.trim() === label);
    assert.ok(button && !button.disabled, "Missing enabled button " + label);
    await act(async () => button.click());
  }
  async function check(label: string, checked: boolean) {
    const box = [...host.querySelectorAll("label")].find(item => item.textContent === label)?.querySelector("input");
    assert.ok(box);
    await act(async () => { box.checked = checked; box.dispatchEvent(new window.Event("click", { bubbles: true })); });
  }
  return { host, render, preview, click, check };
}

test("with no configured model, controls update the exact preview, character count, clipboard and downloaded file", async t => {
  let copied = "";
  let denied = false;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { async writeText(text: string) {
    if (denied) throw new Error("denied"); copied = text;
  } } });
  t.after(() => { Reflect.deleteProperty(navigator, "clipboard"); });
  let backs = 0;
  const ui = await panel(t, { onBack: () => { backs++; } });
  const field = ui.host.querySelector("textarea")!;
  assert.equal(field.value, props.draft);
  assert.match(ui.preview(), /^# Page2Models Context Handoff/);
  await ui.click("JSON");
  assert.equal(JSON.parse(ui.preview()).quotes[0].text, literal);
  assert.equal(JSON.parse(ui.preview()).pages[0].text, undefined);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Updated task");
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  assert.equal(JSON.parse(ui.preview()).task, "Updated task");
  await ui.check("Selected quotes", false);
  await ui.check("Completed questions and answers", true);
  assert.deepEqual(JSON.parse(ui.preview()).quotes, []);
  assert.equal(JSON.parse(ui.preview()).turns[0].output, completed.output);
  assert.equal(JSON.parse(ui.preview()).pages[0].text, body.text);
  await ui.check("Full page text", false);
  assert.equal(JSON.parse(ui.preview()).pages[0].text, undefined);
  assert.equal(ui.host.querySelector(".handoff-stats")?.textContent, `0 quotes · 1 page · ${ui.preview().length.toLocaleString("en-US")} characters`);
  await ui.click("Copy handoff");
  assert.equal(copied, ui.preview());
  assert.match(ui.host.textContent!, /Copied to clipboard/);
  let blob: Blob | undefined;
  let filename = "";
  t.mock.method(URL, "createObjectURL", (value: Blob) => { blob = value; return "blob:handoff"; });
  const revoked = new Promise<string>(resolve => { t.mock.method(URL, "revokeObjectURL", resolve); });
  t.mock.method(window.HTMLAnchorElement.prototype, "click", function(this: HTMLAnchorElement) {
    assert.equal(this.href, "blob:handoff"); filename = this.download;
  });
  await ui.click("Export file");
  assert.match(filename, /\.json$/);
  assert.equal(await blob!.text(), copied);
  assert.equal(await revoked, "blob:handoff");
  denied = true;
  await ui.click("Markdown");
  await ui.click("Copy handoff");
  assert.match(ui.host.textContent!, /Could not copy/);
  await act(async () => {
    const escape = Object.assign(new window.Event("keydown", { bubbles: true }), { key: "Escape" });
    field.dispatchEvent(escape);
  });
  assert.equal(backs, 1);
  await ui.click("Back to chat");
  assert.equal(backs, 2);
});

test("gesture grants the displayed document, retries denial, and discards a late capture across same-URL navigation", async t => {
  let granted = false;
  const calls: string[] = [];
  let capture: () => Promise<MaterialSnapshot> = async () => body;
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: {
    permissions: { async contains() { return false; }, async request() { calls.push("permission"); return granted; } },
    runtime: { id: "test-extension", async sendMessage(request: { type: string; identity?: typeof identity }) {
      calls.push(request.type);
      if (request.type === "discard_selection") return { ok: true };
      assert.deepEqual(request.identity, page.identity);
      return { ok: true, value: request.type === "capture" ? await capture() : page };
    } },
  } });
  t.after(() => { Reflect.deleteProperty(globalThis, "chrome"); });
  const ui = await panel(t);
  await ui.click("Add current page to handoff");
  assert.deepEqual(calls, ["permission", "discard_selection"]);
  assert.match(ui.host.textContent!, /Page access was denied/);
  granted = true; calls.length = 0;
  await ui.click("Add current page to handoff");
  assert.deepEqual(calls, ["permission", "grant", "capture"]);
  assert.ok(ui.preview().includes(body.text));
  const allowed = { ...page, permission: "document" as const, browserPermission: true };
  await ui.render({ currentPage: allowed });
  assert.ok(ui.preview().includes(body.text));
  let finish!: (value: MaterialSnapshot) => void;
  capture = () => new Promise(resolve => { finish = resolve; });
  calls.length = 0;
  await ui.click("Add current page to handoff");
  assert.deepEqual(calls, ["capture"]);
  await ui.render({ currentPage: { ...allowed, identity: { ...identity, navigationEpoch: identity.navigationEpoch + 1 } } });
  assert.ok(!ui.preview().includes(body.text));
  await ui.render({ currentPage: allowed });
  await act(async () => finish(body));
  assert.ok(!ui.preview().includes(body.text));
  capture = async () => body;
  await ui.click("Add current page to handoff");
  assert.ok(ui.preview().includes(body.text));
  await ui.render({ sessionId: "new-session", currentPage: allowed });
  assert.ok(!ui.preview().includes(body.text));
});

test("opening an answer handoff starts with its own prompt and attachments", async t => {
  const ui = await panel(t, { focusTurnId: completed.id, draftMaterials: [material("unsent", "selection", "unrelated draft")] });
  assert.equal(ui.host.querySelector("textarea")!.value, completed.prompt);
  assert.ok(ui.preview().includes(body.text));
  assert.ok(ui.preview().includes(literal));
  assert.ok(ui.preview().includes(completed.output));
  assert.doesNotMatch(ui.preview(), /unrelated draft/);
});

test("handoff resolves current and historical A labels to verified metadata without loading file contents", () => {
  const file = { id: "file1", kind: "text" as const, name: "notes.txt", mimeType: "text/plain",
    size: 10, capturedAt: 5, contentHash: "a".repeat(64) };
  const first = { ...completed, attachments: [file] };
  const second = { ...turn("two"), attachments: [{ ...file, id: "file2", name: "second.txt" }] };
  const entry: ContextManifestEntry = { turnId: first.id, sourceId: file.id, label: "A1", kind: "text",
    range: { start: 0, end: 10, total: 10 }, contentHash: file.contentHash, capturedAt: 5 };
  const state: AgentState = { sessionId: "s", turnId: second.id, sources: [], tools: [], requests: [
    { index: 0, at: 8, status: "completed", inputChars: 100, sources: [
      entry, entry, { ...entry, turnId: second.id, sourceId: "file2" }, { ...entry, label: "A2" },
    ] },
  ] };
  const payload = { ...input, turns: [first, second], agentStates: [state],
    options: { ...options, focusTurnId: second.id, format: "json" as const } };
  const refs = JSON.parse(buildHandoffBundle(payload).content).turns[0].attachments;
  assert.deepEqual(refs.map((ref: { label: string; name: string }) => [ref.label, ref.name]), [["one:A1", "notes.txt"], ["A1", "second.txt"]]);
  assert.deepEqual(Object.keys(refs[0]).sort(), ["contentHash", "label", "mimeType", "name", "size"]);
  assert.match(buildHandoffBundle({ ...payload, options: { ...payload.options, format: "markdown" } }).content, /one:A1 · notes\.txt/);
});

test("handoff exports verified text verbatim, fences code and retains metadata for other files", async t => {
  const code = "const 示例 = 1;\n````\n# Literal";
  const attachments = (["text", "image", "pdf", "text"] as const).map((kind, i) => ({
    id: "id-" + i, kind, name: ["source.ts", "photo.png", "paper.pdf", "missing.txt"][i],
    mimeType: ["text/plain", "image/png", "application/pdf", "text/plain"][i], size: 48, capturedAt: 9, contentHash: "b".repeat(64),
  }));
  const owner = { ...completed, attachments };
  const state: AgentState = { sessionId: owner.sessionId, turnId: owner.id, sources: [], tools: [], requests: [
    { index: 0, at: 10, inputChars: 100, status: "completed", sources: attachments.map((file, i) => ({
      turnId: owner.id, label: "A" + (i + 1), sourceId: file.id, kind: file.kind, contentHash: file.contentHash,
      capturedAt: file.capturedAt, range: { start: 0, end: file.size, total: file.size },
    })) },
  ] };
  const payload = { ...input, turns: [owner], agentStates: [state], attachmentTexts: new Map([
    [attachments[0].id, code], [attachments[1].id, "excluded binary"], [attachments[2].id, "excluded binary"],
  ]) };
  const md = buildHandoffBundle(payload);
  assert.ok(md.content.includes("\n`````\n" + code + "\n`````\n"));
  assert.equal(md.byteCount, Buffer.byteLength(md.content));
  assert.equal(md.charCount, md.content.length);
  assert.doesNotMatch(md.content, /excluded binary/);
  const json = JSON.parse(buildHandoffBundle({ ...payload, options: { ...options, format: "json" } }).content);
  assert.equal(json.turns[0].attachments[0].kind, "text");
  assert.equal(json.turns[0].attachments[0].text, code);
  for (const file of json.turns[0].attachments.slice(1)) {
    assert.deepEqual(Object.keys(file).sort(), ["contentHash", "label", "mimeType", "name", "size"]);
  }
  const reads: string[] = [];
  const ui = await panel(t, { turns: [owner], agentStates: [state], focusTurnId: owner.id,
    async loadAttachmentDataUrl(file) {
      reads.push(file.name);
      if (file.name === "missing.txt") throw new Error("unavailable");
      return "data:text/plain;base64," + Buffer.from(code).toString("base64");
    } });
  assert.deepEqual(reads, ["source.ts", "missing.txt"]);
  await ui.click("JSON");
  assert.deepEqual(JSON.parse(ui.preview()).turns[0].attachments, json.turns[0].attachments);
});

test("a late draft attachment read cannot enter another session's export", async t => {
  const draftAttachments = [{ id: "draft-file", name: "draft.txt", kind: "text" as const, size: 10,
    contentHash: "a".repeat(64), capturedAt: 5, mimeType: "text/plain" }];
  let finish!: (dataUrl: string) => void;
  const ui = await panel(t, { draftAttachments, loadAttachmentDataUrl: () => new Promise(resolve => { finish = resolve; }) });
  assert.match(ui.host.textContent!, /Reading text attachments/);
  await ui.render({ sessionId: "other", draftAttachments: [] });
  await act(async () => finish("data:text/plain;base64," + btoa("old draft")));
  assert.doesNotMatch(ui.preview(), /draft\.txt|old draft/);
});
