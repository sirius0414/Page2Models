/** OAuth/OIDC validation and bounded SIWC transport helpers shared by trusted extension pages. */

// Pin credential-bearing requests and discovery validation to the expected authorization service.
export const AUTH_ORIGIN = "https://auth.openai.com";
export const RESOURCE = "https://api.openai.com/v1";
export const AUTHORIZE = "https://auth.openai.com/api/accounts/authorize";
export const TOKEN = "https://auth.openai.com/api/accounts/oauth/token";
export const SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

/** Accepted token endpoint fields; callers still validate their values before installation. */
export interface OAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type: string;
  expires_in: number;
  scope?: string;
  earliest_refresh_at?: number | string;
}
/** Verified identity binding retained in memory throughout refresh-token rotation. */
export interface OAuthIdentity { clientId: string; subject: string; nonce: string }
/** Non-secret client/account binding that can survive extension reloads. */
export interface Registration { clientId: string; subject: string }
/** Discovery endpoints after exact issuer checks and same-origin endpoint validation. */
export interface OidcMetadata {
  issuer: string;
  token_endpoint: string;
  authorization_endpoint: string;
  jwks_uri: string;
  revocation_endpoint: string;
}
export interface SigningKey extends JsonWebKey { kid?: string }
export interface Jwks { keys: SigningKey[] }
/** PKCE and callback-binding state for one short-lived, single-use browser authorization. */
export interface AuthAttempt {
  hostId: string; clientId: string; subject: string | null;
  redirectUri: string; state: string; nonce: string; verifier: string;
  challenge: string; createdAt: number; tabId: number | null; consumed: boolean;
}
/** Browser request metadata used to distinguish the intended top-level callback from unrelated traffic. */
export interface CallbackDetails { tabId: number; type: string; url: string }
/** Validated authorization code and the issued client identifier required for its exchange. */
export interface AuthCallback { code: string; clientId: string }
export type Fetcher = typeof fetch;

// Codes are generated locally or selected from a fixed provider-code allowlist.
// Never construct this error from a server message, callback URL, or fetch error.
export class ProtocolError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, status?: number) {
    super(code); this.name = "ProtocolError"; this.code = code; this.status = status;
  }
}

