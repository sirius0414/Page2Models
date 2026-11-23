/** Device-local Web Crypto protection for data owned by this extension origin. */
export interface SealedValue { iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer }

export function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("storage_write_aborted"));
  });
}

const cache = new WeakMap<IDBFactory, Promise<CryptoKey>>();

/** Extension contexts share one non-exportable key. Concurrent first use selects one winner. */
export function deviceKey(factory: IDBFactory = indexedDB): Promise<CryptoKey> {
  const cached = cache.get(factory);
  if (cached) return cached;
  const pending = openKey(factory).catch(error => { cache.delete(factory); throw error; });
  cache.set(factory, pending);
  return pending;
}

async function openKey(factory: IDBFactory): Promise<CryptoKey> {
  const request = factory.open("page2models-device-keys", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("keys");
  const db = await requestValue(request);
  try {
    const existing = await requestValue(db.transaction("keys").objectStore("keys").get("aes-256-gcm-v1"));
    if (existing) return existing;
    const candidate = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const tx = db.transaction("keys", "readwrite");
    const done = committed(tx);
    void done.catch(() => {});
    const store = tx.objectStore("keys");
    try {
      const selected = await requestValue(store.get("aes-256-gcm-v1"));
      if (!selected) store.add(candidate, "aes-256-gcm-v1");
      await done;
      return selected ?? candidate;
    } catch (error) {
      try { tx.abort(); } catch { /* already finished */ }
      await done.catch(() => {});
      throw error;
    }
  } finally { db.close(); }
}

const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export async function seal(key: CryptoKey, context: string, value: unknown): Promise<SealedValue> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8.encode(context) }, key, utf8.encode(JSON.stringify(value)),
  );
  return { iv, ciphertext };
}

export async function unseal<T>(key: CryptoKey, context: string, value: SealedValue): Promise<T> {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: value.iv, additionalData: utf8.encode(context) }, key, value.ciphertext,
  );
  return JSON.parse(decoder.decode(plain)) as T;
}
