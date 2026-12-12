import assert from "node:assert/strict";
import test from "node:test";
import { connectionEndpoint, createConnectionRevision, snapshotConnectionRevision } from "../src/providers/connections";
import { fetchModelIds } from "../src/providers/model-list";

const baseUrl = "https://model.example:8443/proxy/v1///";
const key = "fixture-only";

test("discovery sends the draft key to the exact models route and returns unique, saveable IDs", async () => {
  const { signal } = new AbortController();
  const models = await fetchModelIds(baseUrl, ` ${key} `, signal, async (url, init) => {
    assert.equal(url, "https://model.example:8443/proxy/v1/models");
    assert.equal(init?.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.signal, signal);
    assert.equal(init.body, undefined);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), `Bearer ${key}`);
    assert.equal(headers.get("Accept"), "application/json");
    return Response.json({ object: "list", data: [
      { id: " 模型 " }, null, { id: "other/model:1", description: key }, {}, { id: "模型" },
      { id: 7 }, { id: " " }, { id: "x".repeat(201) }, { id: "broken\nid" },
    ] });
  });
  assert.deepEqual(models, ["模型", "other/model:1"]);
});

test("a provider can return a valid empty model list", async () => {
  const models = await fetchModelIds("http://localhost:8080/v1", key, new AbortController().signal,
    async () => Response.json({ data: [] }));
  assert.deepEqual(models, []);
});

test("an empty query or fragment marker in a new or stored base URL preserves the API path", async () => {
  const revision = createConnectionRevision({ protocol: "responses", label: "Proxy", baseUrl, modelId: "m", toolsEnabled: false });
  for (const suffix of ["?", "#", "?#"]) {
    const raw = revision.baseUrl + "/" + suffix;
    const restored = snapshotConnectionRevision({ ...revision, baseUrl: raw }, { stored: true });
    assert.equal(restored.id, revision.id);
    assert.equal(connectionEndpoint(restored), revision.baseUrl + "/responses");
    await fetchModelIds(raw, key, new AbortController().signal, async url => {
      assert.equal(url, revision.baseUrl + "/models");
      return Response.json({ data: [] });
    });
  }
});

test("discovery reports only safe categories for rejection, unsupported APIs and network failures", async () => {
  const { signal } = new AbortController();
  for (const [status, code] of [
    [401, "authentication"], [403, "authentication"], [404, "unsupported"], [405, "unsupported"],
    [501, "unsupported"], [429, "failed"], [500, "failed"],
  ] as const) {
    const response = new Response(key, { status });
    await assert.rejects(fetchModelIds(baseUrl, key, signal, async () => response), { code, message: code });
  }
  await assert.rejects(fetchModelIds(baseUrl, key, signal, async () => new Response(`malformed ${key}`)),
    { code: "failed", message: "failed" });
  await assert.rejects(fetchModelIds(baseUrl, key, signal, async () => Response.json({ error: key })),
    { code: "unsupported", message: "unsupported" });
  await assert.rejects(fetchModelIds(baseUrl, key, signal, async () => { throw new Error(key); }),
    { code: "failed", message: "failed" });
});

test("discovery rejects invalid endpoints and credentials or cancellation before sending", async () => {
  let requests = 0;
  const fetcher = async () => { requests++; return Response.json({ data: [] }); };
  const { signal } = new AbortController();
  for (const url of ["http://model.example", "https://me:secret@model.example", "https://model.example/v1?key=secret"]) {
    await assert.rejects(fetchModelIds(url, key, signal, fetcher), { code: "failed" });
  }
  for (const invalidKey of ["", "  ", "example\nsecond-line", "x".repeat(16_385)]) {
    await assert.rejects(fetchModelIds(baseUrl, invalidKey, signal, fetcher), { code: "failed" });
  }
  await assert.rejects(fetchModelIds(baseUrl, key, AbortSignal.abort(key), fetcher), { code: "failed" });
  assert.equal(requests, 0);
});

test("discovery cancels an incomplete response when the draft changes or the response exceeds budget", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const stalled = new Response(new ReadableStream({
    pull() { controller.abort(key); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }));
  await assert.rejects(fetchModelIds(baseUrl, key, controller.signal, async () => stalled), { code: "failed", message: "failed" });
  assert.equal(cancelled, true);
  const oversized = new Response(new ReadableStream({
    start(stream) { stream.enqueue(new Uint8Array(8_000_001)); },
  }));
  await assert.rejects(fetchModelIds(baseUrl, key, new AbortController().signal, async () => oversized), { code: "failed" });
});
