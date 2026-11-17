/** Tests credential isolation, rotating-token concurrency, refresh timing, and logout races offline. */

import test from "node:test";
import assert from "node:assert/strict";
import { TokenSession, TokenSessionError } from "../src/auth/token-session.js";
import type { TokenSessionOptions, TokenErrorCode } from "../src/auth/token-session.js";
import { AUTH_ORIGIN, RESOURCE, TOKEN } from "../src/auth/protocol.js";
import type { OAuthTokenResponse } from "../src/auth/protocol.js";

const identity = { clientId: "issued-client", subject: "account-subject", nonce: "initial-nonce" };
const scope = "openid offline_access resource.invoke chatgpt.tokens.use.direct";
const revokeEndpoint = `${AUTH_ORIGIN}/api/accounts/oauth/revoke`;
const initialTime = 1_790_000_000_000;
/** Synthetic token sets use distinct suffixes to reveal accidental reuse after rotation. */
function tokens(suffix = "1", patch: Partial<OAuthTokenResponse> = {}): OAuthTokenResponse {
  return { access_token: `access-secret-${suffix}`, refresh_token: `refresh-secret-${suffix}`, token_type: "Bearer", expires_in: 120, scope, ...patch };
}
function response(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}
/** Hold network or verification completion until a lifecycle race has been arranged. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
/** Install a known identity with a controllable clock and no live network dependency. */
function fixture(fetcher: typeof fetch, options: Partial<TokenSessionOptions> = {}) {
  let now = initialTime;
  const session = new TokenSession({ fetch: fetcher, now: () => now, refreshSkewMs: 1_000, ...options });
  session.install(tokens(), identity);
  return { session, time: () => now, setTime: (value: number) => { now = value; }, due: () => { now = session.status().nextRefreshAt!; } };
}
/** Verify the public error surface contains only the expected stable machine code. */
function rejectsCode(promise: Promise<unknown>, code: TokenErrorCode) {
  return assert.rejects(promise, (error: unknown) => error instanceof TokenSessionError && error.code === code && error.message === code);
}

test("status and serialization never reveal credentials; a valid access token does not refresh early", async () => {
  let calls = 0;
  const { session } = fixture(async () => { calls++; return response(tokens("2")); });
  assert.equal(session.status().state, "ready");
  assert.equal(session.status().expiresAt, initialTime + 120_000);
  assert.equal(session.status().nextRefreshAt, initialTime + 119_000);
  assert.equal(await session.accessToken(), "access-secret-1");
  await rejectsCode(session.refresh(), "refresh_not_due");
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(session), "{}");
  for (const secret of ["access-secret", "refresh-secret", "initial-nonce"]) assert.ok(!JSON.stringify(session.status()).includes(secret));
});

test("accessGrant captures the token and its rotation count without retroactive evidence changes", async () => {
  const { session, due } = fixture(async () => response(tokens("2")));
  const original = await session.accessGrant();
  assert.deepEqual(original, { accessToken: "access-secret-1", refreshCount: 0 });
  due(); await session.refresh();
  assert.deepEqual(original, { accessToken: "access-secret-1", refreshCount: 0 });
  assert.deepEqual(await session.accessGrant(), { accessToken: "access-secret-2", refreshCount: 1 });
});

test("refresh skew preserves a future refresh time for short TTLs and the 60-second normal skew", async () => {
  const session = new TokenSession({ now: () => initialTime });
  session.install(tokens("normal", { expires_in: 3600 }), identity);
  assert.equal(session.status().nextRefreshAt, initialTime + 3_540_000);
  session.install(tokens("short", { expires_in: 10 }), identity);
  assert.equal(session.status().nextRefreshAt, initialTime + 5_000);
  session.install(tokens("minimal", { expires_in: 0.001 }), identity);
  assert.equal(session.status().nextRefreshAt, initialTime + 1);
  assert.throws(() => session.install(tokens("unrepresentable", { expires_in: Number.MIN_VALUE }), identity), /invalid_token_response/);
});

