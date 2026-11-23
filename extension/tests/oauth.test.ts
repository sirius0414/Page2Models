/** Exercises OAuth trust boundaries, browser lifecycle races, and bounded streaming with local fixtures. */

import test from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { readSettings } from "../src/storage/local-value";
import { OAuthClient, type AuthBrowser } from "../src/auth/oauth";
import {
  AUTH_ORIGIN, AUTHORIZE, RESOURCE, TOKEN, ProtocolError, base64url, challenge,
  makeAttempt, inspectCallback, validateMetadata, verifyIdToken, consumeResponseStream,
  executeResponse, listModels, revokeUnclaimedSession, type CallbackDetails, type Fetcher, type Jwks,
} from "../src/auth/protocol";

const metadata = { issuer: AUTH_ORIGIN, authorization_endpoint: AUTHORIZE, token_endpoint: TOKEN,
  jwks_uri: `${AUTH_ORIGIN}/jwks`, revocation_endpoint: `${AUTH_ORIGIN}/revoke` };
// Sign fixture tokens with real Web Crypto keys so claim tests still exercise signature verification.
const keyPromise = crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
/** Produce a valid RS256 token whose claims can be selectively corrupted by a test. */
async function signed(claims: Record<string, unknown>) {
  const keys = await keyPromise;
  const content = `${encode({ alg: "RS256", kid: "fixture-key" })}.${encode(claims)}`;
  const bytes = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(content));
  return `${content}.${base64url(new Uint8Array(bytes))}`;
}
/** Expose the matching public key through the same JWKS shape used by discovery. */
async function jwks(): Promise<Jwks> {
  return { keys: [{ ...await crypto.subtle.exportKey("jwk", (await keyPromise).publicKey), kid: "fixture-key" }] };
}
const claims = { iss: AUTH_ORIGIN, aud: "issued-client", sub: "subject", nonce: "nonce", iat: 900, exp: 2000 };
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } }); }
/** Split encoded bytes at arbitrary boundaries and optionally leave the stream open after completion. */
function stream(text: string, close = true, width = 5) {
  const bytes = new TextEncoder().encode(text);
  let cancelled = false;
  return { stream: new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += width) controller.enqueue(bytes.slice(i, i + width));
      if (close) controller.close();
    },
    cancel() { cancelled = true; },
  }), cancelled: () => cancelled };
}
/** Yield bounded event-loop turns while waiting for the fake browser to reach a specific stage. */
async function until(condition: () => boolean) {
  for (let i = 0; i < 1000; i++) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail("fixture did not reach expected stage");
}

