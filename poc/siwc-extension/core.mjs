/** Standalone OAuth/OIDC and response-stream helpers for the browser-only subscription experiment. */

// Keep the authorization service and subscription resource endpoints explicit for the experiment.
export const AUTH_ORIGIN = "https://auth.openai.com";
export const RESOURCE = "https://api.openai.com/v1";
export const AUTHORIZE = `${AUTH_ORIGIN}/api/accounts/authorize`;
export const TOKEN = `${AUTH_ORIGIN}/api/accounts/oauth/token`;
export const SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const APP_NAME = "Page2Models SIWC PoC";

/** Carry a diagnostic stage code without retaining raw network or provider error details. */
export class PocError extends Error {
  constructor(code) { super(code); this.name = "PocError"; this.code = code; }
}

/** Encode bytes in the unpadded URL-safe format used by PKCE and JWT. */
export function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
/** Validate the URL-safe alphabet before restoring padding for the browser decoder. */
function decode64(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new PocError("invalid_base64url");
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "=")), (x) => x.charCodeAt(0));
}
/** Generate independent 256-bit random values for state, nonce, and the PKCE verifier. */
export function randomValue() { return base64url(crypto.getRandomValues(new Uint8Array(32))); }
/** Derive the S256 challenge so the authorization URL never contains the verifier itself. */
export async function challenge(verifier) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}
/** Allocate per-attempt callback state and optionally reuse a previously issued client/account binding. */
export async function makeAttempt(hostId, registration, demo = false) {
  const port = 49152 + crypto.getRandomValues(new Uint16Array(1))[0] % 16384;
  const verifier = randomValue();
  return {
    hostId, clientId: registration?.clientId || "dynamic_agent_client",
    subject: registration?.subject || null,
    redirectUri: `http://127.0.0.1:${port}/auth/callback`,
    state: randomValue(), nonce: randomValue(), verifier,
    challenge: await challenge(verifier), createdAt: Date.now(),
    tabId: null, demo, consumed: false,
  };
}
/** Serialize the public authorization parameters, including the app hint for first-time registration. */
export function authorizeUrl(attempt) {
  const url = new URL(AUTHORIZE);
  const params = {
    client_id: attempt.clientId, ext_agent_host_id: attempt.hostId,
    response_type: "code", redirect_uri: attempt.redirectUri, scope: SCOPE,
    resource: RESOURCE, state: attempt.state, nonce: attempt.nonce,
    code_challenge_method: "S256", code_challenge: attempt.challenge,
  };
  if (attempt.clientId === "dynamic_agent_client") params.agent_name_hint = APP_NAME;
  url.search = new URLSearchParams(params).toString();
  return url.href;
}

// Called only for top-level navigations in the tab created by this attempt.
// Never consume another extension/app's OAuth callback.
export function inspectCallback(details, attempt, now = Date.now()) {
  if (!attempt || attempt.consumed || details.tabId !== attempt.tabId || details.type !== "main_frame") return null;
  const url = new URL(details.url);
  const expected = new URL(attempt.redirectUri);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) return null;
  if (now - attempt.createdAt > 10 * 60 * 1000) throw new PocError("attempt_expired");
  for (const key of ["state", "code", "client_id", "error"]) {
    if (url.searchParams.getAll(key).length > 1) throw new PocError("duplicate_callback_parameter");
  }
  if (url.searchParams.get("state") !== attempt.state) throw new PocError("state_mismatch");
  if (url.searchParams.has("error")) throw new PocError("authorization_denied_or_failed");
  const code = url.searchParams.get("code");
  const returnedClient = url.searchParams.get("client_id");
  const clientId = returnedClient || attempt.clientId;
  if (!code) throw new PocError("callback_missing_code");
  if (!clientId || clientId === "dynamic_agent_client") throw new PocError("callback_missing_issued_client");
  if (attempt.clientId !== "dynamic_agent_client" && returnedClient && returnedClient !== attempt.clientId) {
    throw new PocError("client_id_mismatch");
  }
  return { code, clientId };
}

