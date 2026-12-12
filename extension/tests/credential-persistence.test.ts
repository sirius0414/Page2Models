import test from "node:test";
import assert from "node:assert/strict";
import { CredentialVault, CREDENTIAL_STORAGE_KEY } from "../src/auth/credential-vault";
import { ExtensionCredentialStore } from "../src/providers/connections";
import { IDBFactory } from "fake-indexeddb";
import { decryptLocal, type EncryptedValue } from "../src/storage/local-value";
import { deviceKey } from "../src/storage/device-key";
import { MemoryCredentialStorage } from "./fixtures/credential-storage";

async function setup() {
  const local = new MemoryCredentialStorage(), session = new MemoryCredentialStorage();
  const factory = new IDBFactory();
  const create = async (upgradeOnly = false) => {
    const vault = new CredentialVault(() => ({ local, session }), () => deviceKey(factory));
    await vault.open(upgradeOnly);
    const keys = new ExtensionCredentialStore(vault); keys.restore();
    return { vault, keys };
  };
  return { local, session, factory, create, ...(await create()) };
}

test("default storage restores keys after closing a page, without writing secrets to disk", async () => {
  const f = await setup();
  await f.keys.save("model-1", "synthetic-api-key");
  f.keys.clear(); f.vault.dispose();
  const reopened = await f.create();
  assert.equal(reopened.keys.get("model-1"), "synthetic-api-key");
  assert.ok(!JSON.stringify(f.local.values).includes("synthetic"));
  assert.ok(f.local.trusted && f.session.trusted);
});

test("browser restart clears default credentials; opting in retains encrypted API keys", async () => {
  const f = await setup();
  await f.keys.save("model", "synthetic-key");
  f.session.values = {};
  assert.equal((await f.create()).keys.has("model"), false);
  const active = await f.create();
  await active.keys.save("model", "synthetic-key");
  await active.vault.setRememberDevice(true);
  assert.ok(!JSON.stringify(f.local.values).includes("synthetic"));
  f.session.values = {};
  const restarted = await f.create();
  assert.equal(restarted.vault.rememberDevice, true);
  assert.equal(restarted.keys.get("model"), "synthetic-key");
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

test("upgrading old disk records preserves opt-in, encrypts saved keys and removes retired credentials", async () => {
  const f = await setup();
  f.local.values[CREDENTIAL_STORAGE_KEY] = {
    version: 1, epoch: "old", rememberDevice: true,
    values: { "api:example": "keep-model-key", "api:brave-search": "discard-search-key", subscription: "discard-login" },
  };
  const { keys, vault } = await f.create(true);
  assert.equal(vault.rememberDevice, true);
  assert.equal(keys.get("example"), "keep-model-key");
  assert.equal(keys.has("brave-search"), false);
  assert.equal(vault.get("subscription"), undefined);
  assert.equal(JSON.stringify(f.local.values).includes("keep-"), false);
  assert.equal(JSON.stringify(f.local.values).includes("discard-search-key"), false);
  assert.equal((await f.create()).keys.get("example"), "keep-model-key");
});

test("upgrading a legacy session vault keeps keys session-only until explicit opt-in", async () => {
  const f = await setup();
  const header = { version: 1, epoch: "old", rememberDevice: false };
  f.local.values[CREDENTIAL_STORAGE_KEY] = header;
  f.session.values[CREDENTIAL_STORAGE_KEY] = {
    ...header,
    values: { "api:example": "user-key", "api:brave-search": "old-search-key", subscription: "old-token" },
  };
  const { keys, vault } = await f.create(true);
  assert.equal(keys.get("example"), "user-key");
  assert.equal(vault.rememberDevice, false);
  assert.deepEqual(vault.entries(), [["api:example", "user-key"]]);
  assert.deepEqual(f.local.values[CREDENTIAL_STORAGE_KEY], { ...header, version: 2 });
  assert.ok(!JSON.stringify(f.session.values).includes("old-"));
  await vault.setRememberDevice(true);
  assert.ok(!JSON.stringify(f.local.values).includes("user-key"));
  f.session.values = {};
  assert.equal((await f.create()).keys.get("example"), "user-key");
});

for (const rememberDevice of [false, true]) {
  test(`updating a current vault preserves rememberDevice=${rememberDevice} and removes retired credentials`, async () => {
    const f = await setup();
    await f.vault.setRememberDevice(rememberDevice);
    await f.keys.save("model", "keep-key");
    await f.vault.set("subscription", { access_token: "retired" });
    f.vault.dispose();
    const migrated = await f.create(true);
    assert.deepEqual(migrated.vault.entries(), [["api:model", "keep-key"]]);
    assert.equal(migrated.vault.rememberDevice, rememberDevice);
    if (rememberDevice) {
      const record = f.local.values[CREDENTIAL_STORAGE_KEY] as { epoch: string; sealed: EncryptedValue };
      assert.deepEqual(await decryptLocal(await deviceKey(f.factory), `page2models/credentials/v1/${record.epoch}`, record.sealed), { "api:model": "keep-key" });
    } else {
      assert.deepEqual((f.session.values[CREDENTIAL_STORAGE_KEY] as { values: unknown }).values, { "api:model": "keep-key" });
    }
    f.session.values = {};
    assert.equal((await f.create()).keys.has("model"), rememberDevice);
  });
}

test("an update scrubs an existing session vault before the sidebar opens", async () => {
  const f = await setup();
  await f.keys.save("model", "keep-key");
  await f.vault.set("subscription", "retired");
  f.vault.dispose();
  await f.create(true);
  assert.deepEqual((f.session.values[CREDENTIAL_STORAGE_KEY] as { values: unknown }).values, { "api:model": "keep-key" });
});