test("PKCE uses the RFC 7636 vector; callback binds tab, exact origin/path, state and client", async () => {
  assert.equal(await challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  const attempt = await makeAttempt("urn:uuid:fixture", null, 1000);
  attempt.tabId = 12;
  const url = new URL(attempt.redirectUri);
  url.search = new URLSearchParams({ state: attempt.state, code: "synthetic-code", client_id: "issued-client" }).toString();
  const details = { url: url.href, tabId: 12, type: "main_frame" };
  assert.deepEqual(inspectCallback(details, attempt, 1000), { code: "synthetic-code", clientId: "issued-client" });
  assert.equal(inspectCallback({ ...details, tabId: 15 }, attempt, 1000), null);
  assert.equal(inspectCallback({ ...details, type: "sub_frame" }, attempt, 1000), null);
  assert.equal(inspectCallback({ ...details, url: details.url.replace("/auth/callback", "/other") }, attempt, 1000), null);
  const wrongOrigin = new URL(url); wrongOrigin.port = String(Number(url.port) + 1);
  assert.equal(inspectCallback({ ...details, url: wrongOrigin.href }, attempt, 1000), null);
  assert.throws(() => inspectCallback({ ...details, url: `${url.href}&state=duplicate` }, attempt, 1000), /duplicate/);
  assert.throws(() => inspectCallback({ ...details, url: `${url.href}#fragment` }, attempt, 1000), /invalid_callback/);
  assert.throws(() => inspectCallback(details, attempt, 601001), /expired/);
  const wrongState = new URL(url); wrongState.searchParams.set("state", "wrong");
  assert.throws(() => inspectCallback({ ...details, url: wrongState.href }, attempt, 1000), /state_mismatch/);
  attempt.clientId = "original-client";
  assert.throws(() => inspectCallback(details, attempt, 1000), /client_id_mismatch/);
  attempt.consumed = true;
  assert.equal(inspectCallback(details, attempt, 1000), null);
});

test("ID token verifies RSA signature and identity; refreshed nonce may be absent but never mismatched", async () => {
  const keys = await jwks();
  const expected = { clientId: "issued-client", subject: "subject", nonce: "nonce" };
  assert.equal((await verifyIdToken(await signed(claims), keys, expected, 1000)).sub, "subject");
  for (const patch of [{ sub: "other" }, { nonce: "other" }, { iss: "https://attacker.invalid" },
    { aud: ["issued-client", "other"], azp: "other" }, { exp: 999 }, { iat: "900" }, { nbf: "tomorrow" }]) {
    await assert.rejects(verifyIdToken(await signed({ ...claims, ...patch }), keys, expected, 1000));
  }
  const { nonce: _nonce, ...noNonce } = claims;
  await assert.rejects(verifyIdToken(await signed(noNonce), keys, expected, 1000), /nonce/);
  await verifyIdToken(await signed(noNonce), keys, { ...expected, allowMissingNonce: true }, 1000);
  await assert.rejects(verifyIdToken(await signed({ ...claims, nonce: "wrong" }), keys,
    { ...expected, allowMissingNonce: true }, 1000), /nonce/);
  const jwt = (await signed(claims)).split("."); jwt[1] = encode({ ...claims, sub: "forged" });
  await assert.rejects(verifyIdToken(jwt.join("."), keys, expected, 1000), /signature/);
  await assert.rejects(verifyIdToken(`${encode({ alg: "none" })}.${encode(claims)}.AA`, keys, expected, 1000), /unsupported/);
  assert.throws(() => validateMetadata({ ...metadata, revocation_endpoint: "https://attacker.invalid/revoke" }), /untrusted/);
  assert.throws(() => validateMetadata({ ...metadata, token_endpoint: "https://attacker.invalid/token" }), /unexpected/);
});

test("SSE completes at the trusted terminal event without waiting for EOF; handles split UTF-8", async () => {
  const fixture = stream('data: {"type":"response.output_text.delta","delta":"你好"}\r\n\r\ndata: {"type":"response.completed"}\r\n\r\n', false, 1);
  let output = "";
  await consumeResponseStream(fixture.stream, async (delta) => { output += delta; });
  assert.equal(output, "你好");
  assert.equal(fixture.cancelled(), true);
  await assert.rejects(consumeResponseStream(stream('data: {"type":"response.output_text.delta","delta":"partial"}\n\n').stream), /without_response_completed/);
  for (const type of ["response.incomplete", "response.failed", "error"]) {
    await assert.rejects(consumeResponseStream(stream(`data: {"type":"${type}"}\n\n`).stream));
  }
  await assert.rejects(consumeResponseStream(stream('data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}\n\n').stream), /subscription_sharing_usage_limit_exceeded/);
  const controller = new AbortController();
  const pending = consumeResponseStream(stream("", false).stream, () => {}, controller.signal);
  controller.abort();
  await assert.rejects(pending, /cancelled/);
});

test("Responses uses the public SIWC endpoint and does not replay failed or cancelled inference", async () => {
  let calls = 0;
  const fetcher: Fetcher = async (url, init) => {
    calls++;
    assert.equal(url, `${RESOURCE}/responses`);
    assert.equal(init?.credentials, "omit"); assert.equal(init?.redirect, "error");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.store, false); assert.equal(body.stream, true);
    assert.equal(body.previous_response_id, undefined);
    return json({ error: { code: "untrusted-secret-echo", message: "synthetic-secret" } }, 401);
  };
  await assert.rejects(executeResponse({ accessToken: "synthetic-access", model: "fixture-model",
    input: [{ role: "user", content: "hello" }], signal: new AbortController().signal, onDelta() {}, fetch: fetcher }),
  (error: unknown) => error instanceof ProtocolError && error.code === "responses_http_401" && error.status === 401);
  assert.equal(calls, 1);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(executeResponse({ accessToken: "synthetic-access", model: "fixture-model", input: [],
    signal: controller.signal, onDelta() {}, fetch: fetcher }), /cancelled/);
  assert.equal(calls, 1);
  const models = await listModels("synthetic-access", { fetch: async () => json({ models: [
    { visibility: "hidden", slug: "hidden" }, { visibility: "list", slug: "visible", display_name: "Visible" },
  ] }) });
  assert.deepEqual(models, [{ id: "visible", label: "Visible" }]);
});

