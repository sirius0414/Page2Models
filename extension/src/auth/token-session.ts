/** Owns validated credentials, recoverable rotation state, cooldowns, and remote revocation. */

import { AUTH_ORIGIN, RESOURCE, TOKEN } from "./protocol.js";
import type { OAuthIdentity, OAuthTokenResponse } from "./protocol.js";

/** Safe, fixed codes only. Provider descriptions and response bodies never escape this module. */
export type TokenErrorCode =
  | "sign_in_required" | "session_changed" | "session_busy" | "refresh_not_due"
  | "invalid_token_response" | "subscription_scope_missing" | "id_token_invalid"
  | "id_token_verifier_missing" | "refresh_network_error" | "refresh_unavailable"
  | "refresh_rate_limited" | "refresh_rejected" | "invalid_revocation_endpoint"
  | "revocation_unconfirmed" | "invalid_grant" | "invalid_refresh_token"
  | "token_expired" | "refresh_token_expired" | "refresh_token_invalidated"
  | "refresh_token_reused" | "invalid_client" | "refresh_timing_invalid"
  | "credential_storage_failed" | "credential_restore_invalid" | "credential_rotation_interrupted";

/** Safe failure code plus an optional Unix-millisecond retry deadline. */
export class TokenSessionError extends Error {
  readonly name = "TokenSessionError";
  constructor(readonly code: TokenErrorCode, readonly retryAt?: number) { super(code); }
}

/** Public lifecycle snapshot intentionally excludes access tokens, refresh tokens, and the nonce. */
export interface TokenStatus {
  state: "signed_out" | "ready" | "refreshing" | "cooldown" | "expired" | "revoking" | "blocked";
  expiresAt: number | null;
  nextRefreshAt: number | null;
  refreshCount: number;
  lastError?: TokenErrorCode;
  clientId?: string;
  subject?: string;
}

/** Runtime dependencies and timing policy; the injected vault owns credential retention. */
export interface TokenSessionOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  refreshSkewMs?: number;
  requestTimeoutMs?: number;
  /** Verify signature, issuer, audience and subject. A refresh may omit nonce;
   * if present it must equal identity.nonce (OIDC Core 12.2). */
  verifyRefreshedIdToken?: (jwt: string, identity: Readonly<OAuthIdentity>) => Promise<unknown>;
  storage?: TokenSessionStorage;
}

export interface TokenSessionStorage {
  load(): Promise<unknown>;
  save(value: SavedTokenSession): Promise<void>;
  clear(): Promise<void>;
}
/** Secret-bearing schema: only the private credential vault may store this value. */
export interface SavedTokenSession {
  version: 1;
  phase: "ready" | "refreshing" | "revoking";
  credentials: Credentials;
  refreshCount: number;
  failures: number;
  cooldownUntil: number;
  blocked: boolean;
  lastError?: TokenErrorCode;
}

/** Private validated token set with absolute Unix-millisecond scheduling timestamps. */
interface Credentials {
  accessToken: string;
  refreshToken: string;
  identity: OAuthIdentity;
  scope: string;
  expiresAt: number;
  refreshAt: number;
  earliestRefreshAt: number;
}

const TERMINAL_ERRORS = new Set<TokenErrorCode>([
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
  "refresh_token_invalidated", "refresh_token_reused", "invalid_client",
]);
const REQUIRED_SCOPES = ["resource.invoke", "chatgpt.tokens.use.direct"];
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

/** Narrow untrusted JSON without accepting arrays as token/error records. */
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Numeric values are Unix seconds; strings must be an explicit RFC3339 instant. */
function earliestTimestamp(value: unknown): number {
  if (value === undefined) return 0;
  const timestamp = typeof value === "number" ? value * 1000
    : typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
      ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new TokenSessionError("invalid_token_response");
  return timestamp;
}

/** Accept Retry-After as delay seconds or an HTTP date, ignoring invalid or past deadlines. */
function retryTimestamp(header: string | null, now: number): number {
  if (header === null) return 0;
  const seconds = /^\d+(?:\.\d+)?$/.test(header.trim()) ? Number(header) : NaN;
  const result = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(header);
  return Number.isSafeInteger(result) && result > now ? result : 0;
}

/** Recognize only explicit token-invalidating failures; provider descriptions remain private. */
function terminalCode(body: unknown): TokenErrorCode | undefined {
  const value = record(body)?.error;
  const code = typeof value === "string" ? value : record(value)?.code;
  return typeof code === "string" && TERMINAL_ERRORS.has(code as TokenErrorCode) ? code as TokenErrorCode : undefined;
}

