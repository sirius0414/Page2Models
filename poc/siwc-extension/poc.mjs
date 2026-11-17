/** Wires the experimental authorization page to browser callbacks, one inference request, and redacted logs. */

import { AUTH_ORIGIN, RESOURCE, TOKEN, PocError, makeAttempt, authorizeUrl, inspectCallback, tokenBody, requestJson, validateMetadata, verifyIdToken, consumeResponseStream } from "./core.mjs";

const $ = (id) => document.getElementById(id);
const records = [];
// Attempts, credentials, and request controllers belong to this page and are never serialized.
let pending = null, session = null, metadata = null, busy = false, controller = null;
let expiryTimer = null;

/** Render only structured stage results that are also safe to include in the exported report. */
function log(stage, result, detail = "") {
  records.push({ at: new Date().toISOString(), stage, result, detail });
  $("log").textContent = records.map((r) => `${r.at} | ${r.stage} | ${r.result}${r.detail ? ` | ${r.detail}` : ""}`).join("\n");
}
/** Collapse unexpected failures to a generic code before sending them to the visible log. */
function report(stage, error) {
  // Never log raw fetch errors, server response bodies, JWTs or callback URLs.
  log(stage, "FAIL", error instanceof PocError ? error.code : "unexpected_error_redacted");
}
/** Gate controls on the current attempt/session so interactive steps cannot overlap. */
function render() {
  for (const id of ["callback-test", "preflight", "login"]) $(id).disabled = busy || !!pending || !!session;
  $("cancel").disabled = !pending;
  $("infer").disabled = busy || !session?.validated || !$("model").value;
  $("model").disabled = busy || !session?.validated;
  $("revoke").disabled = busy || !session;
}
/** Discover and validate trusted endpoints before using them for keys or token revocation. */
async function oidc() {
  metadata = validateMetadata(await requestJson(`${AUTH_ORIGIN}/.well-known/openid-configuration`, {}, "oidc"));
  return metadata;
}
/** Close the temporary tab created by this experimental flow, tolerating an already-closed tab. */
async function closeAuthTab(attempt) {
  if (attempt?.tabId != null) await chrome.tabs.remove(attempt.tabId).catch(() => {});
}
/** Clear pending callback state and its deadline before closing the temporary authorization tab. */
async function cancelAttempt(reason) {
  const attempt = pending;
  pending = null;
  clearTimeout(expiryTimer);
  await closeAuthTab(attempt);
  log("authorization", "STOP", reason);
  render();
}
/** Attempt remote refresh-token revocation and always clear the local session afterward. */
async function revoke() {
  if (!session) return;
  const current = session;
  try {
    if (!current.tokens.refresh_token) throw new PocError("no_refresh_token_revoke_in_chatgpt_settings");
    metadata ||= await oidc();
    const response = await fetch(metadata.revocation_endpoint, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: current.tokens.refresh_token, token_type_hint: "refresh_token", client_id: current.clientId }),
      credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(25000),
    });
    if (response.status !== 200) throw new PocError(`revocation_http_${response.status}`);
    log("revocation", "PASS", "remote_session_revoked");
  } catch (error) {
    report("revocation", error);
    log("revocation", "ACTION", "Remote revocation unconfirmed. Disconnect this app in ChatGPT Settings.");
  } finally {
    session = null;
    $("account").textContent = "本地凭据已清除；重新测试需要重新授权。";
    $("model").replaceChildren();
    render();
  }
}

/** Exchange and verify credentials, persist registration metadata, then load visible account models. */
async function completeAuthorization(attempt, callback) {
  busy = true; render();
  try {
    const tokens = await requestJson(TOKEN, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenBody(attempt, callback),
    }, "token_exchange");
    // Keep the new tokens available for cleanup, but block inference until identity and scope checks pass.
    session = { tokens, clientId: callback.clientId, validated: false };
    log("token_exchange", "PASS", "HTTP_200");
    if (!tokens.access_token || tokens.token_type?.toLowerCase() !== "bearer") throw new PocError("unexpected_token_response");
    metadata ||= await oidc();
    const jwks = await requestJson(metadata.jwks_uri, {}, "jwks");
    const claims = await verifyIdToken(tokens.id_token, jwks, { clientId: callback.clientId, nonce: attempt.nonce, subject: attempt.subject });
    log("id_token", "PASS", "signature_issuer_audience_expiry_nonce_identity_valid");
    // Non-secret registration only. Tokens, PKCE and callback data never enter storage.
    await chrome.storage.local.set({ registration: { clientId: callback.clientId, subject: claims.sub } });
    const scopes = new Set((tokens.scope || "").split(/\s+/));
    if (!scopes.has("chatgpt.tokens.use.direct") || !scopes.has("resource.invoke")) throw new PocError("subscription_scope_not_granted");
    log("subscription_scope", "PASS", "chatgpt.tokens.use.direct");
    session.validated = true;
    $("account").textContent = "账户身份与订阅权限已验证；令牌仅保留在当前页面内存。";
    const catalog = await requestJson(`${RESOURCE}/models`, { headers: { Authorization: `Bearer ${tokens.access_token}` } }, "models");
    const models = catalog.models?.filter((model) => model.visibility === "list" && typeof model.slug === "string");
    if (!models?.length) throw new PocError("no_visible_subscription_models");
    $("model").replaceChildren(...models.map((model) => new Option(model.display_name || model.slug, model.slug)));
    log("models", "PASS", `visible_count_${models.length}`);
  } catch (error) {
    report("authorization_pipeline", error);
    if (session) await revoke();
  } finally { busy = false; render(); }
}

