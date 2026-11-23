/** Coordinates one browser authorization attempt and transfers verified credentials to its owner. */

import { readSettings, writeSettings } from "../storage/local-value";
import {
  TOKEN, ProtocolError, abortCheck, authorizeUrl, fetchJwks, fetchMetadata, inspectCallback,
  makeAttempt, object, requestJson, revokeUnclaimedSession, tokenBody, verifyIdToken,
  type AuthAttempt, type AuthCallback, type CallbackDetails, type Fetcher,
  type OAuthIdentity, type OAuthTokenResponse, type OidcMetadata, type Registration,
} from "./protocol";

/** Minimal trusted-extension browser surface, injectable for deterministic authorization tests. */
export interface AuthBrowser {
  storage: { local: {
    get(keys: string[]): Promise<Record<string, unknown>>;
    set(values: Record<string, unknown>): Promise<void>;
    setAccessLevel?(options: { accessLevel: "TRUSTED_CONTEXTS" }): Promise<void>;
  } };
  tabs: {
    create(options: { url: string; active: boolean }): Promise<{ id?: number }>;
    update(id: number, options: { url: string }): Promise<unknown>;
  };
  webRequest: { onBeforeRequest: {
    addListener(listener: (details: CallbackDetails) => void, filter: { urls: string[]; types: string[] }): void;
    removeListener(listener: (details: CallbackDetails) => void): void;
  } };
}
/** In-memory handoff containing validated identity, token fields, and pinned discovery endpoints. */
export interface AuthorizedSession {
  tokens: OAuthTokenResponse;
  identity: OAuthIdentity;
  metadata: OidcMetadata;
}
/** Secret-free progress events suitable for UI diagnostics. */
export type AuthStage = "authorization_waiting" | "oauth_callback" | "token_exchange" |
  "identity_verified" | "subscription_scope_verified" | "remote_revocation_unconfirmed";
/** Attempt-scoped resources kept together so cancellation and settlement clean up the same work. */
interface Run {
  controller: AbortController;
  attempt: AuthAttempt | null;
  resolve: (value: AuthorizedSession) => void;
  reject: (reason: ProtocolError) => void;
  listener: (details: CallbackDetails) => void;
  timer?: ReturnType<typeof setTimeout>;
  metadata?: OidcMetadata;
  issuedTokens?: OAuthTokenResponse;
  issuedClientId?: string;
  settled: boolean;
}

/** Lives only in the Web-Lock-owning extension page. Never instantiate in a content script. */
export class OAuthClient {
  readonly #browser: AuthBrowser;
  readonly #fetch: Fetcher;
  readonly #onStage?: (stage: AuthStage) => void;
  readonly #now: () => number;
  #run: Run | null = null;
  #disposed = false;

  constructor(options: { browser?: AuthBrowser; fetch?: Fetcher; now?: () => number; onStage?: (stage: AuthStage) => void } = {}) {
    this.#browser = options.browser ?? globalThis.chrome as unknown as AuthBrowser;
    // Native Window.fetch checks its receiver. Calling an unbound copy as
    // this.#fetch(...) throws Illegal invocation in Chrome before any request.
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#now = options.now ?? Date.now;
    this.#onStage = options.onStage;
  }