/** Treat malformed or non-object JSON values as an empty record for explicit field validation. */
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}
/** Encode bytes using the unpadded URL-safe alphabet required by PKCE and JWT. */
export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
/** Reject non-base64url input before restoring the padding needed by the browser decoder. */
function decode64(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new ProtocolError("invalid_base64url");
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "=")), (x) => x.charCodeAt(0));
}
/** Generate independent 256-bit values for the verifier, state, and nonce. */
export function randomValue(): string { return base64url(crypto.getRandomValues(new Uint8Array(32))); }
/** Derive the S256 PKCE challenge without exposing the verifier in the authorization URL. */
export async function challenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}
/** Allocate a fresh loopback redirect and reuse the issued client only when registration exists. */
export async function makeAttempt(hostId: string, registration?: Registration | null, now = Date.now()): Promise<AuthAttempt> {
  const port = 49152 + crypto.getRandomValues(new Uint16Array(1))[0]! % 16384;
  const verifier = randomValue();
  return {
    hostId, clientId: registration?.clientId || "dynamic_agent_client", subject: registration?.subject || null,
    redirectUri: `http://127.0.0.1:${port}/auth/callback`, state: randomValue(), nonce: randomValue(), verifier,
    challenge: await challenge(verifier), createdAt: now, tabId: null, consumed: false,
  };
}
/** Serialize the public authorization parameters; the PKCE verifier stays in memory. */
export function authorizeUrl(attempt: AuthAttempt): string {
  const params: Record<string, string> = {
    client_id: attempt.clientId, ext_agent_host_id: attempt.hostId, response_type: "code",
    redirect_uri: attempt.redirectUri, scope: SCOPE, resource: RESOURCE, state: attempt.state,
    nonce: attempt.nonce, code_challenge_method: "S256", code_challenge: attempt.challenge,
  };
  if (attempt.clientId === "dynamic_agent_client") params.agent_name_hint = "Page2Models";
  return `${AUTHORIZE}?${new URLSearchParams(params)}`;
}
/** Ignore unrelated requests, but reject malformed callbacks matching this attempt and tab. */
export function inspectCallback(details: CallbackDetails, attempt: AuthAttempt | null, now = Date.now()): AuthCallback | null {
  if (!attempt || attempt.consumed || details.tabId !== attempt.tabId || details.type !== "main_frame") return null;
  let url: URL;
  try { url = new URL(details.url); } catch { return null; }
  const expected = new URL(attempt.redirectUri);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) return null;
  if (url.username || url.password || url.hash) throw new ProtocolError("invalid_callback_url");
  if (now - attempt.createdAt > 600_000 || now < attempt.createdAt) throw new ProtocolError("attempt_expired");
  for (const key of ["state", "code", "client_id", "error"]) {
    if (url.searchParams.getAll(key).length > 1) throw new ProtocolError("duplicate_callback_parameter");
  }
  if (url.searchParams.get("state") !== attempt.state) throw new ProtocolError("state_mismatch");
  if (url.searchParams.has("error")) throw new ProtocolError("authorization_denied_or_failed");
  const code = url.searchParams.get("code");
  const returnedClient = url.searchParams.get("client_id");
  const clientId = returnedClient || attempt.clientId;
  if (!code) throw new ProtocolError("callback_missing_code");
  if (!clientId || clientId === "dynamic_agent_client") throw new ProtocolError("callback_missing_issued_client");
  if (attempt.clientId !== "dynamic_agent_client" && returnedClient && returnedClient !== attempt.clientId) {
    throw new ProtocolError("client_id_mismatch");
  }
  return { code, clientId };
}
/** Bind the one-time authorization-code exchange to the original verifier and redirect URI. */
export function tokenBody(attempt: AuthAttempt, callback: AuthCallback): URLSearchParams {
  return new URLSearchParams({ grant_type: "authorization_code", client_id: callback.clientId,
    code: callback.code, code_verifier: attempt.verifier, redirect_uri: attempt.redirectUri, resource: RESOURCE });
}