// Rotating refresh tokens must be consumed by one shared exchange even with concurrent callers.
test("concurrent refreshes and access requests consume one rotating token and atomically install its replacement", async () => {
  const pending = deferred<Response>();
  const calls: { url: string; init: RequestInit }[] = [];
  const { session, due } = fixture(async (url, init) => { calls.push({ url: String(url), init: init! }); return pending.promise; });
  due();
  const first = session.refresh();
  const second = session.refresh();
  const access = session.accessToken();
  assert.equal(first, second);
  assert.equal(session.status().state, "refreshing");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, TOKEN);
  const body = calls[0].init.body as URLSearchParams;
  assert.deepEqual(Object.fromEntries(body), { grant_type: "refresh_token", client_id: identity.clientId, refresh_token: "refresh-secret-1", resource: RESOURCE });
  assert.equal(calls[0].init.credentials, "omit");
  assert.equal(calls[0].init.redirect, "error");
  pending.resolve(response(tokens("2", { scope: undefined })));
  assert.equal((await first).state, "ready");
  await second;
  assert.equal(await access, "access-secret-2");
  assert.equal(session.status().refreshCount, 1);
  assert.equal(session.status().state, "ready");
});

test("earliest_refresh_at overrides local refresh skew without handing out expired access", async () => {
  let calls = 0;
  const { session, setTime } = fixture(async () => { calls++; return response(tokens("2")); });
  session.install(tokens("1", { earliest_refresh_at: (initialTime + 150_000) / 1000 }), identity);
  setTime(initialTime + 119_000);
  assert.equal(await session.accessToken(), "access-secret-1");
  await rejectsCode(session.refresh(), "refresh_not_due");
  setTime(initialTime + 120_000);
  await rejectsCode(session.accessToken(), "refresh_not_due");
  assert.equal(calls, 0);
  setTime(initialTime + 150_000);
  assert.equal(await session.accessToken(), "access-secret-2");
  assert.equal(calls, 1);
  session.install(tokens("3", { earliest_refresh_at: new Date(initialTime + 300_000).toISOString() }), identity);
  assert.equal(session.status().nextRefreshAt, initialTime + 300_000);
});

test("every documented terminal refresh error clears the token set", async (t) => {
  const codes = ["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused", "invalid_client"] as const;
  for (const code of codes) await t.test(code, async () => {
    const { session, due } = fixture(async () => response({ error: code, error_description: "must not escape" }, 400));
    due();
    await rejectsCode(session.refresh(), code);
    assert.equal(session.status().state, "signed_out");
    assert.equal(session.status().lastError, code);
    await rejectsCode(session.accessToken(), "sign_in_required");
  });
});

test("network and 5xx failures preserve credentials and enforce bounded backoff without automatic retry", async () => {
  let calls = 0;
  const { session, due, time } = fixture(async () => {
    calls++;
    if (calls % 2) throw new Error("network error with a secret body");
    return response({ error: "unknown-provider-secret", detail: "private diagnostic" }, 503);
  });
  for (let attempt = 0; attempt < 9; attempt++) {
    due();
    const before = time();
    await rejectsCode(session.refresh(), attempt % 2 ? "refresh_unavailable" : "refresh_network_error");
    assert.equal(session.status().state, "cooldown");
    const delay = session.status().nextRefreshAt! - before;
    assert.equal(delay, Math.min(1000 * 2 ** attempt, 60_000));
    await rejectsCode(session.refresh(), "refresh_not_due");
    assert.equal(calls, attempt + 1);
    assert.equal(session.status().clientId, identity.clientId);
  }
});

test("429 respects Retry-After seconds/date and server earliest refresh time", async () => {
  let calls = 0;
  const { session, due, time } = fixture(async () => {
    calls++;
    return calls === 1
      ? response({ earliest_refresh_at: (time() + 30_000) / 1000 }, 429, { "Retry-After": "20" })
      : response({}, 429, { "Retry-After": new Date(time() + 90_000).toUTCString() });
  });
  due();
  let before = time();
  await rejectsCode(session.refresh(), "refresh_rate_limited");
  assert.equal(session.status().nextRefreshAt, before + 30_000);
  await rejectsCode(session.refresh(), "refresh_not_due");
  assert.equal(await session.accessToken(), "access-secret-1");
  due(); before = time();
  await rejectsCode(session.refresh(), "refresh_rate_limited");
  assert.equal(session.status().nextRefreshAt, before + 90_000);
  assert.equal(calls, 2);
});