  /** Start an exclusive attempt; callers must install or revoke the returned session. */
  signIn(): Promise<AuthorizedSession> {
    if (this.#disposed) return Promise.reject(new ProtocolError("authorization_disposed"));
    if (this.#run) return Promise.reject(new ProtocolError("authorization_in_progress"));
    if (!this.#browser?.webRequest) return Promise.reject(new ProtocolError("extension_context_required"));
    let resolve!: Run["resolve"], reject!: Run["reject"];
    const promise = new Promise<AuthorizedSession>((res, rej) => { resolve = res; reject = rej; });
    const run: Run = { controller: new AbortController(), attempt: null, resolve, reject,
      listener: (details) => this.#callback(run, details), settled: false };
    this.#run = run;
    try {
      // Register before creating or navigating the login tab, including when the
      // browser completes a previously consented login immediately.
      this.#browser.webRequest.onBeforeRequest.addListener(run.listener,
        { urls: ["http://127.0.0.1/*"], types: ["main_frame"] });
      run.timer = setTimeout(() => this.#finish(run, new ProtocolError("attempt_expired")), 600_000);
      void this.#start(run).catch((error: unknown) => this.#finish(run, this.#safeError(error, "authorization_start_failed")));
    } catch {
      this.#finish(run, new ProtocolError("authorization_listener_unavailable"));
    }
    return promise;
  }

  /** Reject the active attempt immediately and prevent later async work from becoming current. */
  cancel(): void {
    if (this.#run) this.#finish(this.#run, new ProtocolError("authorization_cancelled"));
  }
  /** Permanently disable this client when its execution owner is torn down. */
  dispose(): void { this.#disposed = true; this.cancel(); }

  #stage(stage: AuthStage): void {
    // An observer cannot break credential cleanup or receive secrets.
    try { this.#onStage?.(stage); } catch { /* Consumer observer failure. */ }
  }
  // Recheck after awaits because a different attempt may own the client by then.
  #check(run: Run): void {
    abortCheck(run.controller.signal);
    if (this.#run !== run || run.settled || this.#disposed) throw new ProtocolError("authorization_cancelled");
  }
  #safeError(error: unknown, fallback: string): ProtocolError {
    return error instanceof ProtocolError ? error : new ProtocolError(fallback);
  }
  /** Reuse only non-secret registration metadata and bind the attempt to its newly created tab. */
  async #start(run: Run): Promise<void> {
    await this.#browser.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
    const stored = await readSettings(this.#browser.storage.local, ["hostId", "registration"]);
    this.#check(run);
    const hostId = typeof stored.hostId === "string" && stored.hostId.startsWith("urn:uuid:")
      ? stored.hostId : `urn:uuid:${crypto.randomUUID()}`;
    if (hostId !== stored.hostId) await writeSettings(this.#browser.storage.local, { hostId });
    this.#check(run);
    const saved = object(stored.registration);
    const registration: Registration | null = typeof saved.clientId === "string" && !!saved.clientId &&
      saved.clientId !== "dynamic_agent_client" && typeof saved.subject === "string" && !!saved.subject
      ? { clientId: saved.clientId, subject: saved.subject } : null;
    run.attempt = await makeAttempt(hostId, registration, this.#now());
    this.#check(run);
    // Discovery is fetched before receiving any token, so cancellation can
    // revoke a late token exchange without trusting a new destination.
    run.metadata = await fetchMetadata(this.#fetch, run.controller.signal);
    this.#check(run);
    const tab = await this.#browser.tabs.create({ url: "about:blank", active: true });
    if (typeof tab.id !== "number") throw new ProtocolError("authorization_tab_missing");
    run.attempt.tabId = tab.id;
    // A late-created tab stays blank after cancellation. OAuth never closes a
    // browser tab; the user can close the authorization/blank tab themselves.
    this.#check(run);
    this.#stage("authorization_waiting");
    this.#check(run);
    await this.#browser.tabs.update(tab.id, { url: authorizeUrl(run.attempt) });
  }
  /** Consume one matching top-level redirect before beginning the asynchronous token exchange. */
  #callback(run: Run, details: CallbackDetails): void {
    if (run.settled || this.#run !== run) return;
    let callback: AuthCallback | null;
    try { callback = inspectCallback(details, run.attempt, this.#now()); }
    catch (error) { this.#finish(run, this.#safeError(error, "callback_invalid")); return; }
    if (!callback || !run.attempt) return;
    run.attempt.consumed = true;
    this.#unlisten(run);
    this.#stage("oauth_callback");
    // Do not close or navigate the callback tab from this native request event.
    // In particular, side-panel teardown must not trigger another tab closure.
    void this.#exchange(run, callback).catch(async (error: unknown) => {
      this.#finish(run, this.#safeError(error, "authorization_validation_failed"));
      await this.#revokeDiscardedTokens(run);
    });
  }
  /** Exchange once, verify identity and granted scopes, then hand credentials to the caller. */
  async #exchange(run: Run, callback: AuthCallback): Promise<void> {
    this.#check(run);
    const attempt = run.attempt!;
    // Avoid requestJson's post-fetch abort check here: even a noncompliant fetch
    // implementation may return minted credentials after cancellation. Keep
    // that response only long enough to attempt cleanup, never install it.
    let response: Response;
    const timeout = AbortSignal.timeout(25_000);
    try {
      response = await this.#fetch(TOKEN, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenBody(attempt, callback), credentials: "omit", cache: "no-store", redirect: "error",
        signal: AbortSignal.any([run.controller.signal, timeout]),
      });
    } catch (error) {
      this.#check(run);
      if (timeout.aborted) throw new ProtocolError("token_exchange_timeout");
      if (error instanceof TypeError && error.message.includes("Illegal invocation")) {
        throw new ProtocolError("token_exchange_browser_invocation_error");
      }
      throw new ProtocolError("token_exchange_network_error");
    }
    if (!response.ok) throw new ProtocolError(`token_exchange_http_${response.status}`, response.status);
    let raw: Record<string, unknown>;
    try { raw = object(await response.json()); } catch { throw new ProtocolError("token_exchange_invalid_json"); }
    // Save only the expected token fields in this in-memory run. Unknown fields
    // (including diagnostic/provider payloads) never enter app state.
    run.issuedClientId = callback.clientId;
    run.issuedTokens = {
      access_token: typeof raw.access_token === "string" ? raw.access_token : "",
      token_type: typeof raw.token_type === "string" ? raw.token_type : "",
      expires_in: typeof raw.expires_in === "number" ? raw.expires_in : 0,
      ...(typeof raw.refresh_token === "string" ? { refresh_token: raw.refresh_token } : {}),
      ...(typeof raw.id_token === "string" ? { id_token: raw.id_token } : {}),
      ...(typeof raw.scope === "string" ? { scope: raw.scope } : {}),
      ...(typeof raw.earliest_refresh_at === "number" || typeof raw.earliest_refresh_at === "string"
        ? { earliest_refresh_at: raw.earliest_refresh_at } : {}),
    };
    this.#check(run);
    const tokens = run.issuedTokens;
    if (!tokens.access_token || tokens.token_type.toLowerCase() !== "bearer" ||
      !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0) throw new ProtocolError("unexpected_token_response");
    this.#stage("token_exchange");
    const metadata = run.metadata!;
    let jwks = await fetchJwks(metadata, this.#fetch, run.controller.signal);
    this.#check(run);
    const expected = { clientId: callback.clientId, nonce: attempt.nonce, subject: attempt.subject };
    let claims;
    try { claims = await verifyIdToken(tokens.id_token, jwks, expected, this.#now() / 1000); }
    catch (error) {
      if (!(error instanceof ProtocolError) || error.code !== "id_token_signing_key_not_found") throw error;
      // Retry key discovery once for key rotation; other token-validation failures remain final.
      jwks = await fetchJwks(metadata, this.#fetch, run.controller.signal);
      claims = await verifyIdToken(tokens.id_token, jwks, expected, this.#now() / 1000);
    }
    this.#check(run);
    this.#stage("identity_verified");
    const scopes = new Set((tokens.scope || "").split(/\s+/));
    if (!scopes.has("chatgpt.tokens.use.direct") || !scopes.has("resource.invoke")) {
      throw new ProtocolError("subscription_scope_not_granted");
    }
    this.#stage("subscription_scope_verified");
    await writeSettings(this.#browser.storage.local, { registration: { clientId: callback.clientId, subject: claims.sub } });
    this.#check(run);
    const identity: OAuthIdentity = { clientId: callback.clientId, subject: claims.sub, nonce: attempt.nonce };
    this.#finish(run, undefined, { tokens, identity, metadata });
    // The resolved owner now holds the only reference retained by this class.
    run.issuedTokens = undefined;
  }
  #unlisten(run: Run): void {
    try { this.#browser.webRequest.onBeforeRequest.removeListener(run.listener); }
    catch {
      // Extension teardown can invalidate the browser API. consumed/settled
      // still reject duplicate callbacks; cleanup must never prevent settlement.
    }
  }
  /** Settle at most once, even when a timeout, callback, and cancellation race. */
  #finish(run: Run, error?: ProtocolError, session?: AuthorizedSession): void {
    if (run.settled) return;
    run.settled = true;
    clearTimeout(run.timer);
    run.controller.abort();
    this.#unlisten(run);
    if (this.#run === run) this.#run = null;
    if (error) run.reject(error);
    else if (session) run.resolve(session);
  }
  /** Drop local references before best-effort revocation of credentials that were never handed off. */
  async #revokeDiscardedTokens(run: Run): Promise<void> {
    const tokens = run.issuedTokens;
    run.issuedTokens = undefined;
    if (!tokens || !run.issuedClientId || !run.metadata) return;
    const result = await revokeUnclaimedSession(tokens, { clientId: run.issuedClientId }, run.metadata, this.#fetch);
    if (!result.remoteRevoked) this.#stage("remote_revocation_unconfirmed");
  }
}

// Re-export the discovery request for UI preflight without exposing credentials.
export { fetchMetadata, fetchJwks, requestJson };