test("Responses reads a valid SSE body when the successful server response omits Content-Type", async () => {
  for (const contentType of [null, "Text/Event-Stream; charset=utf-8"]) {
    const fixture = stream('data: {"type":"response.output_text.delta","delta":"你好"}\n\ndata: {"type":"response.completed"}\n\n', false, 1);
    let calls = 0, output = "";
    await executeResponse({ accessToken: "synthetic-access", model: "fixture-model",
      input: [{ role: "user", content: "你好" }], signal: new AbortController().signal,
      onDelta(delta) { output += delta; }, fetch: async (_url, init) => {
        calls++;
        assert.equal(new Headers(init?.headers).get("Accept"), "text/event-stream");
        const response = new Response(fixture.stream, { headers: contentType ? { "Content-Type": contentType } : {} });
        assert.equal(response.headers.get("Content-Type"), contentType);
        return response;
      } });
    assert.equal(output, "你好");
    assert.equal(calls, 1);
    assert.equal(fixture.cancelled(), true);
  }
});

test("Responses without Content-Type still requires a complete, valid SSE stream and never replays", async () => {
  const cases = [
    { body: 'data: {"type":"response.output_text.delta","delta":"partial"}\n\ndata: [DONE]\n\n', code: "stream_ended_without_response_completed", output: "partial" },
    { body: 'data: {"type":"response.failed"}\n\n', code: "response_failed", output: "" },
    { body: 'data: {"type":"response.incomplete"}\n\n', code: "response_incomplete", output: "" },
    { body: 'data: {invalid json}\n\n', code: "invalid_sse_json", output: "" },
    { body: '<html>synthetic-untrusted-response</html>', code: "stream_ended_without_response_completed", output: "" },
    { body: '', code: "stream_ended_without_response_completed", output: "" },
  ];
  for (const fixture of cases) {
    let calls = 0, output = "";
    await assert.rejects(executeResponse({ accessToken: "synthetic-access", model: "fixture-model", input: [],
      signal: new AbortController().signal, onDelta(delta) { output += delta; },
      fetch: async () => { calls++; return new Response(stream(fixture.body).stream); },
    }), (error: unknown) => error instanceof ProtocolError && error.code === fixture.code);
    assert.equal(output, fixture.output);
    assert.equal(calls, 1);
  }
});

test("Responses rejects explicitly incompatible media types before displaying any body", async () => {
  for (const contentType of ["application/json", "text/html", "text/event-streaming", "application/json; note=text/event-stream"]) {
    const fixture = stream('data: {"type":"response.output_text.delta","delta":"must not display"}\n\ndata: {"type":"response.completed"}\n\n', false);
    await assert.rejects(executeResponse({ accessToken: "synthetic-access", model: "fixture-model", input: [],
      signal: new AbortController().signal, onDelta() { assert.fail("incompatible response was displayed"); },
      fetch: async () => new Response(fixture.stream, { headers: { "Content-Type": contentType } }),
    }), (error: unknown) => error instanceof ProtocolError && error.code === "responses_unexpected_content_type");
    assert.equal(fixture.cancelled(), true);
  }
});

