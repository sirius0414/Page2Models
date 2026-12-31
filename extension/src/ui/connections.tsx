/** Connection settings separate durable configuration from privately stored credentials. */
import React, { useEffect, useRef, useState } from "react";
import { API_PROTOCOLS, apiRoute, type ApiProtocol, ConnectionStore, createConnectionRevision, credentials,
  isHttpIpv6Loopback, isLegacyAccountConnection, isReadOnlyConnection, normalizeApiKey, normalizeBaseUrl, type ConnectionRevision } from "../providers/connections";
import { fetchModelIds, ModelListError } from "../providers/model-list";
import { TEST_PROMPT, testConnection, type TestTarget } from "../providers/connection-test";
import { ProtocolError } from "../auth/protocol";
import { permissionPattern } from "../pages/policy";
import { Icon } from "./icon";

export const connectionStore = new ConnectionStore();
// Internal navigation preserves forms while the execution page stays mounted.
type ConnectionScreen = { type: "list" } | { type: "form" } | { type: "detail"; id: string };
type FormErrors = Partial<Record<"label" | "baseUrl" | "modelId" | "key", string>>;
const presets = [
  { id: "openai", name: "OpenAI", protocol: "responses", baseUrl: "https://api.openai.com/v1" },
  { id: "anthropic", name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com/v1" },
  { id: "gemini", name: "Google Gemini", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
  { id: "deepseek", name: "DeepSeek", protocol: "chat-completions", baseUrl: "https://api.deepseek.com" },
] as const;
type TestFeedback = { state: "pending" | "passed" | "failed"; message: string };
/** Never display a provider error body, request headers or the test response. */
function testFailure(cause: unknown) {
  if (!(cause instanceof ProtocolError)) return "Could not start the test. Check browser permissions.";
  if (cause.status === 401 || cause.status === 403) return "Access denied. Check your API key and model permissions.";
  if (cause.status === 402 || cause.status === 429) return "Check your provider’s billing or rate limits before testing again.";
  if (cause.status && cause.status >= 500) return "The provider is unavailable. Try again later.";
  if (cause.status) return `The provider returned HTTP ${cause.status}. Check the base URL, protocol and model ID.`;
  if (cause.code === "responses_network_or_timeout") return "Could not reach the provider. Check the base URL and network.";
  if (cause.code === "test_refused") return "The provider received the request but declined the test prompt.";
  return "No complete text reply. Check the protocol and model. Some models need more than the test’s 128 output tokens.";
}
const emptyLookup = { ids: [] as string[], loading: false, manual: false, message: "" };
const lookupErrors = {
  authentication: "The provider denied access to the model list. Check the API key and its permissions.",
  unsupported: "This provider does not offer a compatible model list.",
  failed: "Could not load models. Check the base URL and network.",
};
const protocolLabel = (protocol: ApiProtocol) => ({
  responses: "Responses API", "chat-completions": "Chat Completions", anthropic: "Anthropic Messages", gemini: "Gemini API",
})[protocol];
const examples: Record<ApiProtocol, string> = {
  responses: "https://api.example.com/v1", "chat-completions": "https://api.example.com/v1",
  anthropic: "https://api.anthropic.com/v1", gemini: "https://generativelanguage.googleapis.com/v1beta",
};
function routePreview(protocol: ApiProtocol, modelId: string, stream: boolean) {
  try { return apiRoute(protocol, modelId.trim(), stream); }
  catch { return "/models/{model ID}" + (stream ? ":streamGenerateContent?alt=sse" : ":generateContent"); }
}
const ipv6Hint = "For local HTTP, use http://127.0.0.1 or http://localhost. The extension’s content security policy does not support IPv6 literals.";

function connectionStatus(connection: ConnectionRevision): string {
  if (connection.deleted) return "Deleted";
  if (isReadOnlyConnection(connection)) return "History only";
  if (!credentials.has(connection.id)) return "Key required";
  return "Key set";
}

function keyError(value: string): string | undefined {
  try { normalizeApiKey(value); }
  catch { return "Enter a valid key within the length limit, without line breaks."; }
}
function modelError(protocol: ApiProtocol, id: string): string | undefined {
  if (!id.trim() || id.length > 200) return "Enter a supported model ID of up to 200 characters.";
  try { apiRoute(protocol, id.trim()); }
  catch { return "Enter a Gemini model ID, such as gemini-2.5-flash."; }
}
/** Host permission alone is too broad for key reuse. Match the full API root, including port and path. */
function canReuseKey(source: ConnectionRevision, baseUrl: string): boolean {
  if (source.deleted || isReadOnlyConnection(source) || !credentials.has(source.id)) return false;
  try { return normalizeBaseUrl(baseUrl) === source.baseUrl; }
  catch { return false; }
}
function serviceErrors(baseUrl: string, key: string): FormErrors {
  const errors: FormErrors = {};
  try {
    if (isHttpIpv6Loopback(new URL(baseUrl))) errors.baseUrl = ipv6Hint;
    else normalizeBaseUrl(baseUrl);
  } catch { errors.baseUrl = "Enter an HTTPS base URL without credentials, a query or a fragment. For local HTTP, use localhost or 127.0.0.1."; }
  const credentialError = keyError(key);
  if (credentialError) errors.key = credentialError;
  return errors;
}
/** Request host access directly from the lookup, test, save or restore gesture. */
function requestApiAccess(baseUrl: string): Promise<boolean> {
  if (typeof chrome === "undefined" || !chrome.permissions?.request) return Promise.reject(new Error("extension_required"));
  return chrome.permissions.request({ origins: [permissionPattern(new URL(baseUrl).origin)] });
}
/** Decorative provider marker; adjacent text supplies the accessible label. */
function ProviderIcon() {
  return <span className="connection-type-icon"><Icon name="connection" /></span>;
}

/** Manage new-session defaults, immutable API configurations, and restoration of existing keys. */
export function ConnectionsSettings({ connections, selected, busy, onSelect, onSaved, onNotice, currentConnectionId, focusConnection }: {
  connections: ConnectionRevision[]; selected: string; busy: boolean;
  onSelect: (id: string) => void; onSaved: (connection?: ConnectionRevision) => Promise<void>; onNotice: (text: string) => void;
  currentConnectionId?: string; focusConnection?: { id: string; request: number; create?: boolean };
}) {
  const retentionHint = "Keys last for this browser session by default. To keep them, select “Remember this device” in connection settings.";
  const [screen, setScreen] = useState<ConnectionScreen>({ type: "list" });
  const [query, setQuery] = useState("");
  const [formSource, setFormSource] = useState<ConnectionRevision>();
  const [preset, setPreset] = useState<typeof presets[number]>();
  const [label, setLabel] = useState("");
  const [protocol, setProtocol] = useState<ApiProtocol>("responses");
  const [baseUrl, setBaseUrl] = useState("");
  const [modelId, setModelId] = useState("");
  const [lookup, setLookup] = useState(emptyLookup);
  const lookupRequest = useRef<AbortController | null>(null);
  const testRequest = useRef<AbortController | null>(null);
  const [feedback, setFeedback] = useState<TestFeedback>();
  const testing = feedback?.state === "pending";
  const showModelList = lookup.ids.length > 0 && !lookup.manual;
  const [key, setKey] = useState("");
  const reuseKey = !key && formSource && protocol === formSource.protocol && canReuseKey(formSource, baseUrl);
  const keyHint = reuseKey ? "Loading models, testing and saving will reuse the key for this API base URL."
    : formSource && !key ? "Enter the key for this base URL." : retentionHint;
  // Resolve the secret only on a user action. The password field holds typed text only.
  const formKey = () => reuseKey ? credentials.get(formSource.id) ?? "" : key;
  const [restoreKey, setRestoreKey] = useState("");
  const [stream, setStream] = useState(true);
  const [toolsEnabled, setToolsEnabled] = useState(false);
  const [makeDefault, setMakeDefault] = useState(true);
  const [operation, setOperation] = useState<"permission" | "save" | "clear">();
  const saving = !!operation;
  const saveLabel = operation === "permission" ? "Waiting for permission…" : operation === "save" ? "Saving…" : "";
  const [error, setError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FormErrors>({});
  const titleRef = useRef<HTMLHeadingElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const previousScreen = useRef<ConnectionScreen["type"]>("list");
  const disabled = busy || saving;
  // Keep deleted bindings visible when the active conversation or default choice still refers to them.
  const available = connections
    .filter(item => !item.deleted || item.id === currentConnectionId || item.id === selected)
    .sort((a, b) => Number(b.id === selected) - Number(a.id === selected));
  const current = screen.type === "detail" ? connections.find(item => item.id === screen.id) : undefined;
  const readOnly = current && isReadOnlyConnection(current);
  const missingId = [currentConnectionId, selected].find(id => id && !isLegacyAccountConnection(id) && !connections.some(item => item.id === id));
  const search = query.trim().toLocaleLowerCase();
  const filtered = available.filter(item => [item.label, item.modelId, item.baseUrl, protocolLabel(item.protocol)].join(" ").toLocaleLowerCase().includes(search));

  // The settings panel stays mounted when hidden or when another window takes ownership.
  useEffect(() => {
    if (busy && lookupRequest.current) resetLookup();
    if (busy) resetTest();
    return () => { lookupRequest.current?.abort(); testRequest.current?.abort(); };
  }, [busy]);
  // The request counter lets repeated recovery links reopen the same connection detail.
  useEffect(() => {
    if (focusConnection) {
      if (focusConnection.create) return openForm();
      const id = focusConnection.id;
      navigate(id && !isLegacyAccountConnection(id) ? { type: "detail", id } : { type: "list" });
    }
  }, [focusConnection?.id, focusConnection?.request, focusConnection?.create]);
  // Move focus into a detail/form or back to the list action after internal navigation.
  useEffect(() => {
    if (screen.type !== "list") titleRef.current?.focus();
    else if (previousScreen.current !== "list") addButtonRef.current?.focus();
    previousScreen.current = screen.type;
  }, [screen]);

  /** Clear transient errors and restoration secrets when moving between screens. */
  function navigate(next: ConnectionScreen) {
    resetLookup(); resetTest();
    setScreen(next); setError(""); setFieldErrors({}); setRestoreKey("");
  }
  function resetLookup() {
    lookupRequest.current?.abort();
    lookupRequest.current = null;
    setLookup(emptyLookup);
  }
  function resetTest() {
    testRequest.current?.abort();
    testRequest.current = null;
    setFeedback(undefined);
  }
  function changeServiceField(field: "baseUrl" | "key", value: string) {
    if (showModelList && lookup.ids.includes(modelId)) setModelId("");
    resetLookup(); resetTest();
    if (field === "baseUrl") {
      // A typed key must not silently follow edits to an API host, port or path.
      if (key && baseUrl.trim().replace(/\/+$/, "") !== value.trim().replace(/\/+$/, "")) setKey("");
      setBaseUrl(value);
      setFieldErrors(({ baseUrl: _, key: __, ...rest }) => rest);
    } else {
      setKey(value);
      setFieldErrors(({ key: _, ...rest }) => rest);
    }
  }
  function changeProvider(next: ApiProtocol, provider?: typeof presets[number]) {
    resetLookup(); resetTest();
    if (!label.trim() || label === preset?.name) setLabel(provider?.name ?? "");
    setPreset(provider);
    setProtocol(next);
    setStream(true); setToolsEnabled(false);
    setKey("");
    setModelId("");
    setBaseUrl(provider?.baseUrl ?? "");
    setFieldErrors({});
    setError("");
  }
  function changeModel(value: string) {
    resetTest();
    setModelId(value);
    if (fieldErrors.modelId) setFieldErrors(({ modelId: _, ...rest }) => rest);
  }
  async function loadModels() {
    if (disabled || lookupRequest.current || testRequest.current) return;
    const apiKey = formKey();
    const errors = serviceErrors(baseUrl, apiKey);
    setFieldErrors(errors); setError("");
    if (Object.keys(errors).length) return;
    const request = new AbortController();
    lookupRequest.current = request;
    setLookup(previous => ({ ...previous, loading: true, message: "Waiting for permission…" }));
    let timeout: AbortSignal | undefined;
    try {
      const granted = await requestApiAccess(baseUrl);
      if (request.signal.aborted) return;
      if (!granted) {
        setLookup({ ...emptyLookup, message: "Access to the API endpoint was denied. Retry or enter the model ID manually." });
        return;
      }
      setLookup(previous => ({ ...previous, message: "" }));
      timeout = AbortSignal.timeout(15_000);
      const ids = await fetchModelIds(baseUrl, apiKey, AbortSignal.any([request.signal, timeout]), fetch, protocol);
      if (request.signal.aborted) return;
      setLookup({ ...emptyLookup, ids, message: ids.length ? "" : "The provider returned no models. Enter a model ID manually." });
    } catch (cause) {
      if (request.signal.aborted) return;
      const reason = timeout?.aborted ? "Loading models timed out." : lookupErrors[cause instanceof ModelListError ? cause.code : "failed"];
      setLookup({ ...emptyLookup, message: reason + " You can also enter a model ID manually." });
    } finally {
      if (lookupRequest.current === request) lookupRequest.current = null;
    }
  }
  async function runTest(target: TestTarget) {
    if (disabled || lookupRequest.current || testRequest.current) return;
    const apiKey = current ? credentials.get(current.id) ?? "" : formKey();
    const errors = serviceErrors(target.baseUrl, apiKey);
    const invalidModel = modelError(target.protocol, target.modelId);
    if (invalidModel) errors.modelId = invalidModel;
    if (Object.keys(errors).length) {
      if (!current) setFieldErrors(errors);
      setFeedback({ state: "failed", message: "Check the URL, key and model before testing." });
      return;
    }
    const request = new AbortController();
    testRequest.current = request;
    setFeedback({ state: "pending", message: "Waiting for permission…" });
    let timeout: AbortSignal | undefined;
    try {
      const granted = await requestApiAccess(target.baseUrl);
      if (request.signal.aborted) return;
      if (!granted) {
        setFeedback({ state: "failed", message: "Access denied. No test request was sent." });
        return;
      }
      setFeedback({ state: "pending", message: "Waiting for a reply…" });
      timeout = AbortSignal.timeout(30_000);
      await testConnection(target, apiKey, AbortSignal.any([request.signal, timeout]));
      if (!request.signal.aborted) setFeedback({ state: "passed", message: "Connection works. The model sent a text reply." });
    } catch (cause) {
      if (request.signal.aborted) return;
      setFeedback({ state: "failed", message: timeout?.aborted ? "The test timed out. The provider may still charge for it." : testFailure(cause) });
    } finally {
      if (testRequest.current === request) testRequest.current = null;
    }
  }
  function testControl(target: TestTarget, hasKey: boolean) {
    let host;
    try { host = new URL(normalizeBaseUrl(target.baseUrl)).host; } catch { /* Incomplete custom URL. */ }
    return <div className="connection-test">
      <button className="compact-button" type="button" aria-describedby="api-test-hint" aria-busy={testing}
        disabled={!testing && (disabled || lookup.loading || !host || !hasKey || !target.modelId.trim())}
        onClick={() => testing ? resetTest() : void runTest(target)}>{testing ? "Stop test" : "Test connection"}</button>
      <p id="api-test-hint" className="hint">Sends “{TEST_PROMPT}” once to {host || "the provider"} with your key. No pages or chat history. Fees may apply.</p>
      {feedback && <p className="hint" data-result={feedback.state} role="status">{feedback.message}</p>}
    </div>;
  }
  /** Prepare a new revision or copy while retaining an unfinished draft for the same source. */
  function openForm(source?: ConnectionRevision) {
    // Keep a draft when returning to the same form; copying another connection starts a separate form.
    if (source?.id !== formSource?.id) {
      setPreset(undefined);
      setFormSource(source); setLabel(source ? `${source.label} (copy)`.slice(0, 100) : "");
      setStream(source?.stream !== false);
      setProtocol(source?.protocol ?? "responses"); setBaseUrl(source?.baseUrl ?? ""); setKey("");
      setModelId(source?.modelId ?? ""); setToolsEnabled(source?.protocol === "responses" && source.toolsEnabled); setMakeDefault(true);
    }
    navigate({ type: "form" });
  }
  /** Validate, obtain host access, persist configuration, and save the key using the selected retention policy. */
  function saveConnection(event: React.FormEvent) {
    event.preventDefault();
    if (disabled || testRequest.current) return;
    const apiKey = formKey();
    const errors = serviceErrors(baseUrl, apiKey);
    if (!label.trim() || label.length > 100) errors.label = "Enter a connection name of up to 100 characters.";
    const invalidModel = modelError(protocol, modelId);
    if (invalidModel) errors.modelId = invalidModel;
    setFieldErrors(errors); setError("");
    if (Object.keys(errors).length) return;
    let revision: ConnectionRevision;
    try { revision = createConnectionRevision({ label: label.trim(), protocol, baseUrl: baseUrl.trim(), modelId: modelId.trim(), stream, toolsEnabled }); }
    catch { setError("Check the connection name, URL and model."); return; }
    if (lookupRequest.current) resetLookup();
    // Request in the submit gesture, before asynchronous work.
    const permission = requestApiAccess(revision.baseUrl);
    setOperation("permission");
    void permission.then(async granted => {
      if (!granted) { setError("Access to the API endpoint was denied. The connection was not saved."); return; }
      setOperation("save");
      // Persist the non-secret revision first; its new ID leaves historical bindings intact.
      await connectionStore.save(revision);
      await credentials.save(revision.id, apiKey.trim());
      await onSaved(revision);
      if (makeDefault) onSelect(revision.id);
      setPreset(undefined);
      setLabel(""); setBaseUrl(""); setModelId(""); setKey(""); setStream(true); setProtocol("responses"); setToolsEnabled(false); setFormSource(undefined); setMakeDefault(true);
      navigate({ type: "detail", id: revision.id });
      onNotice(makeDefault ? "Set as the default for new chats. Existing chats keep their original model." : "Connection saved. The default for new chats is unchanged.");
    }).catch(() => setError("Could not save the connection or get access. Check extension permissions and storage, then try again."))
      .finally(() => setOperation(undefined));
  }
  /** Replenish a revision's key and host permission without replacing its identity. */
  function restoreCredentials(event: React.FormEvent) {
    event.preventDefault();
    if (!current || current.deleted || readOnly || disabled) return;
    resetTest();
    const credentialError = keyError(restoreKey);
    if (credentialError) { setError(credentialError); return; }
    setError("");
    const permission = requestApiAccess(current.baseUrl);
    setOperation("permission");
    void permission.then(async granted => {
      if (!granted) { setError("Access to the original endpoint was denied. The connection still needs to be restored."); return; }
      setOperation("save");
      await credentials.save(current.id, restoreKey.trim()); setRestoreKey(""); await onSaved();
      onNotice("Key and permissions updated. Existing chats keep their connection.");
    }).catch(() => setError("Could not restore the key or access. Check browser permissions and try again."))
      .finally(() => setOperation(undefined));
  }
  /** Distinguish the next-conversation default from the current conversation binding. */
  function flags(id: string) {
    return <>{selected === id && <span className="connection-tag default">Default</span>}{currentConnectionId === id && <span className="connection-tag">Current chat</span>}</>;
  }
  /** Offer default changes only for available connections; historical bindings are unaffected. */
  function defaultAction(id: string, unavailable = false) {
    return <button className={selected === id ? "compact-button" : "compact-button primary"} disabled={disabled || unavailable || selected === id} onClick={() => { onSelect(id); onNotice("Default updated for new chats. This chat keeps its original connection."); }}>{selected === id ? "Default for new chats" : "Make default"}</button>;
  }

  return <section className="connections-manager" data-screen={screen.type} aria-label="Manage models and connections" onKeyDown={event => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (screen.type === "list" && query) {
      event.preventDefault(); event.stopPropagation(); setQuery("");
      event.currentTarget.querySelector<HTMLInputElement>("#connection-search")?.focus();
    } else if (screen.type !== "list") {
      event.preventDefault(); event.stopPropagation();
      if (!saving) navigate(screen.type === "form" && formSource ? { type: "detail", id: formSource.id } : { type: "list" });
    }
  }}>
    {screen.type === "list" ? <>
      <div className="connections-toolbar"><p className="connections-count">{available.length} {available.length === 1 ? "connection" : "connections"}</p><button ref={addButtonRef} className="compact-button primary" disabled={disabled} onClick={() => openForm()}><Icon name="plus" />Add connection</button></div>
      {available.length > 3 && <div className="connection-search"><label className="sr-only" htmlFor="connection-search">Search connections, models or URLs</label><input id="connection-search" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search connections, models or URLs" /></div>}
      <div className="connection-list">
        {filtered.map(item => <button key={item.id} className="connection-list-item" onClick={() => navigate({ type: "detail", id: item.id })} aria-label={`View connection details for ${item.label}`}>
          <ProviderIcon /><span className="connection-list-copy"><span className="connection-list-title">{item.label}<span className="connection-kind">API</span></span><span className="connection-list-model">{item.modelId}</span><span className="connection-list-endpoint">{new URL(item.baseUrl).host} · {protocolLabel(item.protocol)}</span><span className="connection-list-footer"><span className="connection-state"><i aria-hidden="true" />{connectionStatus(item)}</span>{flags(item.id)}</span></span><span className="connection-chevron" aria-hidden="true"><Icon name="next" /></span>
        </button>)}
        {!filtered.length && <div className="connection-empty"><p>{query ? "No matching connections" : "No API connections yet"}</p><span>{query ? "Try a different name, model or URL." : "Choose a provider and add your API key to get started."}</span>{!query && <button className="text-button" disabled={disabled} onClick={() => openForm()}>Add API connection</button>}</div>}
      </div>
      {missingId && <div className="connection-local-error" role="status">{missingId === currentConnectionId ? "This chat’s connection is missing." : "The default connection is missing."} New connections leave existing chats unchanged.</div>}
      <p className="hint connection-footnote">New chats use the default connection. Existing chats keep their original connection and model.</p>
    </> : <>
      <button className="text-button connection-back" disabled={saving} onClick={() => navigate({ type: "list" })}><Icon name="back" />All connections</button>
      {screen.type === "detail" && (current ? <>
        <div className="connection-detail-heading"><ProviderIcon /><div><h2 ref={titleRef} tabIndex={-1} className="connection-page-title">{current.label}</h2><span className="connection-state"><i aria-hidden="true" />{connectionStatus(current)}</span></div></div>
        <div className="connection-detail-flags">{flags(current.id)}</div>
        <dl className="connection-facts"><div><dt>Protocol</dt><dd>{protocolLabel(current.protocol)}</dd></div><div><dt>Model</dt><dd>{current.modelId}</dd></div><div><dt>Output</dt><dd>{current.stream === false ? "Full JSON" : "Streaming"}</dd></div><div><dt>API base URL</dt><dd>{current.baseUrl}</dd></div><div><dt>Modes</dt><dd>{readOnly ? "History only" : current.toolsEnabled ? "Fast and Think" : "Fast only"}</dd></div></dl>
        {!current.deleted && !readOnly && credentials.has(current.id) && !restoreKey && testControl(current, true)}
        {!current.deleted && !readOnly ? <form className="settings-card connection-credential-form" onSubmit={restoreCredentials}>
          <h3>{credentials.has(current.id) ? "Update key" : "Restore API key"}</h3>
          <label htmlFor="restore-api-key">API key</label><input id="restore-api-key" type="password" autoComplete="off" value={restoreKey} onChange={event => { resetTest(); setRestoreKey(event.target.value); }} disabled={disabled} aria-describedby="restore-key-hint" />
          <p className="hint" id="restore-key-hint">{retentionHint}</p>
          {error && <p className="connection-local-error" role="alert">{error}</p>}
          <button className="compact-button" type="submit" aria-busy={!!saveLabel} disabled={disabled || !restoreKey.trim()}>{saveLabel || "Save key and restore access"}</button>
        </form> : <p className="connection-local-error">This connection is read-only. {isHttpIpv6Loopback(new URL(current.baseUrl)) ? ipv6Hint : "Save a copy as a new connection, then start a chat."}</p>}
        {credentials.has(current.id) && <button className="text-button" aria-busy={operation === "clear"} disabled={disabled} onClick={() => {
          resetTest(); setOperation("clear"); setError("");
          void credentials.remove(current.id).then(async () => { await onSaved(); onNotice("Key cleared. Connection settings and history are unchanged."); })
            .catch(() => setError("Could not clear the key. Check browser storage and try again.")).finally(() => setOperation(undefined));
        }}>{operation === "clear" ? "Clearing…" : "Clear API key"}</button>}
        <div className="connection-detail-actions">{defaultAction(current.id, !!current.deleted || readOnly)}<button className="compact-button" disabled={disabled} onClick={() => openForm(current)}>Edit as copy</button></div>
        <p className="hint">Changes are saved as a new connection. The original and its chats stay intact.</p>
      </> : <><h2 ref={titleRef} tabIndex={-1} className="connection-page-title">Missing connection</h2><p className="hint">This device has no record of the original connection. New connections apply to new chats only.</p></>)}
      {screen.type === "form" && <form className="settings-card connection-editor" onSubmit={saveConnection} noValidate>
        <h2 ref={titleRef} tabIndex={-1} className="connection-page-title">{formSource ? "Edit as copy" : "Add API connection"}</h2>
        <p className="connection-page-description">{formSource ? "Existing chats keep the original connection and model." : "When you send a question, your provider receives the selected content, full page URLs and relevant chat history."}</p>
        <label htmlFor="api-provider">Provider</label>
        <select id="api-provider" value={preset?.id ?? "custom"} disabled={disabled} onChange={event => {
          const provider = presets.find(item => item.id === event.target.value);
          changeProvider(provider?.protocol ?? "responses", provider);
        }}>
          <option value="custom">Custom API</option>
          {presets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        {preset && <p className="hint endpoint-preview">{protocolLabel(protocol)} · {baseUrl}</p>}
        <label htmlFor="api-label">Connection name</label><input id="api-label" value={label} onChange={event => setLabel(event.target.value)} placeholder="My model provider" disabled={disabled} maxLength={100} aria-invalid={!!fieldErrors.label} aria-describedby={fieldErrors.label ? "api-label-error" : undefined} />
        {fieldErrors.label && <p id="api-label-error" className="connection-field-error">{fieldErrors.label}</p>}
        {!preset && <>
          <label htmlFor="api-protocol">API protocol</label>
          <select id="api-protocol" value={protocol} disabled={disabled} onChange={event => changeProvider(event.target.value as ApiProtocol)}>
            {API_PROTOCOLS.map(item => <option key={item} value={item}>{protocolLabel(item)}</option>)}
          </select>
          <label htmlFor="api-base">API base URL</label><input id="api-base" type="url" value={baseUrl} onChange={event => changeServiceField("baseUrl", event.target.value)} placeholder={examples[protocol]} disabled={disabled} aria-invalid={!!fieldErrors.baseUrl} aria-describedby={fieldErrors.baseUrl ? "api-base-error" : "api-base-hint"} />
          {fieldErrors.baseUrl ? <p id="api-base-error" className="connection-field-error">{fieldErrors.baseUrl}</p> : <p id="api-base-hint" className="hint">Include the required path, such as {protocol === "gemini" ? "/v1beta" : "/v1"}.</p>}
        </>}
        {protocol !== "responses" && <p className="hint">Fast only. Think and web search require a Responses connection.</p>}
        <label htmlFor="api-key">API key</label><input id="api-key" type="password" autoComplete="off" value={key} placeholder={reuseKey ? "Leave blank to reuse your key" : "Enter your API key"} onChange={event => changeServiceField("key", event.target.value)} disabled={disabled} aria-invalid={!!fieldErrors.key} aria-describedby={fieldErrors.key ? "api-key-error" : "api-key-hint"} />
        {fieldErrors.key ? <p id="api-key-error" className="connection-field-error">{fieldErrors.key}</p> : <p id="api-key-hint" className="hint">{keyHint}</p>}
        <div className="connection-model-heading">
          <label htmlFor="api-model">Model ID</label>
          <button className="text-button" type="button" aria-busy={lookup.loading} disabled={disabled || testing || lookup.loading || !baseUrl.trim() || (!reuseKey && !key.trim())} onClick={() => void loadModels()}>
            {lookup.loading ? "Loading…" : lookup.ids.length ? "Refresh models" : "Load models"}
          </button>
        </div>
        {showModelList ? <select id="api-model" value={modelId} onChange={event => changeModel(event.target.value)} disabled={disabled}
          aria-invalid={!!fieldErrors.modelId} aria-describedby={fieldErrors.modelId ? "api-model-error" : undefined}>
          <option value="" disabled>Choose a model ({lookup.ids.length})</option>
          {modelId && !lookup.ids.includes(modelId) && <option value={modelId}>{modelId} (entered manually)</option>}
          {lookup.ids.map(id => <option key={id} value={id}>{id}</option>)}
        </select> : <input id="api-model" value={modelId} onChange={event => changeModel(event.target.value)} placeholder="Enter a model ID" disabled={disabled} maxLength={200}
          aria-invalid={!!fieldErrors.modelId} aria-describedby={fieldErrors.modelId ? "api-model-error" : undefined} />}
        {fieldErrors.modelId && <p id="api-model-error" className="connection-field-error">{fieldErrors.modelId}</p>}
        {lookup.ids.length > 0 && <button className="text-button connection-model-mode" type="button" disabled={disabled || lookup.loading}
          onClick={() => setLookup(previous => ({ ...previous, manual: !previous.manual }))}>{showModelList ? "Enter manually" : "Choose from list"}</button>}
        <div role="status" className={lookup.message ? "hint" : "sr-only"}>
          {lookup.message || (lookup.loading ? "Loading models" : lookup.ids.length ? `Loaded ${lookup.ids.length} ${lookup.ids.length === 1 ? "model" : "models"}` : "")}
        </div>
        {testControl({ protocol, baseUrl, modelId, stream, chatVersion: protocol === "chat-completions" ? 1 : undefined }, !!(reuseKey || key.trim()))}
        <details className="connection-advanced"><summary>Tools and endpoint</summary>
          {protocol === "responses" ? <>
            <label className="check-label"><input type="checkbox" checked={toolsEnabled} onChange={event => setToolsEnabled(event.target.checked)} disabled={disabled} />This provider supports hosted web search via Responses</label>
            <p className="hint">Think lets this provider search the web. Search fees may apply.</p>
          </> : <>
            <label className="check-label"><input type="checkbox" checked={stream} onChange={event => { resetTest(); setStream(event.target.checked); }} disabled={disabled} />Stream answers</label>
            <p className="hint">Turn this off if your provider returns a complete JSON answer.</p>
          </>}
          <p className="hint endpoint-preview">Request URL · {baseUrl.trim().replace(/\/+$/, "") || "API base URL"}{routePreview(protocol, modelId, stream)}</p></details>
        <label className="check-label connection-default-check"><input type="checkbox" checked={makeDefault} onChange={event => setMakeDefault(event.target.checked)} disabled={disabled} />Use by default for new chats</label>
        {Object.keys(fieldErrors).length > 0 && <p className="connection-local-error" role="alert">Correct the highlighted fields above.</p>}
        {error && <p className="connection-local-error" role="alert">{error}</p>}
        <div className="connection-form-actions"><button className="primary" type="submit" aria-busy={!!saveLabel} disabled={disabled || testing}>{saveLabel || (formSource ? "Save as new connection" : "Save connection")}</button><button type="button" disabled={saving} onClick={() => navigate(formSource ? { type: "detail", id: formSource.id } : { type: "list" })}>Cancel</button></div>
      </form>}
    </>}
  </section>;
}
