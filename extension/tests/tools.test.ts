/** Cover evidence provenance, public-input restrictions, budgets, caching, and cancellation. */
import test from "node:test";
import assert from "node:assert/strict";
import { ToolRunner, BRAVE_SEARCH_ENDPOINT, ToolError } from "../src/tools/runner";
import { snapshotExternalSource } from "../src/tools/types";
import { publicSearchQuery, publicSourceUrl } from "../src/tools/policy";
import { detectSourceVersion, extractPublicDocument } from "../src/tools/reader";
import { createMaterialSnapshot, hashText } from "../src/materials/types";
import { utf8Bytes, utf8Prefix } from "../src/tools/text-budget";

const signal = () => new AbortController().signal;
// Build the same serialized argument envelope emitted by provider tool calls.
const call = (name: string, args: Record<string, unknown>, id: string = crypto.randomUUID()) => ({ id, name, arguments: JSON.stringify(args) });
const searchCall = (id: string = crypto.randomUUID()) => call("web_search", { query: "React server component behavior", product: "React", version: "19", domains: ["react.dev"] }, id);
const html = '<html><head><title>React reference</title></head><body><main><h1>Version 19</h1><p>Server components run before bundling and require compatible framework support.</p><pre>const result = read();\n  return result;</pre></main></body></html>';
const searchResponse = (url = "https://react.dev/reference/v19/server-components") => Response.json({ web: { results: [{ title: "React reference", url, description: "Summary of server component behavior." }] } });
/** Record network attempts while returning deterministic search and document fixtures. */
const setup = (override: Partial<ConstructorParameters<typeof ToolRunner>[0]> = {}) => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const runner = new ToolRunner({ turnId: "turn-one", searchKey: "TEST_SEARCH_KEY", materials: [], hasPermission: async () => true,
    fetch: async (url, init) => {
      requests.push({ url: String(url), init });
      return String(url).startsWith(BRAVE_SEARCH_ENDPOINT) ? searchResponse() : new Response(html, { headers: { "content-type": "text/html" } });
    }, ...override });
  return { runner, requests };
};

test("search then registered read produces immutable summary/body evidence and literal code", async () => {
  const { runner, requests } = setup();
  const searched = await runner.execute(searchCall(), signal());
  assert.equal(searched.status, "succeeded");
  assert.equal(searched.sources[0].kind, "search_summary");
  assert.equal(searched.sources[0].label, "E1");
  assert.equal(searched.sources[0].version.confidence, "url");
  const read = await runner.execute(call("read_source", { sourceId: searched.sources[0].id, start: null, end: null }), signal());
  assert.equal(read.status, "succeeded");
  const source = read.sources[0];
  assert.equal(source.kind, "external_body");
  assert.equal(source.label, "E2");
  assert.notEqual(source.id, searched.sources[0].id);
  assert.equal(source.sourceId, searched.sources[0].id);
  assert.equal(source.contentHash, await hashText(source.text));
  assert.equal(source.version.match, "same");
  assert.equal(source.version.confidence, "explicit");
  assert.match(source.text, /const result = read\(\);\n  return result;/);
  assert.equal(source.range.end, source.text.length);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.init?.credentials, "omit");
    assert.equal(request.init?.redirect, "error");
    assert.equal(request.init?.referrerPolicy, "no-referrer");
  }
  assert.equal(new Headers(requests[0].init?.headers).get("X-Subscription-Token"), "TEST_SEARCH_KEY");
  assert.equal(new Headers(requests[1].init?.headers).get("X-Subscription-Token"), null);
  assert.ok(!JSON.stringify([searched, read]).includes("TEST_SEARCH_KEY"));
});

test("only registered sources read; arbitrary URL and unknown tool do not fetch", async () => {
  const { runner, requests } = setup();
  const missing = await runner.execute(call("read_source", { sourceId: "https://react.dev/reference" }), signal());
  assert.equal(missing.errorCode, "source_not_registered");
  assert.equal((await runner.execute(call("read_source", { sourceId: "x", url: "https://react.dev" }), signal())).errorCode, "invalid_tool_arguments");
  assert.equal((await runner.execute(call("execute_script", { script: "alert(1)" }), signal())).errorCode, "unknown_tool");
  assert.equal(requests.length, 0);
});