// Registered before opening an auth tab. Observes rather than blocks/redirects.
chrome.webRequest.onBeforeRequest.addListener((details) => {
  const attempt = pending;
  let callback;
  try { callback = inspectCallback(details, attempt); }
  catch (error) {
    report("callback_validation", error);
    if (error.code === "authorization_denied_or_failed" || error.code === "attempt_expired") void cancelAttempt(error.code);
    return;
  }
  if (!callback) return;
  attempt.consumed = true;
  pending = null;
  clearTimeout(expiryTimer);
  log(attempt.demo ? "simulated_callback" : "oauth_callback", "PASS", "observed_before_tcp_connection");
  void closeAuthTab(attempt);
  if (attempt.demo) { render(); return; }
  void completeAuthorization(attempt, callback);
}, { urls: ["http://127.0.0.1/*"], types: ["main_frame"] });

/** Start either a synthetic browser callback probe or a real authorization attempt. */
async function begin(demo) {
  let startedAttempt;
  busy = true; render();
  try {
    const stored = await chrome.storage.local.get(["hostId", "registration"]);
    const hostId = stored.hostId || `urn:uuid:${crypto.randomUUID()}`;
    if (!stored.hostId) await chrome.storage.local.set({ hostId });
    pending = await makeAttempt(hostId, demo ? null : stored.registration, demo);
    startedAttempt = pending;
    const tab = await chrome.tabs.create({ url: "about:blank", active: !demo });
    pending.tabId = tab.id;
    expiryTimer = setTimeout(() => void cancelAttempt("timeout"), demo ? 15000 : 600000);
    let target;
    // Demo navigation tests webRequest capture only; its synthetic code is never exchanged for tokens.
    if (demo) {
      const url = new URL(pending.redirectUri);
      url.search = new URLSearchParams({ state: pending.state, code: "poc-synthetic-code", client_id: "poc-synthetic-client" }).toString();
      target = url.href;
    } else {
      target = authorizeUrl(pending);
    }
    log(demo ? "simulated_callback" : "authorization", "WAIT", demo ? "synthetic_navigation_no_token_exchange" : "complete_login_and_consent_in_openai_tab");
    await chrome.tabs.update(tab.id, { url: target });
  } catch (error) {
    report("start", error);
    await cancelAttempt("start_failed");
  } finally {
    // A very fast callback may already have started the token exchange.
    if (!startedAttempt?.consumed || startedAttempt.demo) busy = false;
    render();
  }
}

// Button handlers share the same state renderer so each stage exposes only its available actions.
$("callback-test").addEventListener("click", () => void begin(true));
$("login").addEventListener("click", () => void begin(false));
$("cancel").addEventListener("click", () => void cancelAttempt("user_cancelled"));
// Preflight verifies discovery and public-key reachability without creating an authenticated session.
$("preflight").addEventListener("click", async () => {
  busy = true; render();
  try {
    await oidc();
    log("oidc_discovery", "PASS", "official_endpoints_validated");
    const jwks = await requestJson(metadata.jwks_uri, {}, "jwks");
    if (!jwks.keys?.length) throw new PocError("empty_jwks");
    log("jwks_fetch", "PASS", "public_signing_keys_accessible");
  } catch (error) { report("preflight", error); }
  finally { busy = false; render(); }
});
$("revoke").addEventListener("click", async () => {
  busy = true; render(); await revoke(); busy = false; render();
});
// A single bounded request proves subscription inference; the terminal event determines success.
$("infer").addEventListener("click", async () => {
  if (!session?.validated) return;
  busy = true; render(); $("output").textContent = "";
  controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  try {
    const response = await fetch(`${RESOURCE}/responses`, {
      method: "POST", credentials: "omit", cache: "no-store", redirect: "error", signal: controller.signal,
      headers: { Authorization: `Bearer ${session.tokens.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: $("model").value, input: [{ role: "user", content: "Reply with exactly POC_OK and nothing else." }], store: false, stream: true }),
    });
    if (!response.ok) throw new PocError(`responses_http_${response.status}`);
    log("responses_http", "PASS", `HTTP_${response.status}_not_yet_complete`);
    await consumeResponseStream(response.body, (delta) => { $("output").textContent += delta; });
    log("subscription_inference", "PASS", "response.completed");
  } catch (error) { report("subscription_inference", error); }
  finally {
    clearTimeout(timeout); controller = null;
    if ($("auto-revoke").checked) await revoke();
    busy = false; render();
  }
});
// Export the redacted stage records, then release the temporary download URL.
$("export").addEventListener("click", () => {
  const report = { version: "0.1.0", officialSupport: "not_established_for_browser_only_flow", records };
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url; link.download = "siwc-poc-redacted-results.json"; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
// Warn before navigation discards a live attempt or the page-owned credential session.
window.addEventListener("beforeunload", (event) => {
  if (session || pending) { event.preventDefault(); event.returnValue = ""; }
});
log("poc", "READY", "browser_only_no_runtime_no_api_key");
render();