const PROVIDER_CODES = new Set([
  "subscription_sharing_usage_limit_exceeded", "subscription_sharing_usage_unavailable",
  "subscription_sharing_user_not_eligible", "subscription_sharing_unsupported_capability",
  "subscription_sharing_route_not_supported", "subscription_sharing_invalid_user",
  "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context",
  "subscription_sharing_user_unavailable", "invalid_grant", "invalid_client", "invalid_refresh_token",
  "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused",
]);
/** Allow only known machine-readable error codes to cross the provider boundary. */
export function providerErrorCode(value: unknown): string | undefined {
  const body = object(value);
  const code = typeof body.error === "string" ? body.error : object(body.error).code;
  return typeof code === "string" && PROVIDER_CODES.has(code) ? code : undefined;
}
/** Normalize cancellation without exposing a caller-supplied abort reason. */
export function abortCheck(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ProtocolError("request_cancelled");
}
/** Fetch uncached JSON with a deadline and sanitized errors, checking cancellation across awaits. */
export async function requestJson(url: string, init: RequestInit = {}, stage = "request", fetcher: Fetcher = fetch): Promise<unknown> {
  abortCheck(init.signal ?? undefined);
  let response: Response;
  try {
    response = await fetcher(url, { ...init, credentials: "omit", cache: "no-store", redirect: "error",
      signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000) });
  } catch {
    abortCheck(init.signal ?? undefined);
    throw new ProtocolError(`${stage}_network_or_timeout`);
  }
  abortCheck(init.signal ?? undefined);
  if (!response.ok) {
    let code: string | undefined;
    try { code = providerErrorCode(await response.json()); } catch { /* Body is deliberately discarded. */ }
    throw new ProtocolError(code || `${stage}_http_${response.status}`, response.status);
  }
  try {
    const value: unknown = await response.json();
    abortCheck(init.signal ?? undefined);
    return value;
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError(`${stage}_invalid_json`);
  }
}
/** Reject discovery documents that could redirect token verification or revocation to another origin. */
export function validateMetadata(value: unknown): OidcMetadata {
  const metadata = object(value);
  if (metadata.issuer !== AUTH_ORIGIN || metadata.token_endpoint !== TOKEN || metadata.authorization_endpoint !== AUTHORIZE) {
    throw new ProtocolError("unexpected_oidc_metadata");
  }
  for (const key of ["jwks_uri", "revocation_endpoint"] as const) {
    let url: URL;
    try { url = new URL(String(metadata[key])); } catch { throw new ProtocolError("untrusted_oidc_endpoint"); }
    if (url.origin !== AUTH_ORIGIN || url.username || url.password || url.hash) throw new ProtocolError("untrusted_oidc_endpoint");
  }
  return { issuer: AUTH_ORIGIN, token_endpoint: TOKEN, authorization_endpoint: AUTHORIZE,
    jwks_uri: String(metadata.jwks_uri), revocation_endpoint: String(metadata.revocation_endpoint) };
}
/** Fetch and validate discovery before any endpoint from the document is trusted. */
export async function fetchMetadata(fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<OidcMetadata> {
  return validateMetadata(await requestJson(`${AUTH_ORIGIN}/.well-known/openid-configuration`, { signal }, "oidc", fetcher));
}
/** Load a nonempty signing-key set only through already validated discovery metadata. */
export async function fetchJwks(metadata: OidcMetadata, fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<Jwks> {
  validateMetadata(metadata);
  const value = object(await requestJson(metadata.jwks_uri, { signal }, "jwks", fetcher));
  if (!Array.isArray(value.keys) || !value.keys.length) throw new ProtocolError("empty_jwks");
  return { keys: value.keys.map((key) => object(key) as SigningKey) };
}
/** Verify the RS256 signature and identity/time claims; `now` is measured in Unix seconds. */
export async function verifyIdToken(jwt: unknown, jwks: Jwks, expected: {
  clientId: string; subject?: string | null; nonce: string; allowMissingNonce?: boolean;
}, now = Date.now() / 1000): Promise<{ sub: string; [key: string]: unknown }> {
  if (typeof jwt !== "string" || jwt.length > 64_000) throw new ProtocolError("missing_or_oversized_id_token");
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new ProtocolError("malformed_id_token");
  let header: Record<string, unknown>, claims: Record<string, unknown>;
  try {
    header = object(JSON.parse(new TextDecoder().decode(decode64(parts[0]!))));
    claims = object(JSON.parse(new TextDecoder().decode(decode64(parts[1]!))));
  } catch { throw new ProtocolError("malformed_id_token"); }
  if (header.alg !== "RS256" || header.crit || typeof header.kid !== "string" || !header.kid) {
    throw new ProtocolError("unsupported_id_token_algorithm");
  }
  const keys = jwks.keys.filter((key) => key.kid === header.kid && key.kty === "RSA" && (!key.use || key.use === "sig") && (!key.alg || key.alg === "RS256"));
  if (keys.length !== 1) throw new ProtocolError("id_token_signing_key_not_found");
  let valid = false;
  try {
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", keys[0]!, algorithm, false, ["verify"]);
    valid = await crypto.subtle.verify(algorithm, key, decode64(parts[2]!), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch { throw new ProtocolError("id_token_signature_invalid"); }
  if (!valid) throw new ProtocolError("id_token_signature_invalid");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== AUTH_ORIGIN || !audiences.includes(expected.clientId) || audiences.some((v) => typeof v !== "string")) {
    throw new ProtocolError("id_token_issuer_or_audience_invalid");
  }
  if ((audiences.length > 1 || claims.azp !== undefined) && claims.azp !== expected.clientId) throw new ProtocolError("id_token_azp_invalid");
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= now) throw new ProtocolError("id_token_expired");
  if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat) || claims.iat > now + 60 ||
      (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf > now + 60))) {
    throw new ProtocolError("id_token_time_invalid");
  }
  if (!(expected.allowMissingNonce && claims.nonce === undefined) && claims.nonce !== expected.nonce) throw new ProtocolError("id_token_nonce_invalid");
  if (typeof claims.sub !== "string" || !claims.sub || (expected.subject && claims.sub !== expected.subject)) throw new ProtocolError("id_token_identity_mismatch");
  return claims as { sub: string; [key: string]: unknown };
}