test("URL restriction rejects local/IP/credentials/signed links and all redirects", async () => {
  for (const url of ["http://react.dev", "https://localhost", "https://machine.internal", "https://a.local", "https://127.0.0.1", "https://2130706433", "https://0x7f000001", "https://[::1]/", "https://a.test/", "https://user:secret@react.dev/", "https://react.dev:8443/", "file:///etc/passwd", "https://react.dev/?token=secret", "https://react.dev/?X-Amz-Signature=secret", "https://react.dev/#access_token=secret", "https://a..com/"]) assert.throws(() => publicSourceUrl(url), /source_url_restricted/, url);
  assert.equal(publicSourceUrl("https://react.dev/docs#section"), "https://react.dev/docs");
  const { runner } = setup({ fetch: async url => String(url).startsWith(BRAVE_SEARCH_ENDPOINT) ? searchResponse() : new Response("", { status: 302, headers: { location: "https://localhost" } }) });
  const searched = await runner.execute(searchCall(), signal());
  assert.equal((await runner.execute(call("read_source", { sourceId: searched.sources[0].id }), signal())).errorCode, "source_redirect_restricted");
});

test("unsafe search result URLs are discarded before source registration", async () => {
  const { runner } = setup({ fetch: async () => searchResponse("https://127.0.0.1/private") });
  assert.deepEqual((await runner.execute(searchCall(), signal())).sources, []);
});

test("public query policy blocks credentials, sensitive IDs, copied paragraphs and invalid metadata", async () => {
  for (const query of ["token=private-token", "Bearer long-secret-value", "me@private.example.org framework", "http://internal.corp/doc", "123e4567-e89b-12d3-a456-426614174000 error", "192.168.1.1", "hello\nworld", "x".repeat(241), "a".repeat(40)]) assert.throws(() => publicSearchQuery(query), /search_query_restricted/);
  const paragraph = "This private page contains a sufficiently long detailed explanation with many internal operational facts.";
  assert.throws(() => publicSearchQuery(paragraph, [paragraph]), /search_query_restricted/);
  assert.equal(publicSearchQuery("React 19 use server API"), "React 19 use server API");
  const { runner, requests } = setup();
  assert.equal((await runner.execute(call("web_search", { query: "React", version: "token=secret" }), signal())).errorCode, "search_query_restricted");
  assert.equal((await runner.execute(call("web_search", { query: "site:localhost React" }), signal())).errorCode, "source_url_restricted");
  assert.equal(requests.length, 0);
});

test("missing search configuration and permission failures stay explicit", async () => {
  const missing = setup({ searchKey: "" });
  assert.equal((await missing.runner.execute(searchCall(), signal())).errorCode, "search_configuration_missing");
  assert.equal(missing.requests.length, 0);
  const denied = setup({ hasPermission: async () => false });
  assert.equal((await denied.runner.execute(searchCall(), signal())).errorCode, "external_permission_required");
  assert.equal(denied.requests.length, 0);
  assert.equal(denied.runner.usage.searches, 0);
});

test("failed call replay stays failed and does not issue a second request", async () => {
  let requests = 0;
  const { runner } = setup({ fetch: async () => { requests++; return new Response("", { status: 429 }); } });
  const toolCall = searchCall("failed-call");
  const first = await runner.execute(toolCall, signal());
  const again = await runner.execute(toolCall, signal());
  assert.equal(first.status, "failed");
  assert.equal(again.status, "failed");
  assert.equal(again.errorCode, "tool_http_rate_limited");
  assert.equal(again.output, first.output);
  assert.equal(requests, 1);
  assert.equal(runner.usage.searches, 1);
});

test("oversized and malformed tool arguments do not invoke network", async () => {
  const { runner, requests } = setup();
  await assert.rejects(runner.execute({ id: "too-large", name: "web_search", arguments: " ".repeat(16_001) }, signal()), /invalid_tool_call/);
  const malformed = await runner.execute({ id: "malformed", name: "web_search", arguments: "{broken" }, signal());
  assert.equal(malformed.errorCode, "invalid_tool_arguments");
  assert.equal(requests.length, 0);
});

test("encoded credential and sensitive identifier queries cannot evade screening", () => {
  for (const query of ["sk%2Dproj%2Dabcdefghijklmnop", "ｔｏｋｅｎ＝private-value", "to\u200bken=private-value", "customer_id=ACME-SECRET", "https%253A%252F%252Finternal.example.com"]) assert.throws(() => publicSearchQuery(query), /search_query_restricted/, query);
  assert.throws(() => publicSourceUrl("https://react.dev/?%2574oken=secret"), /source_url_restricted/);
});

