/** Connection settings separate durable configuration from privately stored credentials. */
import React, { useEffect, useRef, useState } from "react";
import { ConnectionStore, createConnectionRevision, credentials,
  isHttpIpv6Loopback, isLegacyAccountConnection, isReadOnlyConnection, normalizeApiKey, normalizeBaseUrl, type ConnectionRevision } from "../providers/connections";
import { fetchModelIds, ModelListError } from "../providers/model-list";
import { permissionPattern } from "../pages/policy";
import { Icon } from "./icon";

export const connectionStore = new ConnectionStore();
// Internal navigation preserves forms while the execution page stays mounted.
type ConnectionScreen = { type: "list" } | { type: "form" } | { type: "detail"; id: string };
type FormErrors = Partial<Record<"label" | "baseUrl" | "modelId" | "key", string>>;
const emptyLookup = { ids: [] as string[], loading: false, manual: false, message: "" };
const lookupErrors = {
  authentication: "服务拒绝访问模型列表，请检查 API Key 和权限。",
  unsupported: "此服务未提供兼容的模型列表。",
  failed: "获取模型列表失败，请检查 API 根地址和网络。",
};
const protocolLabel = (protocol: ConnectionRevision["protocol"]) => protocol === "responses" ? "Responses API" : "Chat Completions API";
const ipv6Hint = "本机 HTTP 服务请使用 http://127.0.0.1 或 http://localhost（浏览器扩展 CSP 不支持 IPv6 字面量）。";

function connectionStatus(connection: ConnectionRevision, detail = false): string {
  if (connection.deleted) return "已删除";
  if (isReadOnlyConnection(connection)) return "仅可查看历史";
  if (!credentials.has(connection.id)) return "待恢复密钥";
  return detail ? "密钥已配置 · 尚未测试模型调用" : "密钥已配置";
}