test("unclaimed-session cleanup confirms only HTTP 200 and redacts every failure", async () => {
  const tokens = { refresh_token: "synthetic-refresh" };
  const identity = { clientId: "issued-client" };
  let calls = 0;
  const success: Fetcher = async (url, init) => {
    calls++;
    assert.equal(url, metadata.revocation_endpoint);
    assert.equal(init?.redirect, "error"); assert.equal(init?.credentials, "omit");
    assert.ok(init?.signal);
    const body = init?.body as URLSearchParams;
    assert.deepEqual(Object.fromEntries(body), { token: "synthetic-refresh", token_type_hint: "refresh_token", client_id: "issued-client" });
    return new Response(null, { status: 200 });
  };
  assert.deepEqual(await revokeUnclaimedSession(tokens, identity, metadata, success), { remoteRevoked: true });
  assert.deepEqual(await revokeUnclaimedSession(tokens, identity, metadata,
    async () => json({ error: "synthetic-secret" }, 503)), { remoteRevoked: false });
  assert.deepEqual(await revokeUnclaimedSession(tokens, identity, metadata,
    async () => { throw new Error("synthetic-secret"); }), { remoteRevoked: false });
  assert.deepEqual(await revokeUnclaimedSession(tokens, identity,
    { ...metadata, revocation_endpoint: "https://attacker.invalid/revoke" }, success), { remoteRevoked: false });
  assert.deepEqual(await revokeUnclaimedSession(tokens, { clientId: "dynamic_agent_client" }, metadata, success), { remoteRevoked: false });
  assert.equal(calls, 1);
});

test("unclaimed-session cleanup has a hard deadline even if fetch ignores cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal | undefined;
  const pending = revokeUnclaimedSession({ refresh_token: "synthetic-refresh" }, { clientId: "issued-client" }, metadata,
    async (_url, init) => { signal = init?.signal ?? undefined; return new Promise<Response>(() => {}); });
  t.mock.timers.tick(25_000);
  assert.deepEqual(await pending, { remoteRevoked: false });
  assert.equal(signal?.aborted, true);
});

/** Capture storage writes, navigation, and request listeners without opening a real login window. */
function browserFixture() {
  const values: Record<string, unknown> = {};
  const writes: Record<string, unknown>[] = [];
  const removed: number[] = [];
  const navigations: string[] = [];
  const listeners = new Set<(details: CallbackDetails) => void>();
  let inCallback = false;
  // Keep a trap outside AuthBrowser's production interface so any regression
  // to automatic tab closure fails, including during page/dispose cleanup.
  const tabs: AuthBrowser["tabs"] & { remove(id: number): Promise<void> } = {
    async create() { assert.equal(listeners.size, 1); return { id: 71 }; },
    async update(_id, { url }) {
      assert.equal(inCallback, false, "webRequest callback must not navigate a tab");
      navigations.push(url);
    },
    remove(id) { removed.push(id); throw new Error("automatic_tab_closure_forbidden"); },
  };
  const browser: AuthBrowser = {
    storage: { local: { async get() { return { ...values }; }, async set(value) { writes.push(value); Object.assign(values, value); } } },
    tabs,
    webRequest: { onBeforeRequest: { addListener(listener) { listeners.add(listener); }, removeListener(listener) { listeners.delete(listener); } } },
  };
  return { browser, values, writes, removed, navigations, listeners,
    callback(url: string) {
      inCallback = true;
      try { for (const listener of listeners) listener({ tabId: 71, type: "main_frame", url }); }
      finally { inCallback = false; }
    } };
}
/** Enforce user ownership of the authorization tab after success, cancellation, or teardown. */
function assertTabsRetained(b: ReturnType<typeof browserFixture>, navigationCount = 1) {
  assert.deepEqual(b.removed, [], "OAuth must never automatically close a browser tab");
  assert.equal(b.navigations.length, navigationCount, "only the initial authorization navigation is allowed");
}
/** Echo the actual attempt state and redirect so callback tests stay bound to the generated attempt. */
function callbackUrl(authorization: string): string {
  const auth = new URL(authorization);
  const url = new URL(auth.searchParams.get("redirect_uri")!);
  url.search = new URLSearchParams({ state: auth.searchParams.get("state")!, code: "synthetic-code", client_id: "issued-client" }).toString();
  return url.href;
}
/** Bind the fixture ID token to the authorization request nonce while using synthetic credentials. */
async function tokenResponse(authorization: string) {
  const auth = new URL(authorization);
  return { access_token: "synthetic-access", refresh_token: "synthetic-refresh", token_type: "Bearer", expires_in: 3600,
    scope: "openid resource.invoke chatgpt.tokens.use.direct offline_access", id_token: await signed({ ...claims,
      nonce: auth.searchParams.get("nonce"), iat: 900, exp: 2000 }) };
}