test("permission revoked after search blocks reading and cached reads", async () => {
  let permission = true;
  const { runner, requests } = setup({ hasPermission: async () => permission });
  const searched = await runner.execute(searchCall(), signal());
  const id = searched.sources[0].id;
  await runner.execute(call("read_source", { sourceId: id }), signal());
  permission = false;
  assert.equal((await runner.execute(call("read_source", { sourceId: id }), signal())).errorCode, "external_permission_required");
  assert.equal(requests.length, 2);
});

// Call-result reuse and fetched-body reuse have different identities and evidence behavior.
test("call replay returns cached result, conflicts reject, body cache does not refetch", async () => {
  const { runner, requests } = setup();
  const firstCall = searchCall("search-1");
  const first = await runner.execute(firstCall, signal());
  const replay = await runner.execute(firstCall, signal());
  assert.equal(replay.status, "cached");
  assert.deepEqual(replay.sources, first.sources);
  await assert.rejects(runner.execute(call("web_search", { query: "changed" }, "search-1"), signal()), /tool_call_id_conflict/);
  const id = first.sources[0].id;
  await runner.execute(call("read_source", { sourceId: id, start: 0, end: 25 }), signal());
  const cached = await runner.execute(call("read_source", { sourceId: id, start: 25, end: 50 }), signal());
  assert.equal(cached.status, "cached");
  assert.deepEqual(cached.sources[0].range, { start: 25, end: 50, total: extractPublicDocument(html, "https://react.dev", "text/html").text.length });
  assert.equal(requests.length, 2);
});

test("budgets accumulate across call rounds and cannot be raised by caller", async () => {
  const { runner, requests } = setup({ budgets: { searches: 2 } });
  await runner.execute(searchCall(), signal()); await runner.execute(searchCall(), signal());
  assert.equal((await runner.execute(searchCall(), signal())).errorCode, "search_budget_exceeded");
  assert.equal(requests.length, 2);
  assert.throws(() => setup({ budgets: { searches: 100 } }), /invalid_tool_arguments/);
  const limited = setup({ budgets: { calls: 1 } });
  await limited.runner.execute(searchCall(), signal());
  assert.equal((await limited.runner.execute(searchCall(), signal())).errorCode, "tool_budget_exceeded");
});

test("text budget truncation records exact scope without claiming whole document", async () => {
  const { runner } = setup({ maxTextBytes: 50 });
  const searched = await runner.execute(searchCall(), signal());
  const read = await runner.execute(call("read_source", { sourceId: searched.sources[0].id }), signal());
  assert.equal(read.status, "truncated");
  assert.equal(read.sources[0].truncated, true);
  assert.equal(read.sources[0].text.length, 50 - searched.sources[0].text.length);
  assert.ok(read.sources[0].range.end < read.sources[0].range.total);
  assert.equal((await runner.execute(searchCall(), signal())).errorCode, "tool_text_budget_exceeded");
});

test("dynamic context allowance shrinks read ranges and cannot reset accumulated usage", async () => {
  const { runner } = setup();
  const searched = await runner.execute(searchCall(), signal());
  const used = runner.usage.textBytes;
  runner.restrictRemainingText(10);
  runner.restrictRemainingText(12_000);
  const read = await runner.execute(call("read_source", { sourceId: searched.sources[0].id }), signal());
  assert.equal(read.status, "truncated");
  assert.equal(read.sources[0].text.length, 10);
  assert.equal(runner.usage.textBytes, used + 10);
  assert.equal((await runner.execute(searchCall(), signal())).errorCode, "tool_text_budget_exceeded");
  assert.throws(() => runner.restrictRemainingText(-1), /invalid_tool_arguments/);
});

// Allowance changes during awaits must take effect before any new evidence is recorded.
test("shrinking context allowance while fetching applies before evidence is recorded", async () => {
  let finish!: (value: Response) => void;
  let pendingRead = false;
  const { runner } = setup({ fetch: async url => {
    if (String(url).startsWith(BRAVE_SEARCH_ENDPOINT)) return searchResponse();
    pendingRead = true;
    return new Promise<Response>(resolve => { finish = resolve; });
  } });
  const searched = await runner.execute(searchCall(), signal());
  const read = runner.execute(call("read_source", { sourceId: searched.sources[0].id }), signal());
  while (!pendingRead) await new Promise(resolve => setTimeout(resolve, 0));
  runner.restrictRemainingText(5);
  finish(new Response(html, { headers: { "content-type": "text/html" } }));
  const result = await read;
  assert.equal(result.sources[0].text.length, 5);
  assert.equal(result.sources[0].range.end, 5);
  assert.equal(result.status, "truncated");
});

