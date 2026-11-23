import test from "node:test";
import assert from "node:assert/strict";
import { CredentialVault, CREDENTIAL_STORAGE_KEY } from "../src/auth/credential-vault";
import { ExtensionCredentialStore } from "../src/providers/connections";
import { TokenSession, type SavedTokenSession } from "../src/auth/token-session";
import { AUTH_ORIGIN, type OAuthTokenResponse } from "../src/auth/protocol";
import { IDBFactory } from "fake-indexeddb";
import { deviceKey } from "../src/storage/device-key";
import { MemoryCredentialStorage } from "./fixtures/credential-storage";

const identity = { clientId: "issued-synthetic-client", subject: "synthetic-account", nonce: "synthetic-nonce" };
const initialTime = 1_790_000_000_000;
const tokens = (suffix = "1", patch: Partial<OAuthTokenResponse> = {}): OAuthTokenResponse => ({
  access_token: `synthetic-access-${suffix}`, refresh_token: `synthetic-refresh-${suffix}`,
  token_type: "Bearer", expires_in: 120, scope: "resource.invoke chatgpt.tokens.use.direct", ...patch,
});
const revokeEndpoint = `${AUTH_ORIGIN}/api/accounts/oauth/revoke`;

async function setup() {
  const local = new MemoryCredentialStorage(), session = new MemoryCredentialStorage();
  const factory = new IDBFactory();
  let now = initialTime;
  const create = async (sessionOnly = false) => {
    const vault = new CredentialVault(() => ({ local, session }), () => deviceKey(factory), sessionOnly); await vault.open();
    const keys = new ExtensionCredentialStore(vault); keys.restore();
    const login = (fetcher: typeof fetch = async () => { throw new Error("unexpected request"); }) => new TokenSession({
      now: () => now, fetch: fetcher, storage: {
        load: async () => vault.get("subscription"), save: value => vault.set("subscription", value), clear: () => vault.remove("subscription"),
      },
    });
    return { vault, keys, login };
  };
  return { local, session, create, setTime: (value: number) => { now = value; }, ...(await create()) };
}

test("default storage restores keys and login after closing a page, without writing secrets to disk", async () => {
  const f = await setup();
  await f.keys.save("model-1", "synthetic-api-key");
  const login = f.login(); login.install(tokens(), identity); await login.save();
  const expiry = login.status().expiresAt;
  f.setTime(initialTime + 30_000);
  login.clear(); f.keys.clear(); f.vault.dispose();
  const reopened = await f.create(), restored = reopened.login();
  assert.equal(await restored.restore(), true);
  assert.equal(restored.status().expiresAt, expiry);
  assert.equal(reopened.keys.get("model-1"), "synthetic-api-key");
  assert.equal(await restored.accessToken(), "synthetic-access-1");
  assert.ok(!JSON.stringify(f.local.values).includes("synthetic"));
  assert.ok(f.local.trusted && f.session.trusted);
  assert.ok(!JSON.stringify(restored.status()).includes("synthetic-access"));
  assert.equal(JSON.stringify(restored), "{}");
});

test("browser restart clears default credentials; opting in retains keys and login until logout", async () => {
  const f = await setup();
  await f.keys.save("model", "synthetic-key");
  f.session.values = {};
  assert.equal((await f.create()).keys.has("model"), false);
  const active = await f.create();
  await active.keys.save("model", "synthetic-key");
  const login = active.login(); login.install(tokens(), identity); await login.save();
  await active.vault.setRememberDevice(true);
  assert.ok(!JSON.stringify(f.local.values).includes("synthetic"));
  f.session.values = {};
  const restarted = await f.create();
  assert.equal(restarted.vault.rememberDevice, true);
  assert.equal(restarted.keys.get("model"), "synthetic-key");
  let revoked = "";
  const restored = restarted.login(async (_url, init) => { revoked = new URLSearchParams(String(init?.body)).get("token")!; return new Response(null, { status: 200 }); });
  assert.equal(await restored.restore(), true);
  assert.equal((await restored.revoke(revokeEndpoint)).remoteRevoked, true);
  assert.equal(revoked, "synthetic-refresh-1");
  assert.equal(await (await f.create()).login().restore(), false);
  assert.ok(!JSON.stringify(f.local.values).includes("synthetic-refresh"));
  assert.equal(restarted.keys.has("model"), true, "subscription logout does not disconnect unrelated API connections");
});