test("unknown error bodies are redacted and rejected without a blind refresh loop", async () => {
  let calls = 0;
  const { session, due } = fixture(async () => { calls++; return response({ error: { code: "attacker-controlled-secret", message: "raw token" } }, 401); });
  due();
  await rejectsCode(session.refresh(), "refresh_rejected");
  assert.equal(session.status().state, "blocked");
  await rejectsCode(session.refresh(), "refresh_rejected");
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(session.status()).includes("attacker"));
});

// HTTP success can consume the old rotating token before the replacement fails local validation.
test("successful but malformed or downgraded rotation cannot leave an old refresh token usable", async (t) => {
  const fixtures: [unknown, TokenErrorCode][] = [
    [null, "invalid_token_response"],
    [tokens("2", { refresh_token: undefined }), "invalid_token_response"],
    [tokens("2", { token_type: "unknown" }), "invalid_token_response"],
    [tokens("2", { expires_in: 0 }), "invalid_token_response"],
    [tokens("2", { earliest_refresh_at: "tomorrow" }), "invalid_token_response"],
    [tokens("2", { scope: "openid resource.invoke" }), "subscription_scope_missing"],
    [tokens("2", { scope: "" }), "subscription_scope_missing"],
  ];
  for (const [body, code] of fixtures) await t.test(code, async () => {
    const { session, due } = fixture(async () => response(body)); due();
    await rejectsCode(session.refresh(), code);
    assert.equal(session.status().state, "signed_out");
  });
  const { session, due } = fixture(async () => new Response("not JSON", { status: 200 })); due();
  await rejectsCode(session.refresh(), "invalid_token_response");
  assert.equal(session.status().state, "signed_out");
});

test("refreshed ID tokens need a verifier bound to the original identity and nonce", async () => {
  let verified = false;
  const first = fixture(async () => response(tokens("2", { id_token: "new-id-token" })), {
    verifyRefreshedIdToken: async (jwt, expected) => {
      assert.equal(jwt, "new-id-token");
      assert.deepEqual(expected, identity);
      verified = true;
    },
  });
  first.due(); await first.session.refresh(); assert.ok(verified);
  const second = fixture(async () => response(tokens("2", { id_token: "untrusted-token" })));
  second.due(); await rejectsCode(second.session.refresh(), "id_token_verifier_missing");
  const third = fixture(async () => response(tokens("2", { id_token: "wrong-subject" })), {
    verifyRefreshedIdToken: async () => { throw new Error("private claims must not escape"); },
  });
  third.due(); await rejectsCode(third.session.refresh(), "id_token_invalid");
  assert.equal(third.session.status().state, "signed_out");
});

// Each race below crosses a session generation boundary while earlier async work is unresolved.
test("clear aborts pending refresh and late success cannot resurrect credentials", async () => {
  const pending = deferred<Response>();
  let signal: AbortSignal | undefined;
  const { session, due } = fixture(async (_url, init) => { signal = init?.signal as AbortSignal; return pending.promise; });
  due(); const refresh = session.refresh();
  session.clear();
  assert.ok(signal?.aborted);
  pending.resolve(response(tokens("late")));
  await rejectsCode(refresh, "session_changed");
  assert.equal(session.status().state, "signed_out");
});

test("a failed stale refresh cannot erase a newly installed account", async () => {
  const pending = deferred<Response>();
  const { session, due } = fixture(async () => pending.promise);
  due(); const refresh = session.refresh();
  session.clear();
  session.install(tokens("new-account"), { ...identity, clientId: "second-client", subject: "second-account" });
  pending.resolve(response({ error: "invalid_grant" }, 400));
  await rejectsCode(refresh, "session_changed");
  assert.equal(await session.accessToken(), "access-secret-new-account");
  assert.equal(session.status().clientId, "second-client");
});

test("an access request waiting on refresh cannot receive a newly selected account token", async () => {
  const pending = deferred<Response>();
  const { session, due } = fixture(async () => pending.promise);
  due(); const access = session.accessToken();
  session.clear();
  session.install(tokens("other"), { ...identity, clientId: "other-client", subject: "other-account" });
  pending.resolve(response(tokens("old-rotation")));
  await rejectsCode(access, "session_changed");
  assert.equal(await session.accessToken(), "access-secret-other");
});