// Multibyte and supplementary characters expose byte/UTF-16 offset mixups.
test("UTF-8 budgets count Chinese and emoji bytes without splitting code points", async () => {
  assert.equal(utf8Bytes("中文😀"), 10);
  assert.equal(utf8Prefix("中文😀", 9), "中文");
  assert.equal(utf8Prefix("中文😀", 10), "中文😀");
  const summary = setup({ maxTextBytes: 8, fetch: async () => Response.json({ web: { results: [{
    title: "中文来源", url: "https://react.dev/docs", description: "摘要😀继续",
  }] } }) });
  const limitedSummary = await summary.runner.execute(searchCall(), signal());
  assert.equal(limitedSummary.status, "truncated");
  assert.equal(limitedSummary.sources[0].text, "摘要");
  assert.equal(summary.runner.usage.textBytes, 6);
  assert.equal(limitedSummary.sources[0].range.end, 2);
  const body = setup({ fetch: async url => String(url).startsWith(BRAVE_SEARCH_ENDPOINT) ? searchResponse() : new Response("中文😀后续", { headers: { "content-type": "text/plain" } }) });
  const searched = await body.runner.execute(searchCall(), signal());
  const used = body.runner.usage.textBytes;
  body.runner.restrictRemainingText(9);
  const read = await body.runner.execute(call("read_source", { sourceId: searched.sources[0].id }), signal());
  assert.equal(read.sources[0].text, "中文");
  assert.equal(read.sources[0].contentHash, await hashText("中文"));
  assert.equal(body.runner.usage.textBytes, used + 6);
  assert.deepEqual(read.sources[0].range, { start: 0, end: 2, total: 6 });
  const split = await body.runner.execute(call("read_source", { sourceId: searched.sources[0].id, start: 2, end: 3 }), signal());
  assert.equal(split.errorCode, "source_range_invalid");
});

test("saved local materials read only from supplied session set without network", async () => {
  const material = await createMaterialSnapshot({ kind: "page", source: { url: "https://private.example.com/doc", title: "Authorized local material", tabId: 1, frameId: 0, documentId: "doc", navigationEpoch: 0, documentKey: "key" },
    text: "Authorized local page text that is already stored.", capturedAt: 123, scope: { kind: "main", complete: true, description: "saved visible page" } });
  const { runner, requests } = setup({ materials: [material] });
  const result = await runner.execute(call("read_material", { materialVersionId: material.id, start: 0, end: 10 }), signal());
  assert.equal(result.status, "cached");
  assert.equal(result.sources[0].kind, "material_excerpt");
  assert.equal(result.sources[0].text, material.text.slice(0, 10));
  assert.equal(result.sources[0].capturedAt, 123);
  assert.equal((await runner.execute(call("read_material", { materialVersionId: "other-session-material" }), signal())).errorCode, "material_not_found");
  assert.equal(requests.length, 0);
});

test("invalid offsets rejected before network; out-of-range offsets never produce evidence", async () => {
  const { runner, requests } = setup();
  const searched = await runner.execute(searchCall(), signal());
  for (const start of [-1, 0.5, "0"]) assert.equal((await runner.execute(call("read_source", { sourceId: searched.sources[0].id, start }), signal())).errorCode, "invalid_tool_arguments");
  assert.equal(requests.length, 1);
  const result = await runner.execute(call("read_source", { sourceId: searched.sources[0].id, start: 99999 }), signal());
  assert.equal(result.errorCode, "source_range_invalid");
  assert.deepEqual(result.sources, []);
});

test("oversized body and unsupported PDF/login/dynamic shell are explicit failures", async () => {
  const oversized = setup({ budgets: { responseBytes: 5 }, fetch: async () => new Response("A much larger response", { headers: { "content-type": "application/json" } }) });
  assert.equal((await oversized.runner.execute(searchCall(), signal())).errorCode, "source_response_too_large");
  assert.throws(() => extractPublicDocument("PDF", "https://react.dev", "application/pdf"), /source_content_type_unsupported/);
  assert.throws(() => extractPublicDocument('<html><body><input type="password"></body></html>', "https://react.dev", "text/html"), /source_private_or_pdf_unsupported/);
  assert.throws(() => extractPublicDocument('<html><body><div id="app"></div><script>renderPage()</script></body></html>', "https://react.dev", "text/html"), /source_unreadable/);
});

