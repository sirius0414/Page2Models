/** Offline regression coverage for the experimental PKCE, callback, ID-token, and SSE helpers. */

import test from "node:test";
import assert from "node:assert/strict";
import { AUTH_ORIGIN, RESOURCE, challenge, makeAttempt, authorizeUrl, inspectCallback, tokenBody, base64url, verifyIdToken, consumeResponseStream, validateMetadata } from "../core.mjs";

// Use the published vector to catch encoding or digest errors independently of random attempt generation.
test("PKCE matches RFC 7636 S256 test vector", async () => {
  assert.equal(await challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("new and returning registrations use correct client and exact redirect URI", async () => {
  const first = await makeAttempt("urn:uuid:test", null);
  const auth = new URL(authorizeUrl(first));
  assert.equal(auth.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(auth.searchParams.get("agent_name_hint"), "Page2Models SIWC PoC");
  const body = tokenBody(first, { code: "fixture", clientId: "issued" });
  assert.equal(body.get("client_id"), "issued");
  assert.equal(body.get("redirect_uri"), auth.searchParams.get("redirect_uri"));
  assert.equal(body.get("resource"), RESOURCE);
  const again = await makeAttempt("urn:uuid:test", { clientId: "issued", subject: "subject" });
  assert.equal(new URL(authorizeUrl(again)).searchParams.has("agent_name_hint"), false);
  assert.notEqual(first.state, again.state);
  assert.notEqual(first.verifier, again.verifier);
});

// Mutate one callback binding at a time while keeping the remaining attempt fields valid.
test("callback rejects foreign tabs, ports, paths, frames, states, duplicated params and replay", async () => {
  const attempt = await makeAttempt("urn:uuid:test", null);
  attempt.tabId = 17;
  const callback = new URL(attempt.redirectUri);
  callback.search = new URLSearchParams({ code: "fixture", state: attempt.state, client_id: "issued" });
  const details = { url: callback.href, tabId: 17, type: "main_frame" };
  assert.deepEqual(inspectCallback(details, attempt), { code: "fixture", clientId: "issued" });
  assert.equal(inspectCallback({ ...details, tabId: 18 }, attempt), null);
  assert.equal(inspectCallback({ ...details, type: "sub_frame" }, attempt), null);
  assert.equal(inspectCallback({ ...details, url: details.url.replace("/auth/callback", "/callback") }, attempt), null);
  const wrongPort = new URL(callback); wrongPort.port = String(Number(callback.port) + 1);
  assert.equal(inspectCallback({ ...details, url: wrongPort.href }, attempt), null);
  const wrongState = new URL(callback); wrongState.searchParams.set("state", "attacker");
  assert.throws(() => inspectCallback({ ...details, url: wrongState.href }, attempt), /state_mismatch/);
  assert.throws(() => inspectCallback({ ...details, url: `${details.url}&state=duplicate` }, attempt), /duplicate/);
  assert.throws(() => inspectCallback(details, attempt, attempt.createdAt + 600001), /expired/);
  attempt.consumed = true;
  assert.equal(inspectCallback(details, attempt), null);
});

test("callback requires issued client and cannot replace a returning registration", async () => {
  const first = await makeAttempt("urn:uuid:test", null); first.tabId = 1;
  const url = new URL(first.redirectUri);
  url.search = new URLSearchParams({ code: "fixture", state: first.state });
  assert.throws(() => inspectCallback({ url: url.href, tabId: 1, type: "main_frame" }, first), /missing_issued_client/);
  first.clientId = "saved-client";
  assert.equal(inspectCallback({ url: url.href, tabId: 1, type: "main_frame" }, first).clientId, "saved-client");
  url.searchParams.set("client_id", "different-client");
  assert.throws(() => inspectCallback({ url: url.href, tabId: 1, type: "main_frame" }, first), /client_id_mismatch/);
  url.searchParams.set("error", "access_denied");
  assert.throws(() => inspectCallback({ url: url.href, tabId: 1, type: "main_frame" }, first), /authorization_denied/);
});

test("ID token requires genuine signature and matching identity, nonce, audience and expiry", async () => {
  // Real signatures distinguish claim validation failures from a parser that merely trusts decoded JSON.
  const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwks = { keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }] };
  const encode = (v) => base64url(new TextEncoder().encode(JSON.stringify(v)));
  const claims = { iss: AUTH_ORIGIN, aud: "issued", sub: "subject", exp: 2000, iat: 900, nonce: "nonce" };
  /** Sign each altered payload so individual claim checks are exercised after signature verification. */
  async function sign(payload) {
    const input = `${encode({ alg: "RS256", kid: "test-key" })}.${encode(payload)}`;
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(input));
    return `${input}.${base64url(new Uint8Array(signature))}`;
  }
  const expected = { clientId: "issued", nonce: "nonce", subject: "subject" };
  const jwt = await sign(claims);
  assert.equal((await verifyIdToken(jwt, jwks, expected, 1000)).sub, "subject");
  for (const [field, value] of [["nonce", "bad"], ["aud", "other-client"], ["iss", "https://attacker.invalid"], ["sub", "other-user"], ["exp", 1000]]) {
    await assert.rejects(verifyIdToken(await sign({ ...claims, [field]: value }), jwks, expected, 1000));
  }
  const parts = jwt.split("."); parts[1] = encode({ ...claims, sub: "forged" });
  await assert.rejects(verifyIdToken(parts.join("."), jwks, expected, 1000), /signature_invalid/);
  const none = `${encode({ alg: "none" })}.${encode(claims)}.AA`;
  await assert.rejects(verifyIdToken(none, jwks, expected, 1000), /unsupported/);
});

/** Fragment bytes rather than characters to exercise UTF-8 decoding across chunk boundaries. */
function stream(text, width = 7) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += width) controller.enqueue(bytes.slice(i, i + width));
    controller.close();
  } });
}
// Visible output alone is insufficient: the stream must also carry its trusted completion event.
test("SSE handles split UTF-8 and CRLF; only response.completed is success", async () => {
  let output = "";
  await consumeResponseStream(stream('data: {"type":"response.output_text.delta","delta":"你好"}\r\n\r\ndata: {"type":"response.completed"}\r\n\r\n', 1), (s) => { output += s; });
  assert.equal(output, "你好");
  await assert.rejects(consumeResponseStream(stream('data: {"type":"response.output_text.delta","delta":"POC_OK"}\n\n')), /without_response_completed/);
  for (const type of ["response.failed", "response.incomplete", "error"]) {
    await assert.rejects(consumeResponseStream(stream(`data: {"type":"${type}"}\n\n`)));
  }
});

// Discovery is untrusted input until all credential/key destinations satisfy the pinned origin policy.
test("discovery cannot redirect credentials or JWKS to another origin", () => {
  const metadata = { issuer: AUTH_ORIGIN, token_endpoint: `${AUTH_ORIGIN}/api/accounts/oauth/token`, authorization_endpoint: `${AUTH_ORIGIN}/api/accounts/authorize`, jwks_uri: `${AUTH_ORIGIN}/.well-known/jwks.json`, revocation_endpoint: `${AUTH_ORIGIN}/api/accounts/oauth/revoke` };
  assert.equal(validateMetadata(metadata), metadata);
  assert.throws(() => validateMetadata({ ...metadata, jwks_uri: "https://attacker.invalid/jwks" }), /untrusted/);
  assert.throws(() => validateMetadata({ ...metadata, token_endpoint: "https://attacker.invalid/token" }), /unexpected/);
});
