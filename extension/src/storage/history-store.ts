import { committed, deviceKey, requestValue, seal, unseal, type SealedValue } from "./device-key";
import { ExecutionError } from "../execution/types";

// These identifiers are the existing primary keys and indexes. All user-facing data is sealed.
const identityFields = {
  sessions: ["id"], turns: ["id", "requestId", "sessionId"], events: ["turnId", "eventSeq"],
  drafts: ["sessionId"], materials: ["sessionId", "id"], attachments: ["sessionId", "id"], sources: ["sessionId", "id"],
  citations: ["id", "turnId", "sessionId"], agentStates: ["turnId", "sessionId"],
} as const;
type Store = keyof typeof identityFields;
export const HISTORY_META = "protection";
const historyName = "page2models-history";

/** Share the same schema setup and resumable migration between the worker and side panel. */
export async function openHistory(factory: IDBFactory, name = historyName, existingOnly = false) {
  const request = factory.open(name, 5);
  request.onupgradeneeded = event => {
    // The user might delete the database after the worker enumerates existing databases.
    if (existingOnly && event.oldVersion === 0) { request.transaction!.abort(); return; }
    const db = request.result;
    if (!db.objectStoreNames.contains(HISTORY_META)) db.createObjectStore(HISTORY_META);
    if (!db.objectStoreNames.contains("sessions")) {
      db.createObjectStore("sessions", { keyPath: "id" });
      const turns = db.createObjectStore("turns", { keyPath: "id" });
      turns.createIndex("requestId", "requestId", { unique: true });
      turns.createIndex("sessionId", "sessionId");
      db.createObjectStore("events", { keyPath: ["turnId", "eventSeq"] }).createIndex("turnId", "turnId");
      db.createObjectStore("drafts", { keyPath: "sessionId" });
    }
    for (const name of ["materials", "sources", "attachments"]) {
      if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: ["sessionId", "id"] }).createIndex("sessionId", "sessionId");
    }
    if (!db.objectStoreNames.contains("citations")) {
      const citations = db.createObjectStore("citations", { keyPath: "id" });
      citations.createIndex("turnId", "turnId");
      citations.createIndex("sessionId", "sessionId");
    }
    if (!db.objectStoreNames.contains("agentStates")) db.createObjectStore("agentStates", { keyPath: "turnId" }).createIndex("sessionId", "sessionId");
  };
  const db = await requestValue(request);
  db.onversionchange = () => db.close();
  try {
    const key = await deviceKey(factory);
    await migrateHistory(db, key, factory);
    return { db, key };
  } catch (error) { db.close(); throw error; }
}

export async function upgradeExistingHistory(factory = globalThis.indexedDB, name = historyName): Promise<void> {
  if (!(await factory.databases()).some(info => info.name === name)) return;
  const { db } = await openHistory(factory, name, true);
  db.close();
}

interface SealedRow { sealed: SealedValue }
type Write = { store: Store; operation: "add" | "put"; value: object } | { store: Store; operation: "delete"; id: IDBValidKey };

function rowIdentity(name: Store, value: object): Record<string, IDBValidKey> {
  const row = value as Record<string, IDBValidKey>;
  return Object.fromEntries(identityFields[name].map(field => [field, row[field]]));
}

function context(db: IDBDatabase, name: Store, value: object): string {
  return JSON.stringify([db.name, name, rowIdentity(name, value)]);
}

async function encode(db: IDBDatabase, key: CryptoKey, store: Store, value: object) {
  return { ...rowIdentity(store, value), sealed: await seal(key, context(db, store, value), value) };
}

/** Read/decrypt just the requested rows; stage writes without opening a long-lived IDB transaction. */
export class HistoryChange {
  readonly writes: Write[] = [];
  constructor(private readonly db: IDBDatabase, private readonly key: CryptoKey) {}

  private reader(name: Store, index?: string): IDBObjectStore | IDBIndex {
    const store = this.db.transaction(name).objectStore(name);
    return index ? store.index(index) : store;
  }
  get<T>(name: Store, id: IDBValidKey, index?: string): Promise<T> {
    return requestValue(this.reader(name, index).get(id)).then(row =>
      row === undefined ? undefined as T : unseal<T>(this.key, context(this.db, name, row), row.sealed));
  }
  async all<T>(name: Store, id?: IDBValidKey, index?: string): Promise<T[]> {
    const rows = await requestValue(this.reader(name, index).getAll(id));
    return Promise.all(rows.map(row => unseal<T>(this.key, context(this.db, name, row), row.sealed)));
  }
  has(store: Store, key: IDBValidKey): Promise<boolean> {
    return requestValue(this.reader(store).count(key)).then(count => count > 0);
  }
  keys(store: Store, index?: string, id?: IDBValidKey): Promise<IDBValidKey[]> {
    return requestValue(this.reader(store, index).getAllKeys(id));
  }
  delete(store: Store, id: IDBValidKey) { this.writes.push({ store, operation: "delete", id }); }
  put(store: Store, value: object) { this.writes.push({ store, operation: "put", value }); }
  add(store: Store, value: object) { this.writes.push({ store, operation: "add", value }); }
}