test("turning off device retention removes disk secrets while preserving current-session credentials", async () => {
  const f = await setup();
  await f.keys.save("model", "synthetic-key");
  await f.vault.setRememberDevice(true);
  await f.vault.setRememberDevice(false);
  assert.ok(!JSON.stringify(f.local.values).includes("synthetic-key"));
  const reopened = await f.create();
  assert.equal(reopened.keys.get("model"), "synthetic-key");
  await reopened.keys.remove("model");
  assert.equal((await f.create()).keys.has("model"), false);
  f.session.values = {};
  assert.equal((await f.create()).keys.has("model"), false);
});

test("write failures do not publish a new key or silently change the retention choice", async () => {
  const f = await setup();
  await f.keys.save("model", "synthetic-original");
  f.session.failWrites = true;
  await assert.rejects(f.keys.save("model", "synthetic-replacement"), { code: "credential_storage_failed" });
  assert.equal(f.keys.get("model"), "synthetic-original");
  f.session.failWrites = false; f.local.failWrites = true;
  await assert.rejects(f.vault.setRememberDevice(true), { code: "credential_storage_failed" });
  assert.equal(f.vault.rememberDevice, false);
  f.local.failWrites = false;
  assert.equal((await f.create()).keys.get("model"), "synthetic-original");
  await f.vault.setRememberDevice(true);
  f.local.failWrites = true;
  await assert.rejects(f.vault.setRememberDevice(false), { code: "credential_storage_failed" });
  f.local.failWrites = false;
  assert.equal((await f.create()).vault.rememberDevice, true);
  assert.equal((await f.create()).keys.get("model"), "synthetic-original");
});

test("serialized concurrent saves retain all keys and switching modes carries the latest values", async () => {
  const f = await setup();
  await Promise.all([f.keys.save("a", "synthetic-a"), f.vault.setRememberDevice(true), f.keys.save("b", "synthetic-b")]);
  f.session.values = {};
  const reopened = await f.create();
  assert.equal(reopened.keys.get("a"), "synthetic-a"); assert.equal(reopened.keys.get("b"), "synthetic-b");
});

test("refresh records its in-flight state before network and restores only the latest rotated token", async () => {
  const f = await setup(); await f.vault.setRememberDevice(true);
  let calls = 0;
  const login = f.login(async (_url, init) => {
    calls++;
    assert.equal(f.vault.get<SavedTokenSession>("subscription")!.phase, "refreshing");
    assert.equal(new URLSearchParams(String(init?.body)).get("refresh_token"), "synthetic-refresh-1");
    return Response.json(tokens("2"));
  });
  login.install(tokens(), identity); await login.save();
  f.setTime(login.status().nextRefreshAt!);
  await Promise.all([login.refresh(), login.refresh(), login.accessToken()]);
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(f.local.values).includes("synthetic-refresh-1"));
  f.session.values = {};
  const next = await f.create(); let revoked = "";
  const restored = next.login(async (_url, init) => { revoked = new URLSearchParams(String(init?.body)).get("token")!; return new Response(null, { status: 200 }); });
  await restored.restore();
  assert.equal(await restored.accessToken(), "synthetic-access-2");
  await restored.revoke(revokeEndpoint);
  assert.equal(revoked, "synthetic-refresh-2");
});

test("expired restored access tokens respect earliest_refresh_at instead of getting a new lifetime", async () => {
  const f = await setup();
  const login = f.login(); login.install(tokens("1", { earliest_refresh_at: (initialTime + 300_000) / 1000 }), identity); await login.save();
  f.setTime(initialTime + 150_000);
  const restored = (await f.create()).login(); await restored.restore();
  assert.equal(restored.status().state, "expired");
  assert.equal(restored.status().expiresAt, initialTime + 120_000);
  await assert.rejects(restored.accessToken(), { code: "refresh_not_due", retryAt: initialTime + 300_000 });
});