/** Refresh responses may omit the nonce, but cannot change the original client or subject. */
export async function verifyRefreshedIdToken(jwt: string, identity: OAuthIdentity, metadata: OidcMetadata,
  fetcher: Fetcher = fetch): Promise<void> {
  const jwks = await fetchJwks(metadata, fetcher);
  await verifyIdToken(jwt, jwks, { ...identity, allowMissingNonce: true });
}

/** Best-effort cleanup when an OAuth result cannot be installed by its owner.
 * The caller must drop its token references regardless of the returned result. */
export async function revokeUnclaimedSession(
  tokens: Pick<OAuthTokenResponse, "refresh_token">,
  identity: Pick<OAuthIdentity, "clientId">,
  metadata: OidcMetadata,
  fetcher: Fetcher = fetch,
): Promise<{ remoteRevoked: boolean }> {
  if (!tokens.refresh_token || !identity.clientId || identity.clientId === "dynamic_agent_client") {
    return { remoteRevoked: false };
  }
  try { validateMetadata(metadata); } catch { return { remoteRevoked: false }; }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve(null); }, 25_000);
  });
  try {
    const response = await Promise.race([deadline, fetcher(metadata.revocation_endpoint, {
      method: "POST", credentials: "omit", cache: "no-store", redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.refresh_token, token_type_hint: "refresh_token", client_id: identity.clientId }),
      signal: controller.signal,
    })]);
    // Empty HTTP 200 is the protocol's only confirmed revocation result.
    // Do not read or retain any response body, including error diagnostics.
    void response?.body?.cancel().catch(() => {});
    return { remoteRevoked: response?.status === 200 };
  } catch { return { remoteRevoked: false }; }
  finally { clearTimeout(timer); }
}

/** Read Fast-mode text until response.completed, with event/output limits and no tool execution. */
export async function consumeResponseStream(stream: ReadableStream<Uint8Array> | null,
  onDelta: (delta: string) => void | Promise<void> = () => {}, signal?: AbortSignal): Promise<void> {
  if (!stream) throw new ProtocolError("missing_response_stream");
  abortCheck(signal);
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", outputSize = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  // Returning true ends the stream at its protocol terminal event, even if the socket stays open.
  async function event(block: string): Promise<boolean> {
    abortCheck(signal);
    if (block.length > 1_000_000) throw new ProtocolError("response_event_budget_exceeded");
    const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return false;
    let value: Record<string, unknown>;
    try { value = object(JSON.parse(data)); } catch { throw new ProtocolError("invalid_sse_json"); }
    // This legacy entry point is the Fast text path. Never silently accept a
    // model's tool request as a completed answer, even on the terminal event.
    const output = object(value.response).output;
    if (String(value.type).startsWith("response.function_call") || /_call$/.test(String(object(value.item).type)) ||
        Array.isArray(output) && output.some(item => /_call$/.test(String(object(item).type)))) {
      throw new ProtocolError("fast_tool_call_received");
    }
    if (["response.failed", "response.incomplete", "error"].includes(String(value.type))) {
      const error = providerErrorCode(value.type === "response.failed" ? value.response : value);
      throw new ProtocolError(error || String(value.type).replaceAll(".", "_"));
    }
    if (value.type === "response.output_text.delta" && typeof value.delta === "string") {
      outputSize += value.delta.length;
      if (outputSize > 2_000_000) throw new ProtocolError("response_output_budget_exceeded");
      await onDelta(value.delta);
      abortCheck(signal);
    }
    return value.type === "response.completed";
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      abortCheck(signal);
      try { buffer += decoder.decode(value, { stream: !done }); }
      catch { throw new ProtocolError("invalid_sse_encoding"); }
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (await event(block)) return;
      }
      if (buffer.length > 1_000_000) throw new ProtocolError("response_event_budget_exceeded");
      if (done) {
        if (buffer.trim() && await event(buffer)) return;
        throw new ProtocolError("stream_ended_without_response_completed");
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel(); reader.releaseLock();
  }
}