const revisionOf = (meta: IDBObjectStore): Promise<number> => requestValue(meta.get("revision")).then(value => value ?? 0);

/** Compare the read revision in the same transaction that publishes every encrypted write. */
export async function historyTransaction<T>(db: IDBDatabase, key: CryptoKey, work: (change: HistoryChange) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const currentRevision = () => revisionOf(db.transaction(HISTORY_META).objectStore(HISTORY_META));
  for (;;) {
    if (signal?.aborted) throw new ExecutionError("history_write_cancelled");
    const revision = await currentRevision();
    const change = new HistoryChange(db, key);
    let value: T;
    try { value = await work(change); }
    catch (error) {
      if (await currentRevision() !== revision) continue;
      throw error;
    }
    if (!change.writes.length) {
      if (await currentRevision() !== revision) continue;
      if (signal?.aborted) throw new ExecutionError("history_write_cancelled");
      return value;
    }
    const writes = await Promise.all(change.writes.map(async write => write.operation === "delete" ? write : {
      store: write.store, operation: write.operation, row: await encode(db, key, write.store, write.value),
    }));
    if (signal?.aborted) throw new ExecutionError("history_write_cancelled");
    const stores = [...new Set([HISTORY_META, ...writes.map(write => write.store)])];
    const tx = db.transaction(stores, "readwrite");
    const abort = () => { try { tx.abort(); } catch { /* already completed */ } };
    signal?.addEventListener("abort", abort, { once: true });
    const done = committed(tx);
    void done.catch(() => {});
    try {
      const meta = tx.objectStore(HISTORY_META);
      if (await revisionOf(meta) !== revision) { await done; continue; }
      for (const write of writes) {
        const store = tx.objectStore(write.store);
        if (write.operation === "delete") store.delete(write.id);
        else store[write.operation](write.row);
      }
      meta.put(revision + 1, "revision");
      await done;
      return value;
    } catch (error) {
      abort();
      await done.catch(() => {});
      if (signal?.aborted) throw new ExecutionError("history_write_cancelled");
      throw error;
    } finally { signal?.removeEventListener("abort", abort); }
  }
}

interface LegacyRow { id: IDBValidKey; value: object }

/** Cursor pagination also works with injected IndexedDB factories without a global IDBKeyRange. */
function legacyBatch(db: IDBDatabase, factory: IDBFactory, store: Store, after?: IDBValidKey): Promise<{ rows: LegacyRow[]; next?: IDBValidKey }> {
  return new Promise((resolve, reject) => {
    const rows: LegacyRow[] = [];
    const request = db.transaction(store).objectStore(store).openCursor();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) { resolve({ rows }); return; }
      if (after !== undefined) {
        const order = factory.cmp(cursor.primaryKey, after);
        if (order < 0) { cursor.continue(after); return; }
        if (order === 0) { cursor.continue(); return; }
      }
      if (!cursor.value.sealed) rows.push({ id: cursor.primaryKey, value: cursor.value });
      if (rows.length === 32) { resolve({ rows, next: cursor.primaryKey }); return; }
      cursor.continue();
    };
  });
}

/** Every converted batch is durable. A crash retries remaining plaintext rows on the next open. */
export async function migrateHistory(db: IDBDatabase, key: CryptoKey, factory: IDBFactory): Promise<void> {
  if (await requestValue(db.transaction(HISTORY_META).objectStore(HISTORY_META).get("encrypted"))) return;
  for (const name of Object.keys(identityFields) as Store[]) {
    let after: IDBValidKey | undefined;
    do {
      const batch = await legacyBatch(db, factory, name, after);
      const rows = await Promise.all(batch.rows.map(async record => ({ id: record.id, row: await encode(db, key, name, record.value) })));
      if (rows.length) {
        const tx = db.transaction(name, "readwrite");
        const done = committed(tx);
        void done.catch(() => {});
        const store = tx.objectStore(name);
        try {
          for (const { id, row } of rows) {
            // Another window may already have migrated and updated this row.
            const current = await requestValue<SealedRow | undefined>(store.get(id));
            if (current && !current.sealed) store.put(row);
          }
          await done;
        } catch (error) { try { tx.abort(); } catch { /* already aborted */ } await done.catch(() => {}); throw error; }
      }
      after = batch.next;
    } while (after !== undefined);
  }
  const tx = db.transaction(HISTORY_META, "readwrite");
  const done = committed(tx);
  tx.objectStore(HISTORY_META).put(true, "encrypted");
  await done;
}