test("restore after an expired access token refreshes and persists a replacement before use", async () => {
  const f = await setup(); const login = f.login(); login.install(tokens(), identity); await login.save();
  f.setTime(initialTime + 150_000);
  const restored = (await f.create()).login(async () => Response.json(tokens("2"))); await restored.restore();
  assert.equal(await restored.accessToken(), "synthetic-access-2");
  assert.equal(f.session.values[CREDENTIAL_STORAGE_KEY] !== undefined, true);
});

test("HTTP cooldown survives reload, while interrupted rotation never replays its old token", async () => {
  const f = await setup();
  const login = f.login(async () => Response.json({ error: "slow_down" }, { status: 429, headers: { "Retry-After": "120" } }));
  login.install(tokens(), identity); await login.save(); f.setTime(login.status().nextRefreshAt!);
  await assert.rejects(login.refresh(), { code: "refresh_rate_limited" });
  const restored = (await f.create()).login(); await restored.restore();
  assert.equal(restored.status().nextRefreshAt, login.status().nextRefreshAt);
  await assert.rejects(restored.refresh(), { code: "refresh_not_due" });
  const next = await f.create();
  const saved = next.vault.get<SavedTokenSession>("subscription")!;
  await next.vault.set("subscription", { ...saved, phase: "refreshing" });
  await assert.rejects((await f.create()).login().restore(), { code: "credential_rotation_interrupted" });
  assert.equal(await (await f.create()).login().restore(), false);
});

test("invalid or rejected replacement tokens and remote logout failures cannot resurrect a saved login", async () => {
  for (const mode of ["invalid", "revoked", "logout"] as const) {
    const f = await setup(); await f.vault.setRememberDevice(true);
    const login = f.login(async () => mode === "invalid" ? Response.json({ access_token: "bad" }) :
      mode === "revoked" ? Response.json({ error: "invalid_grant" }, { status: 400 }) : new Response(null, { status: 503 }));
    login.install(tokens(), identity); await login.save(); f.setTime(login.status().nextRefreshAt!);
    if (mode === "logout") assert.equal((await login.revoke(revokeEndpoint)).remoteRevoked, false);
    else await assert.rejects(login.refresh());
    assert.equal(await (await f.create()).login().restore(), false);
  }
});

test("persistence failure prevents refresh I/O and malformed records are discarded", async () => {
  const f = await setup(); let calls = 0;
  const login = f.login(async () => { calls++; return Response.json(tokens("2")); });
  login.install(tokens(), identity); await login.save(); f.setTime(login.status().nextRefreshAt!);
  f.session.failWrites = true;
  await assert.rejects(login.refresh(), { code: "credential_storage_failed" }); assert.equal(calls, 0);
  f.session.failWrites = false;
  await f.vault.set("subscription", { version: 1, phase: "ready", credentials: { expiresAt: "tomorrow" } });
  await assert.rejects((await f.create()).login().restore(), { code: "credential_restore_invalid" });
  assert.equal(await (await f.create()).login().restore(), false);
});

test("logout during rotation waits for and revokes the newly saved token without leaving either copy", async () => {
  const f = await setup(); await f.vault.setRememberDevice(true);
  let finish!: (value: Response) => void, began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  let revoked = "";
  const login = f.login(async (url, init) => {
    if (String(url) === revokeEndpoint) {
      assert.equal(f.vault.get("subscription"), undefined);
      revoked = new URLSearchParams(String(init?.body)).get("token")!;
      return new Response(null, { status: 200 });
    }
    began(); return pending;
  });
  login.install(tokens(), identity); await login.save(); f.setTime(login.status().nextRefreshAt!);
  const refreshing = login.refresh(); await started;
  const logout = login.revoke(revokeEndpoint);
  finish(Response.json(tokens("2"))); await refreshing; await logout;
  assert.equal(revoked, "synthetic-refresh-2");
  assert.equal(await (await f.create()).login().restore(), false);
  assert.ok(!JSON.stringify([f.local.values, f.session.values]).includes("synthetic-refresh"));
});