/** Exchange a code using the same redirect URI and secret verifier that created its authorization. */
export function tokenBody(attempt, callback) {
  return new URLSearchParams({
    grant_type: "authorization_code", client_id: callback.clientId,
    code: callback.code, code_verifier: attempt.verifier,
    redirect_uri: attempt.redirectUri, resource: RESOURCE,
  });
}

/** Request JSON with browser-safe defaults and report failures through stage-specific codes. */
export async function requestJson(url, init = {}, stage = "request") {
  let response;
  try {
    response = await fetch(url, {
      credentials: "omit", cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(25000), ...init,
    });
  } catch { throw new PocError(`${stage}_network_or_browser_block`); }
  if (!response.ok) throw new PocError(`${stage}_http_${response.status}`);
  try { return await response.json(); }
  catch { throw new PocError(`${stage}_invalid_json`); }
}

/** Pin issuer and primary endpoints, then reject cross-origin signing-key or revocation endpoints. */
export function validateMetadata(metadata) {
  if (metadata.issuer !== AUTH_ORIGIN || metadata.token_endpoint !== TOKEN || metadata.authorization_endpoint !== AUTHORIZE) {
    throw new PocError("unexpected_oidc_metadata");
  }
  for (const key of ["jwks_uri", "revocation_endpoint"]) {
    const url = new URL(metadata[key]);
    if (url.origin !== AUTH_ORIGIN || url.username || url.password || url.hash) throw new PocError("untrusted_oidc_endpoint");
  }
  return metadata;
}

/** Verify the RS256 signature and required identity claims against Unix-second time. */
export async function verifyIdToken(jwt, jwks, expected, now = Date.now() / 1000) {
  if (typeof jwt !== "string") throw new PocError("missing_id_token");
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new PocError("malformed_id_token");
  let header, claims;
  try {
    header = JSON.parse(new TextDecoder().decode(decode64(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(decode64(parts[1])));
  } catch { throw new PocError("malformed_id_token"); }
  // Deliberately narrow PoC algorithm support; unknown algorithms fail closed.
  if (header.alg !== "RS256" || header.crit) throw new PocError("unsupported_id_token_algorithm");
  const keys = (jwks.keys || []).filter((k) => k.kid === header.kid && k.kty === "RSA" && (!k.use || k.use === "sig") && (!k.alg || k.alg === "RS256"));
  if (keys.length !== 1) throw new PocError("id_token_signing_key_not_found");
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", keys[0], algorithm, false, ["verify"]);
  const valid = await crypto.subtle.verify(algorithm, key, decode64(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!valid) throw new PocError("id_token_signature_invalid");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== AUTH_ORIGIN || !audiences.includes(expected.clientId)) throw new PocError("id_token_issuer_or_audience_invalid");
  if ((audiences.length > 1 || claims.azp) && claims.azp !== expected.clientId) throw new PocError("id_token_azp_invalid");
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= now) throw new PocError("id_token_expired");
  if (typeof claims.iat !== "number" || claims.iat > now + 60 || (claims.nbf && claims.nbf > now + 60)) throw new PocError("id_token_time_invalid");
  if (claims.nonce !== expected.nonce) throw new PocError("id_token_nonce_invalid");
  if (typeof claims.sub !== "string" || !claims.sub || (expected.subject && claims.sub !== expected.subject)) throw new PocError("id_token_identity_mismatch");
  return claims;
}

/** Collect text through EOF and require an explicit response.completed event before reporting success. */
export async function consumeResponseStream(stream, onDelta = () => {}) {
  if (!stream) throw new PocError("missing_response_stream");
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "", completed = false;
  // Join SSE data lines before parsing; DONE alone is not proof that the model response completed.
  function event(block) {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return;
    let value;
    try { value = JSON.parse(data); } catch { throw new PocError("invalid_sse_json"); }
    if (["response.failed", "response.incomplete", "error"].includes(value.type)) throw new PocError(value.type.replaceAll(".", "_"));
    if (value.type === "response.output_text.delta" && typeof value.delta === "string") onDelta(value.delta);
    if (value.type === "response.completed") completed = true;
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        event(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
      }
      if (done) break;
    }
    if (buffer.trim()) event(buffer);
    if (!completed) throw new PocError("stream_ended_without_response_completed");
    return { completed: true };
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
