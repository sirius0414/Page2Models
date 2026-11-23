/** Private credential storage, separate from conversation records and diagnostics. */
import { ProtocolError } from "./protocol";
import { storeEdition } from "../edition";
import { deviceKey } from "../storage/device-key";
import { encryptLocal, decryptLocal, type EncryptedValue } from "../storage/local-value";

export const CREDENTIAL_STORAGE_KEY = "page2models.credentials.v1";
export interface CredentialStorageArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
  setAccessLevel(options: { accessLevel: "TRUSTED_CONTEXTS" }): Promise<void>;
}
type Values = Record<string, unknown>;
const deviceContext = (epoch: string) => `page2models/credentials/v1/${epoch}`;
interface Header { version: 2; epoch: string; rememberDevice: boolean; values?: Values; sealed?: EncryptedValue }
const object = (value: unknown): value is Values => !!value && typeof value === "object" && !Array.isArray(value);

/** Only the execution owner opens/writes this vault. A local header selects one authoritative store. */
export class CredentialVault {
  #header?: Header;
  #values: Values = {};
  #writes: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly areas: () => { local: CredentialStorageArea; session: CredentialStorageArea },
    private readonly key: () => Promise<CryptoKey> = deviceKey,
    private readonly sessionOnly = storeEdition,
  ) {}

  get rememberDevice(): boolean { return this.#header?.rememberDevice ?? false; }
  get ready(): boolean { return !!this.#header; }
  get<T = unknown>(id: string): T | undefined { return structuredClone(this.#values[id]) as T | undefined; }
  entries(): [string, unknown][] { return Object.entries(structuredClone(this.#values)); }
  flush(): Promise<unknown> { return this.#writes; }
  /** Drop document-local copies without changing browser-session or device storage. */
  dispose(): void { this.#header = undefined; this.#values = {}; }

  async open(upgradeOnly = false): Promise<void> {
    // Install-time migration and the first sidebar must select the same authoritative record.
    const locks = globalThis.navigator?.locks;
    if (locks) await locks.request("page2models-credential-upgrade", () => this.#open(upgradeOnly));
    else await this.#open(upgradeOnly);
  }

  async #open(upgradeOnly: boolean): Promise<void> {
    await this.#writes;
    try {
      const { local, session } = this.areas();
      await Promise.all([local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }), session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })]);
      const raw = (await local.get(CREDENTIAL_STORAGE_KEY))[CREDENTIAL_STORAGE_KEY];
      if (upgradeOnly && (raw === undefined || object(raw) && raw.version === 2 && !(this.sessionOnly && raw.rememberDevice))) return;
      if (raw === undefined) {
        const header: Header = { version: 2, epoch: crypto.randomUUID(), rememberDevice: false };
        await session.remove(CREDENTIAL_STORAGE_KEY);
        await local.set({ [CREDENTIAL_STORAGE_KEY]: header });
        this.#header = header; this.#values = {}; return;
      }
      if (!object(raw) || (raw.version !== 1 && raw.version !== 2) || typeof raw.epoch !== "string" || typeof raw.rememberDevice !== "boolean") throw new Error();
      const header: Header = { version: 2, epoch: raw.epoch, rememberDevice: raw.rememberDevice };
      const data = header.rememberDevice ? raw : (await session.get(CREDENTIAL_STORAGE_KEY))[CREDENTIAL_STORAGE_KEY];
      let values: Values = {};
      if (data !== undefined && (!object(data) || (data.version !== 1 && data.version !== 2))) throw new Error();
      if (object(data) && data.epoch === header.epoch) {
        if (header.rememberDevice && object(data.sealed)) {
          const encrypted = data.sealed;
          if (typeof encrypted.iv !== "string" || typeof encrypted.ciphertext !== "string") throw new Error();
          values = await decryptLocal(await this.key(), deviceContext(header.epoch), { iv: encrypted.iv, ciphertext: encrypted.ciphertext });
        } else {
          if (!object(data.values)) throw new Error();
          values = structuredClone(data.values);
        }
        if (!object(values)) throw new Error();
      }
      // Delete the precise credential ID written by earlier search settings.
      const obsolete = Object.hasOwn(values, "api:brave-search") || (this.sessionOnly && Object.hasOwn(values, "subscription"));
      delete values["api:brave-search"];
      if (this.sessionOnly) delete values.subscription;
      if (header.rememberDevice && this.sessionOnly) {
        const next: Header = { ...header, rememberDevice: false, epoch: crypto.randomUUID() };
        await session.set({ [CREDENTIAL_STORAGE_KEY]: { ...next, values } });
        await local.set({ [CREDENTIAL_STORAGE_KEY]: next });
        this.#header = next;
      } else {
        if (header.rememberDevice) {
          if (raw.version === 1 || !object(raw.sealed) || obsolete) await local.set({ [CREDENTIAL_STORAGE_KEY]: await this.#diskRecord(header, values) });
          await session.remove(CREDENTIAL_STORAGE_KEY);
        } else if (data !== undefined && (!object(data) || data.epoch !== header.epoch)) {
          await session.remove(CREDENTIAL_STORAGE_KEY);
        } else if (data !== undefined && (raw.version === 1 || obsolete)) {
          await session.set({ [CREDENTIAL_STORAGE_KEY]: { ...header, values } });
        }
        if (!header.rememberDevice && raw.version === 1) await local.set({ [CREDENTIAL_STORAGE_KEY]: header });
        this.#header = header;
      }
      this.#values = values;
    } catch { this.dispose(); throw new ProtocolError("credential_storage_failed"); }
  }

  async #diskRecord(header: Header, values: Values): Promise<Header> {
    return { ...header, sealed: await encryptLocal(await this.key(), deviceContext(header.epoch), values) };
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
      if (header.rememberDevice) await this.areas().local.set({ [CREDENTIAL_STORAGE_KEY]: await this.#diskRecord(header, values) });
      else await this.areas().session.set({ [CREDENTIAL_STORAGE_KEY]: { ...header, values } });
      this.#values = values;
    });
  }

  /** Commit the destination before changing the local pointer; disabling removes all disk secrets. */
  setRememberDevice(rememberDevice: boolean): Promise<void> {
    return this.#queue(async () => {
      if (rememberDevice && this.sessionOnly) throw new ProtocolError("credential_storage_failed");
      if (rememberDevice === this.rememberDevice) return;
      const { local, session } = this.areas();
      const header: Header = { version: 2, epoch: crypto.randomUUID(), rememberDevice };
      const record = { ...header, values: structuredClone(this.#values) };
      if (rememberDevice) {
        await local.set({ [CREDENTIAL_STORAGE_KEY]: await this.#diskRecord(header, this.#values) });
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
