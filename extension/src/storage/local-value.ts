import { deviceKey, seal, unseal } from "./device-key";

export interface EncryptedValue { iv: string; ciphertext: string }
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
const bytes = (encoded: string) => Uint8Array.from(atob(encoded), value => value.charCodeAt(0));

/** Chrome storage accepts JSON rather than the binary types IndexedDB can store directly. */
export async function encryptLocal(key: CryptoKey, context: string, value: unknown): Promise<EncryptedValue> {
  const encrypted = await seal(key, context, value);
  return { iv: base64(encrypted.iv), ciphertext: base64(new Uint8Array(encrypted.ciphertext)) };
}
export function decryptLocal<T>(key: CryptoKey, context: string, value: EncryptedValue): Promise<T> {
  return unseal<T>(key, context, { iv: bytes(value.iv), ciphertext: bytes(value.ciphertext).buffer });
}

const writes = new Map<string, Promise<void>>();
export function writeOrigins(field: string, origins: string[], area: chrome.storage.StorageArea): Promise<void> {
  const snapshot = [...origins];
  // Serialize encryption and publication so a revoke always wins over an older queued grant.
  const pending = (writes.get(field) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const value = snapshot.length ? await encryptLocal(await deviceKey(), field, snapshot) : [];
    await area.set({ [field]: value });
  });
  writes.set(field, pending);
  return pending;
}

export async function readOrigins(field: string, area: chrome.storage.StorageArea): Promise<string[]> {
  const value = (await area.get(field))[field];
  if (value === undefined) return [];
  if (Array.isArray(value)) {
    const origins = value.filter((item): item is string => typeof item === "string");
    if (origins.length) await writeOrigins(field, origins, area);
    return origins;
  }
  return decryptLocal<string[]>(await deviceKey(), field, value as EncryptedValue);
}

export const providerSettingFields = ["page2models.connectionRevisions", "hostId", "registration", "defaultSubscriptionModel"];
interface SettingsArea {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
}

function withSettingsLock<T>(work: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request("page2models-provider-settings", { mode: "exclusive" }, work) : work();
}

/** Opening an older plaintext setting replaces that record under the same lock used by writers. */
export function readSettings(area: SettingsArea, fields: string[]): Promise<Record<string, unknown>> {
  return withSettingsLock(async () => {
    const saved = await area.get(fields);
    const result: Record<string, unknown> = {}, migrated: Record<string, unknown> = {};
    for (const field of fields) {
      const value = saved[field];
      if (value === undefined || !providerSettingFields.includes(field)) { result[field] = value; continue; }
      if (value && typeof value === "object" && "encrypted" in value) {
        result[field] = await decryptLocal(await deviceKey(), field, value.encrypted as EncryptedValue);
      } else {
        result[field] = value;
        migrated[field] = { encrypted: await encryptLocal(await deviceKey(), field, value) };
      }
    }
    if (Object.keys(migrated).length) await area.set(migrated);
    return result;
  });
}

export function writeSettings(area: SettingsArea, values: Record<string, unknown>): Promise<void> {
  return withSettingsLock(async () => {
    const protectedValues: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(values)) {
      protectedValues[field] = providerSettingFields.includes(field)
        ? { encrypted: await encryptLocal(await deviceKey(), field, value) } : value;
    }
    await area.set(protectedValues);
  });
}