function keyError(value: string): string | undefined {
  try { normalizeApiKey(value); }
  catch { return "请填写有效密钥，不能包含换行或超过长度限制。"; }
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
  } catch { errors.baseUrl = "请填写 HTTPS 根地址（本机 HTTP 请使用 localhost 或 127.0.0.1），不能包含凭据、查询参数或片段。"; }
  const credentialError = keyError(key);
  if (credentialError) errors.key = credentialError;
  return errors;
}
/** Request host access directly from the lookup, save or restore gesture. */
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
  currentConnectionId?: string; focusConnection?: { id: string; request: number };
}) {
  const retentionHint = "密钥默认保留到浏览器关闭，可在连接设置中选择「记住这台设备」。";
  const [screen, setScreen] = useState<ConnectionScreen>({ type: "list" });
  const [query, setQuery] = useState("");
  const [formSource, setFormSource] = useState<ConnectionRevision>();
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [modelId, setModelId] = useState("");
  const [lookup, setLookup] = useState(emptyLookup);
  const lookupRequest = useRef<AbortController | null>(null);
  const showModelList = lookup.ids.length > 0 && !lookup.manual;
  const [key, setKey] = useState("");
  const reuseKey = !key && formSource && canReuseKey(formSource, baseUrl);
  const keyHint = reuseKey ? "获取模型列表和保存时会使用原密钥。更改 API 根地址后需重新填写。"
    : formSource && !key ? "请填写此 API 根地址对应的密钥，才能获取模型列表或保存连接。" : retentionHint;
  // Resolve the secret only on a user action. The password field holds typed text only.
  const formKey = () => reuseKey ? credentials.get(formSource.id) ?? "" : key;
  const [restoreKey, setRestoreKey] = useState("");
  const [toolsEnabled, setToolsEnabled] = useState(false);
  const [makeDefault, setMakeDefault] = useState(true);
  const [operation, setOperation] = useState<"permission" | "save" | "clear">();
  const saving = !!operation;
  const saveLabel = operation === "permission" ? "等待浏览器授权…" : operation === "save" ? "正在保存…" : "";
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
    return () => lookupRequest.current?.abort();
  }, [busy]);
  // The request counter lets repeated recovery links reopen the same connection detail.
  useEffect(() => {
    if (focusConnection) {
      const id = focusConnection.id;
      navigate(id && !isLegacyAccountConnection(id) ? { type: "detail", id } : { type: "list" });
    }
  }, [focusConnection?.id, focusConnection?.request]);
  // Move focus into a detail/form or back to the list action after internal navigation.
  useEffect(() => {
    if (screen.type !== "list") titleRef.current?.focus();
    else if (previousScreen.current !== "list") addButtonRef.current?.focus();
    previousScreen.current = screen.type;
  }, [screen]);

  /** Clear transient errors and restoration secrets when moving between screens. */
  function navigate(next: ConnectionScreen) {
    resetLookup();
    setScreen(next); setError(""); setFieldErrors({}); setRestoreKey("");
  }
  function resetLookup() {
    lookupRequest.current?.abort();
    lookupRequest.current = null;
    setLookup(emptyLookup);
  }
  function changeServiceField(field: "baseUrl" | "key", value: string) {
    if (showModelList && lookup.ids.includes(modelId)) setModelId("");
    resetLookup();
    if (field === "baseUrl") {
      setBaseUrl(value);
      setFieldErrors(({ baseUrl: _, key: __, ...rest }) => rest);
    } else {
      setKey(value);
      setFieldErrors(({ key: _, ...rest }) => rest);
    }
  }
  function changeModel(value: string) {
    setModelId(value);
    if (fieldErrors.modelId) setFieldErrors(({ modelId: _, ...rest }) => rest);
  }
  async function loadModels() {
    if (disabled || lookupRequest.current) return;
    const apiKey = formKey();
    const errors = serviceErrors(baseUrl, apiKey);
    setFieldErrors(errors); setError("");
    if (Object.keys(errors).length) return;
    const request = new AbortController();
    lookupRequest.current = request;
    setLookup(previous => ({ ...previous, loading: true, message: "等待浏览器授权…" }));
    let timeout: AbortSignal | undefined;
    try {
      const granted = await requestApiAccess(baseUrl);
      if (request.signal.aborted) return;
      if (!granted) {
        setLookup({ ...emptyLookup, message: "未获得 API 地址访问权限。可重新获取列表，或手动填写模型 ID。" });
        return;
      }
      setLookup(previous => ({ ...previous, message: "" }));
      timeout = AbortSignal.timeout(15_000);
      const ids = await fetchModelIds(baseUrl, apiKey, AbortSignal.any([request.signal, timeout]));
      if (request.signal.aborted) return;
      setLookup({ ...emptyLookup, ids, message: ids.length ? "" : "服务未返回可选模型，请手动填写模型 ID。" });
    } catch (cause) {
      if (request.signal.aborted) return;
      const reason = timeout?.aborted ? "获取模型列表超时。" : lookupErrors[cause instanceof ModelListError ? cause.code : "failed"];
      setLookup({ ...emptyLookup, message: reason + "也可手动填写模型 ID。" });
    } finally {
      if (lookupRequest.current === request) lookupRequest.current = null;
    }
  }
  /** Prepare a new revision or copy while retaining an unfinished draft for the same source. */
  function openForm(source?: ConnectionRevision) {
    // Keep a draft when returning to the same form; copying another connection starts a separate form.
    if (source?.id !== formSource?.id) {
      setFormSource(source); setLabel(source ? `${source.label}（副本）`.slice(0, 100) : "");
      setBaseUrl(source?.baseUrl ?? ""); setKey("");
      setModelId(source?.modelId ?? ""); setToolsEnabled(source?.toolsEnabled ?? false); setMakeDefault(true);
    }
    navigate({ type: "form" });
  }
  /** Validate, obtain host access, persist configuration, and save the key using the selected retention policy. */
  function saveConnection(event: React.FormEvent) {
    event.preventDefault();
    if (disabled) return;
    const apiKey = formKey();
    const errors = serviceErrors(baseUrl, apiKey);
    if (!label.trim() || label.length > 100) errors.label = "请填写连接名称，最多 100 个字符。";
    if (!modelId.trim() || modelId.length > 200) errors.modelId = "请填写服务支持的模型 ID，最多 200 个字符。";
    setFieldErrors(errors); setError("");
    if (Object.keys(errors).length) return;
    let revision: ConnectionRevision;
    try { revision = createConnectionRevision({ label: label.trim(), protocol: "responses", baseUrl: baseUrl.trim(), modelId: modelId.trim(), toolsEnabled }); }
    catch { setError("连接信息无效，请检查名称、地址和模型。"); return; }
    if (lookupRequest.current) resetLookup();
    // Request in the submit gesture, before asynchronous work.
    const permission = requestApiAccess(revision.baseUrl);
    setOperation("permission");
    void permission.then(async granted => {
      if (!granted) { setError("未授予 API 地址访问权限，连接尚未保存。"); return; }
      setOperation("save");
      // Persist the non-secret revision first; its new ID leaves historical bindings intact.
      await connectionStore.save(revision);
      await credentials.save(revision.id, apiKey.trim());
      await onSaved(revision);
      if (makeDefault) onSelect(revision.id);
      setLabel(""); setBaseUrl(""); setModelId(""); setKey(""); setToolsEnabled(false); setFormSource(undefined); setMakeDefault(true);
      navigate({ type: "detail", id: revision.id });
      onNotice(makeDefault ? "已设为新对话默认连接。已有对话继续使用原模型。" : "连接已保存。新对话的默认连接未更改。");
    }).catch(() => setError("连接保存或浏览器授权失败，请检查扩展权限与存储后重试。"))
      .finally(() => setOperation(undefined));
  }
  /** Replenish a revision's key and host permission without replacing its identity. */
  function restoreCredentials(event: React.FormEvent) {
    event.preventDefault();
    if (!current || current.deleted || readOnly || disabled) return;
    const credentialError = keyError(restoreKey);
    if (credentialError) { setError(credentialError); return; }
    setError("");
    const permission = requestApiAccess(current.baseUrl);
    setOperation("permission");
    void permission.then(async granted => {
      if (!granted) { setError("未授予原 API 地址访问权限，连接仍需恢复。"); return; }
      setOperation("save");
      await credentials.save(current.id, restoreKey.trim()); setRestoreKey(""); await onSaved();
      onNotice("密钥与访问权限已更新，尚未验证服务可用性。会话绑定保持不变。");
    }).catch(() => setError("密钥恢复或授权失败，请检查浏览器权限后重试。"))
      .finally(() => setOperation(undefined));
  }
  /** Distinguish the next-conversation default from the current conversation binding. */
  function flags(id: string) {
    return <>{selected === id && <span className="connection-tag default">新对话默认</span>}{currentConnectionId === id && <span className="connection-tag">当前对话</span>}</>;
  }
  /** Offer default changes only for available connections; historical bindings are unaffected. */
  function defaultAction(id: string, unavailable = false) {
    return <button className={selected === id ? "compact-button" : "compact-button primary"} disabled={disabled || unavailable || selected === id} onClick={() => { onSelect(id); onNotice("已更新新对话的默认连接，当前对话保持原绑定。"); }}>{selected === id ? "已用于新对话" : "设为新对话默认"}</button>;
  }

  return <section className="connections-manager" data-screen={screen.type} aria-label="模型与连接管理" onKeyDown={event => {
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
      <div className="connections-toolbar"><p className="connections-count">{available.length} 个连接</p><button ref={addButtonRef} className="compact-button primary" disabled={disabled} onClick={() => openForm()}><Icon name="plus" />添加连接</button></div>
      {available.length > 3 && <div className="connection-search"><label className="sr-only" htmlFor="connection-search">搜索连接、模型或地址</label><input id="connection-search" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索连接、模型或地址" /></div>}
      <div className="connection-list">
        {filtered.map(item => <button key={item.id} className="connection-list-item" onClick={() => navigate({ type: "detail", id: item.id })} aria-label={`查看 ${item.label} 连接详情`}>
          <ProviderIcon /><span className="connection-list-copy"><span className="connection-list-title">{item.label}<span className="connection-kind">API</span></span><span className="connection-list-model">{item.modelId}</span><span className="connection-list-endpoint">{new URL(item.baseUrl).host} · {item.protocol === "responses" ? "Responses" : "Chat Completions"}</span><span className="connection-list-footer"><span className="connection-state"><i aria-hidden="true" />{connectionStatus(item)}</span>{flags(item.id)}</span></span><span className="connection-chevron" aria-hidden="true"><Icon name="next" /></span>
        </button>)}
        {!filtered.length && <div className="connection-empty"><p>{query ? "没有匹配的连接" : "还没有 API 连接"}</p><span>{query ? "试试其他名称、模型或地址。" : "添加服务地址和密钥，即可用于新对话。"}</span>{!query && <button className="text-button" disabled={disabled} onClick={() => openForm()}>添加 API 连接</button>}</div>}
      </div>
      {missingId && <div className="connection-local-error" role="status">{missingId === currentConnectionId ? "当前对话" : "默认连接"}的原连接配置缺失；添加其他连接不会替换旧对话的绑定。</div>}
      <p className="hint connection-footnote">默认连接用于新对话。已有对话继续使用原连接和模型。</p>
    </> : <>
      <button className="text-button connection-back" disabled={saving} onClick={() => navigate({ type: "list" })}><Icon name="back" />全部连接</button>
      {screen.type === "detail" && (current ? <>
        <div className="connection-detail-heading"><ProviderIcon /><div><h2 ref={titleRef} tabIndex={-1} className="connection-page-title">{current.label}</h2><span className="connection-state"><i aria-hidden="true" />{connectionStatus(current, true)}</span></div></div>
        <div className="connection-detail-flags">{flags(current.id)}</div>
        <dl className="connection-facts"><div><dt>协议</dt><dd>{protocolLabel(current.protocol)}</dd></div><div><dt>模型</dt><dd>{current.modelId}</dd></div><div><dt>API 根地址</dt><dd>{current.baseUrl}</dd></div><div><dt>工具能力</dt><dd>{current.toolsEnabled ? "已声明支持工具调用" : "仅 Fast"}</dd></div></dl>
        {!current.deleted && !readOnly ? <form className="settings-card connection-credential-form" onSubmit={restoreCredentials}>
          <h3>{credentials.has(current.id) ? "更新密钥" : "恢复连接密钥"}</h3>
          <label htmlFor="restore-api-key">API Key</label><input id="restore-api-key" type="password" autoComplete="off" value={restoreKey} onChange={event => setRestoreKey(event.target.value)} disabled={disabled} aria-describedby="restore-key-hint" />
          <p className="hint" id="restore-key-hint">{retentionHint}</p>
          {error && <p className="connection-local-error" role="alert">{error}</p>}
          <button className="compact-button" type="submit" aria-busy={!!saveLabel} disabled={disabled || !restoreKey.trim()}>{saveLabel || "保存密钥并恢复权限"}</button>
        </form> : <p className="connection-local-error">此连接仅可查看历史。{isHttpIpv6Loopback(new URL(current.baseUrl)) ? ipv6Hint : "请为支持 Responses 的服务另建连接。"}</p>}
        {credentials.has(current.id) && <button className="text-button" aria-busy={operation === "clear"} disabled={disabled} onClick={() => {
          setOperation("clear"); setError("");
          void credentials.remove(current.id).then(async () => { await onSaved(); onNotice("已清除此连接保存的密钥，配置和历史仍保留。"); })
            .catch(() => setError("密钥清除失败，请检查浏览器存储后重试。")).finally(() => setOperation(undefined));
        }}>{operation === "clear" ? "正在清除…" : "清除此连接密钥"}</button>}
        <div className="connection-detail-actions">{defaultAction(current.id, !!current.deleted || readOnly)}<button className="compact-button" disabled={disabled} onClick={() => openForm(current)}>修改并另存连接</button></div>
        <p className="hint">修改配置将另存为新连接，原连接与已有对话保留。Think 需要服务支持 Responses 托管网页搜索。</p>
      </> : <><h2 ref={titleRef} tabIndex={-1} className="connection-page-title">连接配置缺失</h2><p className="hint">原连接配置不在本机记录中。新连接可用于新对话，不会改写已有对话的绑定。</p></>)}
      {screen.type === "form" && <form className="settings-card connection-editor" onSubmit={saveConnection} noValidate>
        <h2 ref={titleRef} tabIndex={-1} className="connection-page-title">{formSource ? "修改并另存连接" : "添加 API 连接"}</h2>
        <p className="connection-page-description">{formSource ? "另存后，已有对话继续使用原连接和模型。" : "使用 API Key 连接支持 Responses API 的模型服务。"}</p>
        <label htmlFor="api-label">连接名称</label><input id="api-label" value={label} onChange={event => setLabel(event.target.value)} placeholder="例如：我的模型服务" disabled={disabled} maxLength={100} aria-invalid={!!fieldErrors.label} aria-describedby={fieldErrors.label ? "api-label-error" : undefined} />
        {fieldErrors.label && <p id="api-label-error" className="connection-field-error">{fieldErrors.label}</p>}
        <label htmlFor="api-base">API 根地址</label><input id="api-base" type="url" value={baseUrl} onChange={event => changeServiceField("baseUrl", event.target.value)} placeholder="https://api.example.com/v1" disabled={disabled} aria-invalid={!!fieldErrors.baseUrl} aria-describedby={fieldErrors.baseUrl ? "api-base-error" : "api-base-hint"} />
        {fieldErrors.baseUrl ? <p id="api-base-error" className="connection-field-error">{fieldErrors.baseUrl}</p> : <p id="api-base-hint" className="hint">包含服务要求的 /v1 等路径。</p>}
        <label htmlFor="api-key">API Key</label><input id="api-key" type="password" autoComplete="off" value={key} placeholder={reuseKey ? "留空沿用原密钥" : "请输入 API Key"} onChange={event => changeServiceField("key", event.target.value)} disabled={disabled} aria-invalid={!!fieldErrors.key} aria-describedby={fieldErrors.key ? "api-key-error" : "api-key-hint"} />
        {fieldErrors.key ? <p id="api-key-error" className="connection-field-error">{fieldErrors.key}</p> : <p id="api-key-hint" className="hint">{keyHint}</p>}
        <div className="connection-model-heading">
          <label htmlFor="api-model">模型 ID</label>
          <button className="text-button" type="button" aria-busy={lookup.loading} disabled={disabled || lookup.loading || !baseUrl.trim() || (!reuseKey && !key.trim())} onClick={() => void loadModels()}>
            {lookup.loading ? "正在获取…" : lookup.ids.length ? "刷新模型列表" : "获取模型列表"}
          </button>
        </div>
        {showModelList ? <select id="api-model" value={modelId} onChange={event => changeModel(event.target.value)} disabled={disabled}
          aria-invalid={!!fieldErrors.modelId} aria-describedby={fieldErrors.modelId ? "api-model-error" : undefined}>
          <option value="" disabled>请选择模型（{lookup.ids.length} 个）</option>
          {modelId && !lookup.ids.includes(modelId) && <option value={modelId}>{modelId}（当前填写）</option>}
          {lookup.ids.map(id => <option key={id} value={id}>{id}</option>)}
        </select> : <input id="api-model" value={modelId} onChange={event => changeModel(event.target.value)} placeholder="手动填写模型 ID" disabled={disabled} maxLength={200}
          aria-invalid={!!fieldErrors.modelId} aria-describedby={fieldErrors.modelId ? "api-model-error" : undefined} />}
        {fieldErrors.modelId && <p id="api-model-error" className="connection-field-error">{fieldErrors.modelId}</p>}
        {lookup.ids.length > 0 && <button className="text-button connection-model-mode" type="button" disabled={disabled || lookup.loading}
          onClick={() => setLookup(previous => ({ ...previous, manual: !previous.manual }))}>{showModelList ? "手动填写" : "从列表选择"}</button>}
        <div role="status" className={lookup.message ? "hint" : "sr-only"}>
          {lookup.message || (lookup.loading ? "正在获取模型列表" : lookup.ids.length ? `已获取 ${lookup.ids.length} 个模型` : "")}
        </div>
        <details className="connection-advanced"><summary>工具能力与请求地址</summary><label className="check-label"><input type="checkbox" checked={toolsEnabled} onChange={event => setToolsEnabled(event.target.checked)} disabled={disabled} />此服务支持 Responses 托管网页搜索</label><p className="hint">启用 Think 后可由此服务搜索网页，搜索费用遵循服务商规则。</p><p className="hint endpoint-preview">最终请求：{baseUrl.trim().replace(/\/+$/, "") || "API 根地址"}/responses</p></details>
        <label className="check-label connection-default-check"><input type="checkbox" checked={makeDefault} onChange={event => setMakeDefault(event.target.checked)} disabled={disabled} />设为新对话默认连接</label>
        {Object.keys(fieldErrors).length > 0 && <p className="connection-local-error" role="alert">请修正上方标出的连接信息。</p>}
        {error && <p className="connection-local-error" role="alert">{error}</p>}
        <div className="connection-form-actions"><button className="primary" type="submit" aria-busy={!!saveLabel} disabled={disabled}>{saveLabel || (formSource ? "保存为新连接" : "保存连接")}</button><button type="button" disabled={saving} onClick={() => navigate(formSource ? { type: "detail", id: formSource.id } : { type: "list" })}>取消</button></div>
      </form>}
    </>}
  </section>;
}