/**
 * One instance per extension execution owner. Recovery writes use the injected
 * store; background timers, model requests, and inference retries live elsewhere.
 */
export class TokenSession {
  #credentials?: Credentials;
  #fetch: typeof globalThis.fetch;
  #now: () => number;
  #verify?: TokenSessionOptions["verifyRefreshedIdToken"];
  #storage?: TokenSessionStorage;
  #skew: number;
  #timeout: number;
  // Every clear or installation invalidates async work belonging to the previous identity.
  #generation = 0;
  #refreshCount = 0;
  #failures = 0;
  #cooldownUntil = 0;
  #lastError?: TokenErrorCode;
  #blocked = false;
  #revoking = false;
  #refreshPromise?: Promise<TokenStatus>;
  #revokePromise?: Promise<{ remoteRevoked: boolean; error?: TokenErrorCode }>;
  #controllers = new Set<AbortController>();

  constructor(options: TokenSessionOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#now = options.now ?? Date.now;
    this.#verify = options.verifyRefreshedIdToken;
    this.#storage = options.storage;
    this.#skew = options.refreshSkewMs ?? 60_000;
    this.#timeout = options.requestTimeoutMs ?? 25_000;
    if (!Number.isFinite(this.#skew) || this.#skew < 0 || !Number.isFinite(this.#timeout) || this.#timeout <= 0) {
      throw new TypeError("invalid_token_session_options");
    }
  }

  /** The caller must validate the initial ID token before installing its identity. */
  install(tokens: OAuthTokenResponse, identity: OAuthIdentity): void {
    if (this.#revoking) throw new TokenSessionError("session_busy");
    if (![identity.clientId, identity.subject, identity.nonce].every((value) => typeof value === "string" && value.length > 0)
      || identity.clientId === "dynamic_agent_client") {
      throw new TokenSessionError("invalid_token_response");
    }
    const credentials = this.#parse(tokens, { ...identity });
    this.clear();
    this.#credentials = credentials;
  }

  /** Initial authorization is not ready for use until its recovery state is saved. */
  async save(): Promise<void> { await this.#persist("ready"); }

  /** Restore absolute deadlines, never feed saved expires_in back through install(). */
  async restore(): Promise<boolean> {
    if (!this.#storage) return false;
    this.clear();
    const generation = this.#generation;
    let raw: unknown;
    try { raw = await this.#storage.load(); }
    catch (error) { throw error instanceof TokenSessionError ? error : new TokenSessionError("credential_storage_failed"); }
    this.#assertGeneration(generation);
    if (raw === undefined || raw === null) return false;
    const value = record(raw), saved = record(value?.credentials), identity = record(saved?.identity);
    const text = (input: unknown): input is string => typeof input === "string" && input.length > 0 && input.length <= 65_536 && !/[\r\n]/.test(input);
    const natural = (input: unknown): input is number => Number.isSafeInteger(input) && Number(input) >= 0;
    if (value?.version !== 1 || !["ready", "refreshing", "revoking"].includes(String(value.phase)) || !saved || !identity ||
        ![saved.accessToken, saved.refreshToken, identity.clientId, identity.subject, identity.nonce].every(text) || identity.clientId === "dynamic_agent_client" ||
        typeof saved.scope !== "string" || !REQUIRED_SCOPES.every(scope => (saved.scope as string).split(/\s+/).includes(scope)) ||
        ![saved.expiresAt, saved.refreshAt, saved.earliestRefreshAt, value.refreshCount, value.failures, value.cooldownUntil].every(natural) ||
        Number(saved.refreshAt) > Number(saved.expiresAt) || typeof value.blocked !== "boolean") {
      await this.#erase(); throw new TokenSessionError("credential_restore_invalid");
    }
    // An interrupted exchange may have consumed its rotating refresh token remotely.
    if (value.phase !== "ready") { await this.#erase(); throw new TokenSessionError("credential_rotation_interrupted"); }
    this.clear();
    this.#credentials = {
      accessToken: saved.accessToken as string, refreshToken: saved.refreshToken as string,
      identity: { clientId: identity.clientId as string, subject: identity.subject as string, nonce: identity.nonce as string },
      scope: saved.scope, expiresAt: Number(saved.expiresAt), refreshAt: Number(saved.refreshAt), earliestRefreshAt: Number(saved.earliestRefreshAt),
    };
    this.#refreshCount = Number(value.refreshCount); this.#failures = Number(value.failures);
    this.#cooldownUntil = Number(value.cooldownUntil); this.#blocked = value.blocked;
    // Persisted strings do not get to introduce arbitrary diagnostics or error messages.
    this.#lastError = this.#blocked ? "refresh_rejected" : this.#cooldownUntil > this.#now() ? "refresh_unavailable" : undefined;
    return true;
  }

  async forget(): Promise<void> { this.clear(); await this.#erase(); }

  async #erase(): Promise<void> {
    try { await this.#storage?.clear(); } catch { throw new TokenSessionError("credential_storage_failed"); }
  }

  async #persist(phase: SavedTokenSession["phase"]): Promise<void> {
    if (!this.#storage || !this.#credentials) return;
    const credentials = this.#credentials;
    try {
      await this.#storage.save({ version: 1, phase: this.#revoking ? "revoking" : phase,
        credentials: { ...credentials, identity: { ...credentials.identity } }, refreshCount: this.#refreshCount,
        failures: this.#failures, cooldownUntil: this.#cooldownUntil, blocked: this.#blocked,
        ...(this.#lastError ? { lastError: this.#lastError } : {}) });
    } catch { throw new TokenSessionError("credential_storage_failed"); }
  }

  /** Derive current lifecycle state without refreshing or returning credential material. */
  status(): TokenStatus {
    const credentials = this.#credentials;
    const now = this.#now();
    const state: TokenStatus["state"] = this.#revoking ? "revoking"
      : !credentials ? "signed_out" : this.#blocked ? "blocked"
        : this.#refreshPromise ? "refreshing" : now < this.#cooldownUntil ? "cooldown"
          : now >= credentials.expiresAt ? "expired" : "ready";
    return {
      state, expiresAt: credentials?.expiresAt ?? null,
      nextRefreshAt: credentials ? this.#nextRefreshAt(credentials) : null,
      refreshCount: this.#refreshCount,
      ...(this.#lastError ? { lastError: this.#lastError } : {}),
      ...(credentials ? { clientId: credentials.identity.clientId, subject: credentials.identity.subject } : {}),
    };
  }

  /** Obtain usable credentials, joining or initiating a due rotation when necessary. */
  async accessToken(): Promise<string> {
    return (await this.accessGrant()).accessToken;
  }

  /** Capture the token and its completed-rotation count together for request evidence. */
  async accessGrant(): Promise<{ accessToken: string; refreshCount: number }> {
    let credentials = this.#active();
    const generation = this.#generation;
    const now = this.#now();
    if (this.#refreshPromise) await this.#refreshPromise;
    else if (now >= this.#nextRefreshAt(credentials)) await this.refresh();
    this.#assertGeneration(generation);
    credentials = this.#active();
    if (this.#now() >= credentials.expiresAt) {
      throw new TokenSessionError("refresh_not_due", this.#nextRefreshAt(credentials));
    }
    return { accessToken: credentials.accessToken, refreshCount: this.#refreshCount };
  }

  /** Explicit refresh respects both the near-expiry schedule and server cooldown. */
  refresh(): Promise<TokenStatus> {
    try {
      const credentials = this.#active();
      if (this.#refreshPromise) return this.#refreshPromise;
      const next = this.#nextRefreshAt(credentials);
      if (this.#now() < next) throw new TokenSessionError("refresh_not_due", next);
      const generation = this.#generation;
      const promise = this.#doRefresh(credentials, generation).catch(async error => {
        if (this.#storage && this.#generation === generation) {
          if (error instanceof TokenSessionError && error.code === "credential_storage_failed") {
            this.#blocked = true; this.#lastError = error.code;
          } else if (this.#credentials && !(error instanceof TokenSessionError && error.code === "refresh_network_error")) {
            await this.#persist("ready");
          }
        }
        throw error;
      }).finally(() => {
        if (this.#refreshPromise === promise) this.#refreshPromise = undefined;
      });
      this.#refreshPromise = promise;
      return promise;
    } catch (error) { return Promise.reject(error); }
  }

  /** Stop use immediately, settle a rotation, then revoke the latest token. */
  revoke(revocationEndpoint: string): Promise<{ remoteRevoked: boolean; error?: TokenErrorCode }> {
    if (this.#revokePromise) return this.#revokePromise;
    let endpoint: URL;
    try {
      endpoint = new URL(revocationEndpoint);
      if (endpoint.origin !== AUTH_ORIGIN || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) throw new Error();
    } catch { return Promise.reject(new TokenSessionError("invalid_revocation_endpoint")); }
    if (!this.#credentials) return Promise.resolve({ remoteRevoked: false, error: "sign_in_required" });
    const generation = this.#generation;
    this.#revoking = true;
    const promise = (async () => {
      try {
        await this.#refreshPromise?.catch(() => {});
        this.#assertGeneration(generation);
        const credentials = this.#credentials;
        if (!credentials) return { remoteRevoked: false, error: "revocation_unconfirmed" as const };
        // Forget before remote I/O: closing the page during logout cannot restore this session.
        if (this.#storage) await this.#erase().catch(() => {});
        const { response } = await this.#request(endpoint.href, new URLSearchParams({
          token: credentials.refreshToken, token_type_hint: "refresh_token", client_id: credentials.identity.clientId,
        }));
        this.#assertGeneration(generation);
        return response.status === 200 ? { remoteRevoked: true }
          : { remoteRevoked: false, error: "revocation_unconfirmed" as const };
      } catch (error) {
        return { remoteRevoked: false, error: error instanceof TokenSessionError && error.code === "session_changed"
          ? "session_changed" as const : "revocation_unconfirmed" as const };
      } finally {
        if (this.#generation === generation) { this.clear(); if (this.#storage) await this.#erase(); }
      }
    })();
    this.#revokePromise = promise;
    void promise.finally(() => { if (this.#revokePromise === promise) this.#revokePromise = undefined; }).catch(() => {});
    return promise;
  }

  /** Also invalidates unresolved network/verifier results; it cannot revoke remotely. */
  clear(): void {
    this.#generation += 1;
    this.#credentials = undefined;
    this.#refreshPromise = undefined;
    this.#revokePromise = undefined;
    this.#revoking = false;
    this.#blocked = false;
    this.#refreshCount = 0;
    this.#failures = 0;
    this.#cooldownUntil = 0;
    this.#lastError = undefined;
    for (const controller of this.#controllers) controller.abort();
    this.#controllers.clear();
  }

  /** Prevent inference and fresh rotation while logout or a terminal failure blocks the session. */
  #active(): Credentials {
    if (this.#revoking) throw new TokenSessionError("session_busy");
    if (!this.#credentials) throw new TokenSessionError("sign_in_required");
    if (this.#blocked) throw new TokenSessionError(this.#lastError ?? "refresh_rejected");
    return this.#credentials;
  }

  // The server timing hint and retry cooldown may both defer the local near-expiry schedule.
  #nextRefreshAt(credentials: Credentials): number {
    return Math.max(credentials.refreshAt, credentials.earliestRefreshAt, this.#cooldownUntil);
  }

  #assertGeneration(generation: number): void {
    if (this.#generation !== generation) throw new TokenSessionError("session_changed");
  }

  /** Validate replacement fields, inherit an omitted scope, and calculate refresh timing. */
  #parse(value: unknown, identity: OAuthIdentity, previousScope?: string): Credentials {
    const tokens = record(value);
    if (!tokens || typeof tokens.access_token !== "string" || !tokens.access_token
      || typeof tokens.refresh_token !== "string" || !tokens.refresh_token
      || typeof tokens.token_type !== "string" || tokens.token_type.toLowerCase() !== "bearer"
      || typeof tokens.expires_in !== "number" || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0
      || (tokens.id_token !== undefined && (typeof tokens.id_token !== "string" || !tokens.id_token))) {
      throw new TokenSessionError("invalid_token_response");
    }
    const scope = tokens.scope === undefined ? previousScope : tokens.scope;
    if (typeof scope !== "string" || !REQUIRED_SCOPES.every((name) => scope.split(/\s+/).includes(name))) {
      throw new TokenSessionError("subscription_scope_missing");
    }
    const receivedAt = this.#now();
    const lifetimeMs = tokens.expires_in * 1000;
    const expiresAt = receivedAt + lifetimeMs;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= receivedAt) throw new TokenSessionError("invalid_token_response");
    // A short-lived replacement must not already be due on installation. Keep
    // the usual 60-second skew for hour-long tokens, but never spend more than
    // half a token's lifetime refreshing early. A 1 ms TTL refreshes at expiry.
    const refreshAt = expiresAt - Math.min(this.#skew, Math.floor(lifetimeMs / 2));
    return {
      accessToken: tokens.access_token, refreshToken: tokens.refresh_token, identity, scope,
      expiresAt, refreshAt, earliestRefreshAt: earliestTimestamp(tokens.earliest_refresh_at),
    };
  }

  /** Track each request controller so clearing credentials also aborts outstanding token I/O. */
  async #request(url: string, body: URLSearchParams, readJson = false): Promise<{ response: Response; body?: unknown }> {
    const controller = new AbortController();
    this.#controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.#timeout);
    try {
      const response = await this.#fetch(url, {
        method: "POST", credentials: "omit", cache: "no-store", redirect: "error",
        headers: { "Content-Type": "application/x-www-form-urlencoded" }, body, signal: controller.signal,
      });
      let parsed: unknown;
      if (readJson) { try { parsed = await response.json(); } catch { parsed = undefined; } }
      return { response, body: parsed };
    } finally {
      clearTimeout(timer);
      this.#controllers.delete(controller);
    }
  }

  /** Preserve credentials while combining bounded exponential backoff with provider retry hints. */
  #temporary(code: TokenErrorCode, response?: Response, body?: unknown): never {
    this.#failures = Math.min(this.#failures + 1, 7);
    const backoff = Math.min(BASE_BACKOFF_MS * 2 ** (this.#failures - 1), MAX_BACKOFF_MS);
    let earliest = 0;
    try { earliest = earliestTimestamp(record(body)?.earliest_refresh_at); } catch { /* Do not trust malformed timing hints. */ }
    this.#cooldownUntil = Math.max(this.#now() + backoff, earliest, retryTimestamp(response?.headers.get("Retry-After") ?? null, this.#now()));
    this.#lastError = code;
    throw new TokenSessionError(code, this.#cooldownUntil);
  }

  /** Install a verified replacement atomically, provided the originating session still owns it. */
  async #doRefresh(credentials: Credentials, generation: number): Promise<TokenStatus> {
    if (this.#storage) { await this.#persist("refreshing"); this.#assertGeneration(generation); }
    let response: Response;
    let body: unknown;
    try {
      ({ response, body } = await this.#request(TOKEN, new URLSearchParams({
        grant_type: "refresh_token", client_id: credentials.identity.clientId,
        refresh_token: credentials.refreshToken, resource: RESOURCE,
      }), true));
    } catch {
      this.#assertGeneration(generation);
      this.#temporary("refresh_network_error");
    }
    this.#assertGeneration(generation);
    if (response.status !== 200) {
      const terminal = terminalCode(body);
      if (terminal) {
        this.clear(); this.#lastError = terminal;
        if (this.#storage) await this.#erase();
        throw new TokenSessionError(terminal);
      }
      if (response.status === 429) this.#temporary("refresh_rate_limited", response, body);
      if (response.status >= 500) this.#temporary("refresh_unavailable", response, body);
      this.#blocked = true;
      this.#lastError = "refresh_rejected";
      throw new TokenSessionError("refresh_rejected");
    }
    let replacement: Credentials;
    try {
      replacement = this.#parse(body, credentials.identity, credentials.scope);
      const jwt = record(body)?.id_token;
      if (typeof jwt === "string") {
        if (!this.#verify) throw new TokenSessionError("id_token_verifier_missing");
        try { await this.#verify(jwt, { ...credentials.identity }); }
        catch { throw new TokenSessionError("id_token_invalid"); }
      }
      // Verification can await JWKS/network work. A response that was fresh on
      // receipt may have expired meanwhile; never install it or retry its old
      // rotating refresh token after the server has returned a replacement.
      if (replacement.expiresAt <= this.#now()) throw new TokenSessionError("refresh_timing_invalid");
    } catch (error) {
      this.#assertGeneration(generation);
      const code = error instanceof TokenSessionError ? error.code : "invalid_token_response";
      // A successful HTTP exchange may already have consumed the rotating token.
      // Never retain/retry the old token after an invalid replacement response.
      this.clear(); this.#lastError = code;
      if (this.#storage) await this.#erase();
      throw new TokenSessionError(code);
    }
    this.#assertGeneration(generation);
    this.#credentials = replacement;
    this.#refreshCount += 1;
    this.#failures = 0;
    this.#cooldownUntil = 0;
    this.#lastError = undefined;
    if (this.#storage) { await this.#persist("ready"); this.#assertGeneration(generation); }
    return { ...this.status(), state: this.#revoking ? "revoking" : "ready" };
  }
}