test("OAuth verifies a real signed ID token and persists only non-secret registration metadata", async () => {
  const b = browserFixture();
  let exchanges = 0;
  const fetcher: Fetcher = async (url, init) => {
    if (String(url).endsWith("openid-configuration")) return json(metadata);
    if (url === metadata.jwks_uri) return json(await jwks());
    assert.equal(url, TOKEN); exchanges++;
    const body = init?.body as URLSearchParams;
    assert.equal(body.get("client_id"), "issued-client");
    assert.equal(body.get("resource"), RESOURCE);
    assert.equal(body.get("redirect_uri"), new URL(b.navigations[0]!).searchParams.get("redirect_uri"));
    assert.ok(body.get("code_verifier"));
    return json(await tokenResponse(b.navigations[0]!));
  };
  const client = new OAuthClient({ browser: b.browser, fetch: fetcher, now: () => 1_000_000 });
  const pending = client.signIn();
  await until(() => b.navigations.length > 0);
  const callback = callbackUrl(b.navigations[0]!);
  b.callback(callback); b.callback(callback);
  const result = await pending;
  assert.equal(result.identity.clientId, "issued-client"); assert.equal(result.identity.subject, "subject");
  assert.equal(result.tokens.access_token, "synthetic-access"); assert.equal(exchanges, 1);
  assert.deepEqual(Object.keys(b.values).sort(), ["hostId", "registration"]);
  assert.equal(JSON.stringify(b.values).includes("issued-client"), false);
  assert.deepEqual((await readSettings(b.browser.storage.local, ["registration"])).registration, { clientId: "issued-client", subject: "subject" });
  assert.doesNotMatch(JSON.stringify(b.writes), /synthetic-(access|refresh|code)|code_verifier|nonce|id_token/);
  assert.equal(b.listeners.size, 0);
  client.dispose();
  assertTabsRetained(b);
});

test("default native fetch keeps the global receiver during token exchange", async (t) => {
  const b = browserFixture();
  let exchanges = 0;
  // Node fetch and arrow mocks accept any receiver, unlike native Window.fetch.
  // This ordinary function models the browser's invocation contract.
  t.mock.method(globalThis, "fetch", async function (this: unknown, url: Parameters<Fetcher>[0]) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    if (String(url).endsWith("openid-configuration")) return json(metadata);
    if (url === metadata.jwks_uri) return json(await jwks());
    assert.equal(url, TOKEN);
    assert.equal(this, globalThis);
    exchanges++;
    return json(await tokenResponse(b.navigations[0]!));
  });
  const client = new OAuthClient({ browser: b.browser, now: () => 1_000_000 });
  const pending = client.signIn();
  await until(() => b.navigations.length > 0);
  b.callback(callbackUrl(b.navigations[0]!));
  assert.equal((await pending).identity.subject, "subject");
  assert.equal(exchanges, 1);
  client.dispose();
  assertTabsRetained(b);
});

test("token exchange distinguishes invocation and network failures without leaking raw errors or replaying code", async (t) => {
  for (const [error, code] of [
    [new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation"), "token_exchange_browser_invocation_error"],
    [new TypeError("Failed to fetch synthetic-secret"), "token_exchange_network_error"],
  ] as const) await t.test(code, async () => {
    const b = browserFixture();
    let exchanges = 0;
    const client = new OAuthClient({ browser: b.browser, fetch: async url => {
      if (String(url).endsWith("openid-configuration")) return json(metadata);
      assert.equal(url, TOKEN); exchanges++; throw error;
    } });
    const rejected = assert.rejects(client.signIn(), (failure: unknown) =>
      failure instanceof ProtocolError && failure.code === code && !failure.message.includes("synthetic-secret"));
    await until(() => b.navigations.length > 0);
    b.callback(callbackUrl(b.navigations[0]!));
    await rejected;
    assert.equal(exchanges, 1); assert.equal(b.listeners.size, 0);
    assert.equal(b.values.registration, undefined);
    client.dispose();
    assertTabsRetained(b);
  });
});

test("token exchange reports its deadline separately from network failure", async (t) => {
  const b = browserFixture();
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  let exchanging = false;
  const client = new OAuthClient({ browser: b.browser, fetch: async (url, init) => {
    if (String(url).endsWith("openid-configuration")) return json(metadata);
    assert.equal(url, TOKEN); exchanging = true;
    return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new DOMException("Deadline elapsed", "TimeoutError")), { once: true });
    });
  } });
  const rejected = assert.rejects(client.signIn(), (failure: unknown) =>
    failure instanceof ProtocolError && failure.code === "token_exchange_timeout");
  await until(() => b.navigations.length > 0);
  b.callback(callbackUrl(b.navigations[0]!));
  await until(() => exchanging);
  deadline.abort(new DOMException("Deadline elapsed", "TimeoutError"));
  await rejected;
  assert.equal(b.listeners.size, 0);
  client.dispose();
  assertTabsRetained(b);
});