test("clear during asynchronous ID verification prevents a late verified replacement", async () => {
  const verification = deferred<void>();
  const started = deferred<void>();
  const { session, due } = fixture(async () => response(tokens("2", { id_token: "id-2" })), {
    verifyRefreshedIdToken: async () => { started.resolve(); await verification.promise; },
  });
  due(); const refresh = session.refresh();
  await started.promise;
  session.clear();
  verification.resolve();
  await rejectsCode(refresh, "session_changed");
  assert.equal(session.status().state, "signed_out");
});

test("a replacement that expires during ID verification is discarded without reusing the consumed token", async () => {
  const verification = deferred<void>();
  const started = deferred<void>();
  let calls = 0;
  const f = fixture(async () => { calls++; return response(tokens("short", { expires_in: 10, id_token: "short-id" })); }, {
    verifyRefreshedIdToken: async () => { started.resolve(); await verification.promise; },
  });
  f.due();
  const receivedAt = f.time();
  const refresh = f.session.refresh();
  await started.promise;
  f.setTime(receivedAt + 10_000); // Exact expiry is already unusable.
  verification.resolve();
  await rejectsCode(refresh, "refresh_timing_invalid");
  assert.equal(f.session.status().state, "signed_out");
  assert.equal(f.session.status().lastError, "refresh_timing_invalid");
  assert.equal(f.session.status().refreshCount, 0);
  await rejectsCode(f.session.accessToken(), "sign_in_required");
  await rejectsCode(f.session.refresh(), "sign_in_required");
  assert.equal(calls, 1);
});

// Logout waits for rotation so revocation targets the latest token issued by the server.
test("revoke waits for an in-flight rotation, blocks use, and revokes exactly the replacement token", async () => {
  const pending = deferred<Response>();
  const calls: { url: string; body: URLSearchParams }[] = [];
  const { session, due } = fixture(async (url, init) => {
    calls.push({ url: String(url), body: init?.body as URLSearchParams });
    return calls.length === 1 ? pending.promise : new Response(null, { status: 200 });
  });
  due(); const refresh = session.refresh();
  const revoke = session.revoke(revokeEndpoint);
  assert.equal(session.revoke(revokeEndpoint), revoke);
  assert.equal(session.status().state, "revoking");
  await rejectsCode(session.accessToken(), "session_busy");
  await rejectsCode(session.refresh(), "session_busy");
  pending.resolve(response(tokens("2")));
  await refresh;
  assert.deepEqual(await revoke, { remoteRevoked: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, revokeEndpoint);
  assert.deepEqual(Object.fromEntries(calls[1].body), { token: "refresh-secret-2", token_type_hint: "refresh_token", client_id: identity.clientId });
  assert.equal(session.status().state, "signed_out");
});

test("revocation failures clear locally but never report a confirmed remote logout", async () => {
  const { session } = fixture(async () => { throw new Error("raw network diagnostic"); });
  assert.deepEqual(await session.revoke(revokeEndpoint), { remoteRevoked: false, error: "revocation_unconfirmed" });
  assert.equal(session.status().state, "signed_out");
  const invalid = fixture(async () => { throw new Error("must not fetch"); });
  for (const endpoint of ["https://evil.invalid/revoke", `${AUTH_ORIGIN}@evil.invalid/revoke`, `${revokeEndpoint}?token=secret`, `${revokeEndpoint}#fragment`]) {
    await rejectsCode(invalid.session.revoke(endpoint), "invalid_revocation_endpoint");
  }
  assert.equal(invalid.session.status().state, "ready");
});

test("clear and install while revoke is pending cannot clear the new session", async () => {
  const pending = deferred<Response>();
  const { session } = fixture(async () => pending.promise);
  const revoke = session.revoke(revokeEndpoint);
  // Allow the revocation request to start after its refresh-settlement microtask.
  await Promise.resolve();
  session.clear(); session.install(tokens("new"), identity);
  pending.resolve(new Response(null, { status: 200 }));
  assert.deepEqual(await revoke, { remoteRevoked: false, error: "session_changed" });
  assert.equal(await session.accessToken(), "access-secret-new");
});