test("a lost page during rotation leaves an explicit interrupted state and does not replay an old token", async () => {
  const f = await setup(); let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  const login = f.login(async (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("synthetic abort")), { once: true }); started();
  }));
  login.install(tokens(), identity); await login.save(); f.setTime(login.status().nextRefreshAt!);
  const refreshing = login.refresh(); await began; login.clear();
  await assert.rejects(refreshing, { code: "session_changed" });
  await assert.rejects((await f.create()).login().restore(), { code: "credential_rotation_interrupted" });
});

test("a failed replacement write blocks inference and does not restore the consumed original token", async () => {
  const f = await setup();
  const login = f.login(async () => { f.session.failWrites = true; return Response.json(tokens("2")); });
  login.install(tokens(), identity); await login.save(); f.setTime(login.status().nextRefreshAt!);
  await assert.rejects(login.refresh(), { code: "credential_storage_failed" });
  await assert.rejects(login.accessToken(), { code: "credential_storage_failed" });
  f.session.failWrites = false;
  await assert.rejects((await f.create()).login().restore(), { code: "credential_rotation_interrupted" });
});

test("logout still attempts remote revocation when local deletion fails and reports the storage failure", async () => {
  const f = await setup(); let attempted = false;
  const login = f.login(async () => { attempted = true; return new Response(null, { status: 200 }); });
  login.install(tokens(), identity); await login.save(); f.session.failWrites = true;
  await assert.rejects(login.revoke(revokeEndpoint), { code: "credential_storage_failed" });
  assert.equal(attempted, true);
  assert.equal(login.status().state, "signed_out");
});

test("logout scrubs a stale session copy left by interrupted device migration", async () => {
  const f = await setup();
  const login = f.login(async () => new Response(null, { status: 200 }));
  login.install(tokens(), identity); await login.save();
  f.session.failWrites = true;
  await f.vault.setRememberDevice(true);
  assert.ok(JSON.stringify(f.session.values).includes("synthetic-refresh-1"));
  f.session.failWrites = false;
  await login.revoke(revokeEndpoint);
  assert.ok(!JSON.stringify([f.local.values, f.session.values]).includes("synthetic-refresh"));
});

test("upgrading old disk records encrypts the development vault and removes the old search key", async () => {
  const f = await setup();
  f.local.values[CREDENTIAL_STORAGE_KEY] = {
    version: 1, epoch: "old", rememberDevice: true,
    values: { "api:example": "keep-model-key", "api:brave-search": "discard-search-key", subscription: "keep-login" },
  };
  const { keys, vault } = await f.create();
  assert.equal(keys.get("example"), "keep-model-key");
  assert.equal(keys.has("brave-search"), false);
  assert.equal(vault.get("subscription"), "keep-login");
  assert.equal(JSON.stringify(f.local.values).includes("keep-"), false);
  assert.equal(JSON.stringify(f.local.values).includes("discard-search-key"), false);
  assert.equal((await f.create()).keys.get("example"), "keep-model-key");
});

test("store upgrades move only supported keys into the browser session and keep disk retention unavailable", async () => {
  const f = await setup();
  f.local.values[CREDENTIAL_STORAGE_KEY] = {
    version: 1, epoch: "old", rememberDevice: true,
    values: { "api:example": "user-key", "api:brave-search": "old-search-key", subscription: "old-token" },
  };
  const { keys, vault } = await f.create(true);
  assert.equal(keys.get("example"), "user-key");
  assert.equal(vault.rememberDevice, false);
  assert.deepEqual(vault.entries(), [["api:example", "user-key"]]);
  assert.equal(JSON.stringify(f.local.values).includes("user-key"), false);
  assert.ok(!JSON.stringify(f.session.values).includes("old-"));
  await assert.rejects(vault.setRememberDevice(true), { code: "credential_storage_failed" });
  f.session.values = {};
  assert.deepEqual((await f.create(true)).vault.entries(), []);
});