test("cancel before tab creation resolves cannot navigate a late-created tab", async () => {
  const b = browserFixture();
  let created = false, release!: (value: { id: number }) => void;
  b.browser.tabs.create = () => { created = true; return new Promise((resolve) => { release = resolve; }); };
  const client = new OAuthClient({ browser: b.browser, fetch: async () => json(metadata) });
  const pending = client.signIn();
  const rejected = assert.rejects(pending, /authorization_cancelled/);
  await until(() => created);
  client.cancel(); release({ id: 71 });
  await rejected;
  // Drain the late create continuation, which must leave its blank tab alone.
  await new Promise<void>((resolve) => setImmediate(resolve));
  assertTabsRetained(b, 0);
  assert.equal(b.listeners.size, 0);
});

test("reauthorization reuses the saved client and refuses a different subject without overwriting registration", async () => {
  const b = browserFixture();
  b.values.hostId = "urn:uuid:existing-host";
  b.values.registration = { clientId: "issued-client", subject: "original-subject" };
  let revoked = false;
  const fetcher: Fetcher = async (url) => {
    if (String(url).endsWith("openid-configuration")) return json(metadata);
    if (url === metadata.jwks_uri) return json(await jwks());
    if (url === metadata.revocation_endpoint) { revoked = true; return new Response(null, { status: 200 }); }
    assert.equal(url, TOKEN);
    return json(await tokenResponse(b.navigations[0]!));
  };
  const client = new OAuthClient({ browser: b.browser, fetch: fetcher, now: () => 1_000_000 });
  const rejected = assert.rejects(client.signIn(), /id_token_identity_mismatch/);
  await until(() => b.navigations.length > 0);
  const auth = new URL(b.navigations[0]!);
  assert.equal(auth.searchParams.get("client_id"), "issued-client");
  assert.equal(auth.searchParams.get("ext_agent_host_id"), "urn:uuid:existing-host");
  assert.equal(auth.searchParams.has("agent_name_hint"), false);
  b.callback(callbackUrl(b.navigations[0]!));
  await rejected;
  await until(() => revoked);
  assert.equal(JSON.stringify(b.values).includes("issued-client"), false);
  assert.deepEqual((await readSettings(b.browser.storage.local, ["registration"])).registration, { clientId: "issued-client", subject: "original-subject" });
  assertTabsRetained(b);
});

// Delayed fetch completion simulates a server minting tokens despite local cancellation.
test("cancel or dispose during token exchange rejects immediately and revokes late minted credentials", async (t) => {
  for (const stop of ["cancel", "dispose"] as const) await t.test(stop, async () => {
  const b = browserFixture();
  let exchanging = false, release!: (response: Response) => void;
  const revoked: URLSearchParams[] = [];
  const fetcher: Fetcher = async (url, init) => {
    if (String(url).endsWith("openid-configuration")) return json(metadata);
    if (url === TOKEN) { exchanging = true; return new Promise((resolve) => { release = resolve; }); }
    if (url === metadata.revocation_endpoint) { revoked.push(init?.body as URLSearchParams); return new Response(null, { status: 200 }); }
    assert.fail("cancelled login must not continue identity validation");
  };
  const client = new OAuthClient({ browser: b.browser, fetch: fetcher, now: () => 1_000_000 });
  const pending = client.signIn();
  const rejected = assert.rejects(pending, /authorization_cancelled/);
  await until(() => b.navigations.length > 0);
  b.callback(callbackUrl(b.navigations[0]!));
  await until(() => exchanging);
  client[stop]();
  await rejected;
  release(json(await tokenResponse(b.navigations[0]!)));
  await until(() => revoked.length === 1);
  assert.equal(revoked[0]!.get("token"), "synthetic-refresh");
  assert.equal(revoked[0]!.get("client_id"), "issued-client");
  assert.equal(b.values.registration, undefined);
  assert.equal(b.listeners.size, 0);
  assertTabsRetained(b);
  });
});

