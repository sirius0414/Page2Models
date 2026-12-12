/** Stores non-secret provider revisions separately from privately retained API credentials. */

import { readSettings, writeSettings } from "../storage/local-value";
import { ProtocolError } from "../auth/protocol";
import { credentialVault, type CredentialVault } from "../auth/credential-vault";

/** On-disk protocol values. Existing Chat Completions revisions remain available for reading history. */
export type ApiProtocol = "responses" | "chat-completions";
/** Stored transcripts retain the protocol used to create them. */
export type ProviderProtocol = "siwc" | ApiProtocol;
/** Immutable connection settings captured by sessions; deletion is represented by a tombstone. */
export interface ConnectionRevision {
  id: string;
  connectionId: string;
  label: string;
  protocol: ApiProtocol;
  baseUrl: string;
  modelId: string;
  accountRegistrationId: string;
  toolsEnabled: boolean;
  createdAt: number;
  deleted?: boolean;
}

const string = (value: unknown, max = 200): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;

export function normalizeApiKey(key: string): string {
  if (!string(key, 16_384) || /[\r\n]/.test(key)) throw new ProtocolError("invalid_api_key");
  return key.trim();
}

export function isHttpIpv6Loopback(url: URL): boolean {
  return url.protocol === "http:" && url.hostname === "[::1]";
}

/** Older account-bound sessions have no corresponding API connection revision. */
export function isLegacyAccountConnection(id: string): boolean {
  return id === "siwc" || id.startsWith("siwc:");
}

export function isReadOnlyConnection(connection: ConnectionRevision): boolean {
  return connection.protocol !== "responses" || isHttpIpv6Loopback(new URL(connection.baseUrl));
}

function validatedBaseUrl(value: string, stored: boolean): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new ProtocolError("invalid_api_base_url"); }
  const loopback = ["localhost", "127.0.0.1"].includes(url.hostname);
  const allowed = url.protocol === "https:" || (url.protocol === "http:" && loopback) || (stored && isHttpIpv6Loopback(url));
  if (!allowed || url.username || url.password || url.search || url.hash) {
    throw new ProtocolError("invalid_api_base_url");
  }
  // Empty query/fragment markers survive in href and would swallow an appended API route.
  url.search = "";
  url.hash = "";
  return url.href.replace(/\/+$/, "");
}

/** New revisions and outgoing requests must use an endpoint allowed by the extension CSP. */
export function normalizeBaseUrl(value: string): string {
  return validatedBaseUrl(value, false);
}

/** Append the protocol-specific route to a validated API base URL. */
export function connectionEndpoint(connection: Pick<ConnectionRevision, "protocol" | "baseUrl">): string {
  if (connection.protocol !== "responses") throw new ProtocolError("legacy_connection_read_only");
  return `${normalizeBaseUrl(connection.baseUrl)}/responses`;
}

/** Copy only supported configuration fields so incidental data and credentials cannot persist. */
export function snapshotConnectionRevision(input: ConnectionRevision, { stored = false } = {}): ConnectionRevision {
  if (!input || !string(input.id) || !string(input.connectionId) || !string(input.label) || !string(input.modelId) ||
      !string(input.accountRegistrationId) || !["responses", "chat-completions"].includes(input.protocol) ||
      typeof input.toolsEnabled !== "boolean" || !Number.isFinite(input.createdAt) || input.createdAt < 0 ||
      input.deleted !== undefined && typeof input.deleted !== "boolean") throw new ProtocolError("invalid_connection");
  return { id: input.id, connectionId: input.connectionId, label: input.label, protocol: input.protocol,
    baseUrl: validatedBaseUrl(input.baseUrl, stored), modelId: input.modelId, accountRegistrationId: input.accountRegistrationId,
    toolsEnabled: input.toolsEnabled, createdAt: input.createdAt, ...(input.deleted ? { deleted: true } : {}) };
}

/** Assign a new revision ID while preserving a logical connection/account ID when supplied. */
export function createConnectionRevision(input: Omit<ConnectionRevision, "id" | "connectionId" | "accountRegistrationId" | "createdAt"> & {
  connectionId?: string; accountRegistrationId?: string;
}): ConnectionRevision {
  if (input.protocol !== "responses") throw new ProtocolError("legacy_connection_read_only");
  const connectionId = input.connectionId ?? crypto.randomUUID();
  return snapshotConnectionRevision({ ...input, connectionId, id: `api:${crypto.randomUUID()}`,
    accountRegistrationId: input.accountRegistrationId ?? `api:${connectionId}`, createdAt: Date.now() });
}