/** Expose only subscription models explicitly marked as visible by the provider. */
export async function listModels(accessToken: string, options: { signal?: AbortSignal; fetch?: Fetcher } = {}): Promise<{ id: string; label: string }[]> {
  const value = object(await requestJson(`${RESOURCE}/models`, { signal: options.signal,
    headers: { Authorization: `Bearer ${accessToken}` } }, "models", options.fetch));
  const models = Array.isArray(value.models) ? value.models.map(object)
    .filter((model) => model.visibility === "list" && typeof model.slug === "string" && model.slug)
    .map((model) => ({ id: String(model.slug), label: typeof model.display_name === "string" ? model.display_name : String(model.slug) })) : [];
  if (!models.length) throw new ProtocolError("no_visible_subscription_models");
  return models;
}
/** Local material payloads supported by both Responses routes. */
export type BinaryInput =
  | { type: "input_image"; image_url: string; detail: "auto" }
  | { type: "input_file"; filename: string; file_data: string };
export interface InputMessage {
  role: "user" | "assistant" | "system" | "developer";
  content: string;
  binaries?: BinaryInput[];
}

/** Text-only conversations retain the original wire format. */
export function responseMessage(message: InputMessage, role = message.role) {
  if (!message.binaries?.length) return { role, content: message.content };
  const binaries = message.binaries.map(part => part.type === "input_image"
    ? { type: part.type, image_url: part.image_url, detail: part.detail }
    : { type: part.type, filename: part.filename, file_data: part.file_data });
  return { role, content: [{ type: "input_text" as const, text: message.content }, ...binaries] };
}
/** Send one streaming inference request; cancellation or failure never replays a generation. */
export async function executeResponse(options: {
  accessToken: string; model: string; input: InputMessage[]; signal: AbortSignal;
  onDelta: (delta: string) => void | Promise<void>; fetch?: Fetcher;
}): Promise<void> {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(120_000)]);
  abortCheck(signal);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(`${RESOURCE}/responses`, {
      method: "POST", credentials: "omit", cache: "no-store", redirect: "error", signal,
      headers: { Authorization: `Bearer ${options.accessToken}`, "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ model: options.model, input: options.input.map(item => responseMessage(item)), store: false, stream: true }),
    });
  } catch { abortCheck(signal); throw new ProtocolError("responses_network_or_timeout"); }
  abortCheck(signal);
  if (!response.ok) {
    let code: string | undefined;
    try { code = providerErrorCode(await response.json()); } catch { /* Redacted. */ }
    throw new ProtocolError(code || `responses_http_${response.status}`, response.status);
  }
  // Some successful SIWC responses omit Content-Type. Do not cancel their body
  // before reading it: the bounded SSE parser still requires response.completed.
  // An explicitly different media type remains a protocol error.
  const contentType = response.headers.get("content-type");
  if (contentType !== null && contentType.split(";", 1)[0]!.trim().toLowerCase() !== "text/event-stream") {
    void response.body?.cancel().catch(() => {});
    throw new ProtocolError("responses_unexpected_content_type");
  }
  try { await consumeResponseStream(response.body, options.onDelta, signal); }
  catch (error) {
    abortCheck(signal);
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError("responses_stream_interrupted");
  }
}