test("authorization denial, invalid callback, cancellation and disposal retain the authorization tab", async (t) => {
  for (const outcome of ["denied", "invalid_state", "cancel", "dispose"] as const) await t.test(outcome, async () => {
    const b = browserFixture();
    const client = new OAuthClient({ browser: b.browser, fetch: async url => {
      assert.ok(String(url).endsWith("openid-configuration"), "no token exchange is allowed");
      return json(metadata);
    } });
    const code = outcome === "denied" ? "authorization_denied_or_failed"
      : outcome === "invalid_state" ? "state_mismatch" : "authorization_cancelled";
    const rejected = assert.rejects(client.signIn(), (error: unknown) => error instanceof ProtocolError && error.code === code);
    await until(() => b.navigations.length === 1);
    if (outcome === "cancel") client.cancel();
    else if (outcome === "dispose") client.dispose();
    else {
      const callback = new URL(callbackUrl(b.navigations[0]!));
      if (outcome === "denied") callback.searchParams.set("error", "access_denied");
      else callback.searchParams.set("state", "wrong");
      b.callback(callback.href);
    }
    await rejected;
    client.dispose();
    assert.equal(b.listeners.size, 0);
    assertTabsRetained(b);
  });
});

test("authorization timeout retains its tab and settles without browser page mutations", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const b = browserFixture();
  const client = new OAuthClient({ browser: b.browser, fetch: async () => json(metadata) });
  const rejected = assert.rejects(client.signIn(), /attempt_expired/);
  await until(() => b.navigations.length === 1);
  t.mock.timers.tick(600_000);
  await rejected;
  assert.equal(b.listeners.size, 0);
  assertTabsRetained(b);
});

// Browser API teardown failures must not reopen an already consumed authorization callback.
test("throwing listener removal cannot block success or duplicate a consumed exchange", async () => {
  const b = browserFixture();
  b.browser.webRequest.onBeforeRequest.removeListener = () => { throw new Error("Extension context invalidated"); };
  let exchanges = 0;
  const client = new OAuthClient({ browser: b.browser, now: () => 1_000_000, fetch: async url => {
    if (String(url).endsWith("openid-configuration")) return json(metadata);
    if (url === metadata.jwks_uri) return json(await jwks());
    assert.equal(url, TOKEN); exchanges++;
    return json(await tokenResponse(b.navigations[0]!));
  } });
  const pending = client.signIn();
  await until(() => b.navigations.length === 1);
  const callback = callbackUrl(b.navigations[0]!);
  b.callback(callback); b.callback(callback);
  assert.equal((await pending).identity.subject, "subject");
  b.callback(callback);
  assert.equal(exchanges, 1);
  client.dispose();
  assertTabsRetained(b);
});

test("throwing listener removal cannot block cancellation or start a late exchange", async () => {
  const b = browserFixture();
  b.browser.webRequest.onBeforeRequest.removeListener = () => { throw new Error("Extension context invalidated"); };
  let calls = 0;
  const client = new OAuthClient({ browser: b.browser, fetch: async () => { calls++; return json(metadata); } });
  const rejected = assert.rejects(client.signIn(), /authorization_cancelled/);
  await until(() => b.navigations.length === 1);
  client.dispose();
  await rejected;
  b.callback(callbackUrl(b.navigations[0]!));
  assert.equal(calls, 1);
  assertTabsRetained(b);
});

test("dispose during callback processing prevents exchange before any token request begins", async () => {
  const b = browserFixture();
  let calls = 0;
  const client = new OAuthClient({ browser: b.browser, fetch: async () => { calls++; return json(metadata); },
    onStage(stage) { if (stage === "oauth_callback") client.dispose(); },
  });
  const rejected = assert.rejects(client.signIn(), /authorization_cancelled/);
  await until(() => b.navigations.length === 1);
  b.callback(callbackUrl(b.navigations[0]!));
  await rejected;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assertTabsRetained(b);
});
