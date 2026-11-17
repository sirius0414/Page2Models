/** Private credential storage, separate from conversation records and diagnostics. */
import { ProtocolError } from "./protocol";

export const CREDENTIAL_STORAGE_KEY = "page2models.credentials.v1";
export interface CredentialStorageArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
  setAccessLevel(options: { accessLevel: "TRUSTED_CONTEXTS" }): Promise<void>;
}
type Values = Record<string, unknown>;
interface Header { version: 1; epoch: string; rememberDevice: boolean; values?: Values }
const object = (value: unknown): value is Values => !!value && typeof value === "object" && !Array.isArray(value);

/** Only the execution owner opens/writes this vault. A local header selects one authoritative store. */
export class CredentialVault {
  #header?: Header;
  #values: Values = {};
  #writes: Promise<unknown> = Promise.resolve();
  constructor(private readonly areas: () => { local: CredentialStorageArea; session: CredentialStorageArea }) {}

  get rememberDevice(): boolean { return this.#header?.rememberDevice ?? false; }
  get ready(): boolean { return !!this.#header; }
  get<T = unknown>(id: string): T | undefined { return structuredClone(this.#values[id]) as T | undefined; }
  entries(): [string, unknown][] { return Object.entries(structuredClone(this.#values)); }
  flush(): Promise<unknown> { return this.#writes; }
  /** Drop document-local copies without changing browser-session or device storage. */
  dispose(): void { this.#header = undefined; this.#values = {}; }

  async open(): Promise<void> {
    await this.#writes;
    try {
      const { local, session } = this.areas();
      await Promise.all([local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }), session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })]);
      const raw = (await local.get(CREDENTIAL_STORAGE_KEY))[CREDENTIAL_STORAGE_KEY];
      if (raw === undefined) {
        const header: Header = { version: 1, epoch: crypto.randomUUID(), rememberDevice: false };
        await session.remove(CREDENTIAL_STORAGE_KEY);
        await local.set({ [CREDENTIAL_STORAGE_KEY]: header });
        this.#header = header; this.#values = {}; return;
      }
      if (!object(raw) || raw.version !== 1 || typeof raw.epoch !== "string" || typeof raw.rememberDevice !== "boolean") throw new Error();
      const header: Header = { version: 1, epoch: raw.epoch, rememberDevice: raw.rememberDevice };
      const data = header.rememberDevice ? raw : (await session.get(CREDENTIAL_STORAGE_KEY))[CREDENTIAL_STORAGE_KEY];
      if (data !== undefined && (!object(data) || data.version !== 1 || !object(data.values))) throw new Error();
      // Ignore an old session copy left by a page dying during a mode migration.
      this.#values = object(data) && data.epoch === header.epoch ? structuredClone(data.values as Values) : {};
      this.#header = header;
      if (header.rememberDevice) await session.remove(CREDENTIAL_STORAGE_KEY);
    } catch { this.dispose(); throw new ProtocolError("credential_storage_failed"); }
  }

  set(id: string, value: unknown): Promise<void> {
    const copy = structuredClone(value);
    return this.#change(values => { values[id] = copy; });
  }
  remove(id: string): Promise<void> { return this.#change(values => { delete values[id]; }); }

  #queue(work: () => Promise<void>): Promise<void> {
    const write = this.#writes.catch(() => {}).then(async () => {
      if (!this.#header) throw new ProtocolError("credential_storage_failed");
      try { await work(); } catch { throw new ProtocolError("credential_storage_failed"); }
    });
    this.#writes = write;
    return write;
  }
  #change(change: (values: Values) => void): Promise<void> {
    return this.#queue(async () => {
      const values = structuredClone(this.#values); change(values);
      const header = this.#header!;
      if (header.rememberDevice) await this.areas().session.remove(CREDENTIAL_STORAGE_KEY);
      const store = header.rememberDevice ? this.areas().local : this.areas().session;
      await store.set({ [CREDENTIAL_STORAGE_KEY]: { ...header, values } });
      this.#values = values;
    });
  }

  /** Commit the destination before changing the local pointer; disabling removes all disk secrets. */
  setRememberDevice(rememberDevice: boolean): Promise<void> {
    return this.#queue(async () => {
      if (rememberDevice === this.rememberDevice) return;
      const { local, session } = this.areas();
      const header: Header = { version: 1, epoch: crypto.randomUUID(), rememberDevice };
      const record = { ...header, values: structuredClone(this.#values) };
      if (rememberDevice) {
        await local.set({ [CREDENTIAL_STORAGE_KEY]: record });
        // The new epoch makes a leftover volatile copy unreachable, even after interruption.
        await session.remove(CREDENTIAL_STORAGE_KEY).catch(() => {});
      } else {
        await session.set({ [CREDENTIAL_STORAGE_KEY]: record });
        await local.set({ [CREDENTIAL_STORAGE_KEY]: header });
      }
      this.#header = header;
    });
  }
}

export const credentialVault = new CredentialVault(() => ({ local: chrome.storage.local, session: chrome.storage.session }));