/** Storage abstraction used for non-secret records and injectable test fixtures. */
interface ConnectionStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(value: Record<string, unknown>): Promise<void>;
}
const STORAGE_KEY = "page2models.connectionRevisions";
/** Non-secret immutable revisions survive reload; old sessions never select a new revision implicitly. */
export class ConnectionStore {
  private readonly storage: ConnectionStorage;
  // Serialize read-modify-write operations within this store to avoid losing concurrent updates.
  private writes: Promise<void> = Promise.resolve();
  constructor(options: { storage?: ConnectionStorage } = {}) {
    this.storage = options.storage ?? {
      get: field => typeof chrome === "undefined" ? Promise.resolve({}) : readSettings(chrome.storage.local, [field]),
      set: values => writeSettings(chrome.storage.local, values),
    };
  }
  /** Include tombstones and wait for queued writes before returning validated revisions. */
  async list(): Promise<ConnectionRevision[]> {
    await this.writes;
    return this.read();
  }
  private async read(): Promise<ConnectionRevision[]> {
    const raw = (await this.storage.get(STORAGE_KEY))[STORAGE_KEY];
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.length > 100) throw new ProtocolError("invalid_connection");
    // Retain previously supported HTTP IPv6 bindings for history and copying to a new revision.
    return raw.map(input => snapshotConnectionRevision(input, { stored: true }));
  }
  /** Append a revision, accepting an exact duplicate but refusing mutation under an existing ID. */
  save(input: ConnectionRevision): Promise<void> {
    if (input.protocol !== "responses") return Promise.reject(new ProtocolError("legacy_connection_read_only"));
    const revision = snapshotConnectionRevision(input);
    const write = this.writes.catch(() => {}).then(async () => {
      const previous = await this.read();
      const same = previous.find(item => item.id === revision.id);
      if (same && JSON.stringify(same) !== JSON.stringify(revision)) throw new ProtocolError("connection_revision_conflict");
      if (!same) previous.push(revision);
      if (previous.length > 100) throw new ProtocolError("connection_budget_exceeded");
      await this.storage.set({ [STORAGE_KEY]: previous });
    });
    this.writes = write;
    return write;
  }
  /** Mark a revision deleted while retaining the historical settings referenced by old sessions. */
  remove(id: string): Promise<void> {
    const write = this.writes.catch(() => {}).then(async () => {
      const revisions = await this.read();
      await this.storage.set({ [STORAGE_KEY]: revisions.map(item => item.id === id ? { ...item, deleted: true } : item) });
    });
    this.writes = write;
    return write;
  }
}

/** Keys are deliberately absent from every serializable configuration record. */
export class ExtensionCredentialStore {
  #values = new Map<string, string>();
  constructor(private readonly vault?: CredentialVault) {}
  restore(): void {
    this.clear();
    for (const [id, value] of this.vault?.entries() ?? []) {
      if (id.startsWith("api:") && typeof value === "string") this.set(id.slice(4), value);
    }
  }
  /** Publish credentials to the UI only after the selected storage has accepted them. */
  async save(id: string, key: string): Promise<void> {
    const validation = new ExtensionCredentialStore(); validation.set(id, key);
    if (this.vault) await this.vault.set(`api:${id}`, validation.get(id));
    this.set(id, key);
  }
  async remove(id: string): Promise<void> {
    if (this.vault) await this.vault.remove(`api:${id}`);
    this.delete(id);
  }
  /** Keep keys in private memory after checking size, nonblank text, and CR/LF. */
  set(id: string, key: string): void {
    if (!string(id)) throw new ProtocolError("invalid_api_key");
    this.#values.set(id, normalizeApiKey(key));
  }
  get(id: string): string | undefined { return this.#values.get(id); }
  has(id: string): boolean { return this.#values.has(id); }
  delete(id: string): void { this.#values.delete(id); }
  clear(): void { this.#values.clear(); }
}
// The execution owner restores these local copies from the private browser credential vault.
export const credentials = new ExtensionCredentialStore(credentialVault);