test("parser executes no scripts and triggers no network or image side effects", () => {
  const target = globalThis as unknown as Record<string, unknown>;
  target.toolParserRan = false;
  const result = extractPublicDocument('<html><body><main><p>Actual public document content for the reader.</p><script>globalThis.toolParserRan=true;fetch("https://exfil.example.com")</script><img src="https://exfil.example.com/pixel" onload="globalThis.toolParserRan=true"><iframe src="https://exfil.example.com"></iframe><pre>a\n  b</pre></main></body></html>', "https://react.dev", "text/html");
  assert.equal(target.toolParserRan, false);
  assert.ok(!result.text.includes("exfil"));
  assert.match(result.text, /a\n  b/);
  delete target.toolParserRan;
});

// Delayed responses must not revive canceled work or release queued network requests.
test("cancel propagates and ignores late fetch responses without starting queued work", async () => {
  let resolve!: (value: Response) => void;
  let calls = 0;
  const { runner } = setup({ fetch: async () => { calls++; return new Promise<Response>(done => { resolve = done; }); } });
  const controller = new AbortController();
  const pending = runner.execute(searchCall(), controller.signal);
  const queued = runner.execute(searchCall(), controller.signal);
  await new Promise(done => setTimeout(done, 0));
  controller.abort();
  await assert.rejects(pending, /tool_cancelled/);
  await assert.rejects(queued, /tool_cancelled/);
  resolve(searchResponse());
  await new Promise(done => setTimeout(done, 0));
  assert.equal(calls, 1);
  assert.equal(runner.usage.textBytes, 0);
});

test("cancel interrupts pending permission checks and late results never become sources", async () => {
  let checks = 0;
  let finish!: (value: boolean) => void;
  const { runner } = setup({ hasPermission: async () => ++checks === 1 ? true : new Promise<boolean>(resolve => { finish = resolve; }) });
  const controller = new AbortController();
  const pending = runner.execute(searchCall(), controller.signal);
  while (checks < 2) await new Promise(resolve => setTimeout(resolve, 0));
  controller.abort();
  await assert.rejects(pending, /tool_cancelled/);
  finish(true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(runner.usage.textBytes, 0);
  const result = await runner.execute(call("read_source", { sourceId: "turn-one:E1" }), signal());
  assert.equal(result.errorCode, "source_not_registered");
});

test("timeout and HTTP errors retain redacted fixed categories", async () => {
  const timed = setup({ budgets: { searchTimeoutMs: 5 }, fetch: async () => new Promise<Response>(() => {}) });
  assert.equal((await timed.runner.execute(searchCall(), signal())).errorCode, "tool_timeout");
  for (const [status, expected] of [[401, "tool_http_auth"], [429, "tool_http_rate_limited"], [500, "tool_http_failed"]] as const) {
    const failing = setup({ fetch: async () => new Response("SECRET_SERVER_DIAGNOSTIC", { status }) });
    const result = await failing.runner.execute(searchCall(), signal());
    assert.equal(result.errorCode, expected);
    assert.ok(!JSON.stringify(result).includes("SECRET_SERVER_DIAGNOSTIC"));
  }
});

test("closed evidence projection strips incidental credential fields and validates exact range", async () => {
  const { runner } = setup();
  const source = (await runner.execute(searchCall(), signal())).sources[0];
  const clean = snapshotExternalSource({ ...source, secret: "SECRET", version: { ...source.version, key: "SECRET" }, range: { ...source.range, auth: "SECRET" } } as typeof source);
  assert.ok(!JSON.stringify(clean).includes("SECRET"));
  assert.throws(() => snapshotExternalSource({ ...source, range: { ...source.range, end: 1 } }), /invalid_external_source/);
});

test("version evidence distinguishes requested, different, and unknown versions", () => {
  assert.equal(detectSourceVersion("https://react.dev/v18/docs", "", "React", "19").match, "different");
  assert.equal(detectSourceVersion("https://react.dev/latest/docs", "Published 2026-11-16", "React", "19").match, "unknown");
  assert.equal(detectSourceVersion("https://react.dev/docs", "Version 19.2", "React", "19.2").match, "same");
});
