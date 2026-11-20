/** Connection and search settings separate durable configuration from privately stored credentials. */
import React, { useEffect, useRef, useState } from "react";
import { ConnectionStore, ExtensionCredentialStore, createConnectionRevision, connectionEndpoint, credentials, normalizeBaseUrl, SEARCH_CREDENTIAL_ID, type ConnectionRevision } from "../providers/connections";

// Preview rendering reads an empty catalog without Chrome; writes require the extension environment.
export const connectionStore = new ConnectionStore({ storage: {
  get: key => typeof chrome === "undefined" ? Promise.resolve({}) : chrome.storage.local.get(key),
  set: values => chrome.storage.local.set(values),
} });
// Internal navigation preserves forms while the execution page stays mounted.
type ConnectionScreen = { type: "list" } | { type: "add" } | { type: "form" } | { type: "detail"; id: string };
type FormErrors = Partial<Record<"label" | "baseUrl" | "modelId" | "key", string>>;
const protocolLabel = (protocol: ConnectionRevision["protocol"]) => protocol === "responses" ? "Responses API" : "Chat Completions API";

/** Reuse credential validation in a disposable store without modifying active credentials. */
function keyError(value: string): string | undefined {
  try { const temporary = new ExtensionCredentialStore(); temporary.set("validation", value); temporary.clear(); }
  catch { return "请填写有效密钥，不能包含换行或超过长度限制。"; }
}
/** Request host access from a user gesture; reject environments without extension permissions. */
function requestOrigins(origins: string[]): Promise<boolean> {
  if (typeof chrome === "undefined" || !chrome.permissions?.request) return Promise.reject(new Error("extension_required"));
  return chrome.permissions.request({ origins });
}
/** Decorative provider marker; adjacent text supplies the accessible label. */
function ProviderIcon({ subscription = false }: { subscription?: boolean }) {
  return <span className={`connection-type-icon ${subscription ? "subscription" : ""}`} aria-hidden="true">{subscription ? "◎" : <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 18" /></svg>}</span>;
}

/** Manage new-session defaults, immutable API configurations, and restoration of existing keys. */
export function ConnectionsSettings({ connections, selected, busy, onSelect, onSaved, onNotice, subscription, currentConnectionId, focusConnection }: {
  connections: ConnectionRevision[]; selected: string; busy: boolean;
  onSelect: (id: string) => void; onSaved: (connection?: ConnectionRevision) => Promise<void>; onNotice: (text: string) => void;
  subscription: { status: string; ready: boolean; modelLabel?: string; content: React.ReactNode };
  currentConnectionId?: string; focusConnection?: { id: string; request: number };
}) {
  const [screen, setScreen] = useState<ConnectionScreen>({ type: "list" });
  const [filter, setFilter] = useState<"all" | "subscription" | "api">("all");
  const [query, setQuery] = useState("");
  const [formSource, setFormSource] = useState<ConnectionRevision>();
  const [label, setLabel] = useState("");
  const [protocol, setProtocol] = useState<"responses" | "chat-completions">("responses");
  const [baseUrl, setBaseUrl] = useState("");
  const [modelId, setModelId] = useState("");
  const [key, setKey] = useState("");
  const [restoreKey, setRestoreKey] = useState("");
  const [toolsEnabled, setToolsEnabled] = useState(false);
  const [makeDefault, setMakeDefault] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FormErrors>({});
  const titleRef = useRef<HTMLHeadingElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const previousScreen = useRef<ConnectionScreen["type"]>("list");
  const disabled = busy || saving;
  // Keep deleted bindings visible when the active conversation or default choice still refers to them.
  const available = connections.filter(item => !item.deleted || item.id === currentConnectionId || item.id === selected);
  const current = screen.type === "detail" ? connections.find(item => item.id === screen.id) : undefined;
  const missingId = [currentConnectionId, selected].find(id => id && id !== "siwc" && !connections.some(item => item.id === id));
  const search = query.trim().toLocaleLowerCase();
  const filtered = available.filter(item => [item.label, item.modelId, item.baseUrl, protocolLabel(item.protocol)].join(" ").toLocaleLowerCase().includes(search));
  const showSubscription = filter !== "api" && (!search || `ChatGPT 订阅 套餐 ${subscription.modelLabel ?? ""}`.toLocaleLowerCase().includes(search));
  const showApi = filter !== "subscription";

  // The request counter lets repeated recovery links reopen the same connection detail.
  useEffect(() => {
    if (focusConnection) { setScreen(focusConnection.id ? { type: "detail", id: focusConnection.id } : { type: "list" }); setError(""); setRestoreKey(""); }
  }, [focusConnection?.id, focusConnection?.request]);
  // Move focus into a detail/form or back to the list action after internal navigation.
  useEffect(() => {
    if (screen.type !== "list") titleRef.current?.focus();
    else if (previousScreen.current !== "list") addButtonRef.current?.focus();
    previousScreen.current = screen.type;
  }, [screen]);

  /** Clear transient errors and restoration secrets when moving between screens. */
  function navigate(next: ConnectionScreen) {
    setScreen(next); setError(""); setFieldErrors({}); setRestoreKey("");
  }
  /** Prepare a new revision or copy while retaining an unfinished draft for the same source. */
  function openForm(source?: ConnectionRevision) {
    // Keep a draft when returning to the same form; copying another connection starts a separate form.
    if (source?.id !== formSource?.id) {
      setFormSource(source); setLabel(source ? `${source.label}（副本）`.slice(0, 100) : "");
      setProtocol(source?.protocol ?? "responses"); setBaseUrl(source?.baseUrl ?? ""); setKey("");
      setModelId(source?.modelId ?? ""); setToolsEnabled(source?.toolsEnabled ?? false); setMakeDefault(true);
    }
    navigate({ type: "form" });
  }
  /** Validate, obtain host access, persist configuration, and save the key using the selected retention policy. */
  function saveConnection(event: React.FormEvent) {
    event.preventDefault();
    if (disabled) return;
    const errors: FormErrors = {};
    if (!label.trim() || label.length > 100) errors.label = "请填写连接名称，最多 100 个字符。";
    if (!modelId.trim() || modelId.length > 200) errors.modelId = "请填写服务支持的模型 ID，最多 200 个字符。";
    try { normalizeBaseUrl(baseUrl); }
    catch { errors.baseUrl = "请填写 HTTPS 根地址（本机服务可用 HTTP），不能包含凭据、查询参数或片段。"; }
    const credentialError = keyError(key);
    if (credentialError) errors.key = credentialError;
    setFieldErrors(errors); setError("");
    if (Object.keys(errors).length) return;
    let revision: ConnectionRevision;
    try { revision = createConnectionRevision({ label: label.trim(), protocol, baseUrl: baseUrl.trim(), modelId: modelId.trim(), toolsEnabled }); }
    catch { setError("连接信息无效，请检查名称、地址和模型。"); return; }
    const endpoint = new URL(connectionEndpoint(revision));
    // Request in the submit gesture, before asynchronous work.
    const permission = requestOrigins([`${endpoint.protocol}//${endpoint.hostname}/*`]);
    setSaving(true);
    void permission.then(async granted => {
      if (!granted) { setError("未授予 API 地址访问权限，连接尚未保存。"); return; }
      // Persist the non-secret revision first; its new ID leaves historical bindings intact.
      await connectionStore.save(revision);
      await credentials.save(revision.id, key.trim());
      await onSaved(revision);
      if (makeDefault) onSelect(revision.id);
      setLabel(""); setBaseUrl(""); setModelId(""); setKey(""); setToolsEnabled(false); setFormSource(undefined); setProtocol("responses");
      navigate({ type: "detail", id: revision.id });
      onNotice("连接已保存，尚未验证服务可用性。当前对话保持原绑定。");
    }).catch(() => setError("连接保存或浏览器授权失败，请检查扩展权限与存储后重试。"))
      .finally(() => setSaving(false));
  }
  /** Replenish a revision's key and host permission without replacing its identity. */
  function restoreCredentials(event: React.FormEvent) {
    event.preventDefault();
    if (!current || current.deleted || disabled) return;
    const credentialError = keyError(restoreKey);
    if (credentialError) { setError(credentialError); return; }
    setError("");
    const endpoint = new URL(connectionEndpoint(current));
    const permission = requestOrigins([`${endpoint.protocol}//${endpoint.hostname}/*`]);
    setSaving(true);
    void permission.then(async granted => {
      if (!granted) { setError("未授予原 API 地址访问权限，连接仍需恢复。"); return; }
      await credentials.save(current.id, restoreKey.trim()); setRestoreKey(""); await onSaved();
      onNotice("密钥与访问权限已更新，尚未验证服务可用性。会话绑定保持不变。");
    }).catch(() => setError("密钥恢复或授权失败，请检查浏览器权限后重试。"))
      .finally(() => setSaving(false));
  }
  /** Distinguish the next-conversation default from the current conversation binding. */
  function flags(id: string) {
    return <>{selected === id && <span className="connection-tag default">新对话默认</span>}{currentConnectionId === id && <span className="connection-tag">当前对话</span>}</>;
  }
  /** Offer default changes only for available connections; historical bindings are unaffected. */
  function defaultAction(id: string, unavailable = false) {
    return <button className={selected === id ? "compact-button" : "compact-button primary"} disabled={disabled || unavailable || selected === id} onClick={() => { onSelect(id); onNotice("已更新新对话的默认连接，当前对话保持原绑定。"); }}>{selected === id ? "已用于新对话" : "设为新对话默认"}</button>;
  }

  return <section className="connections-manager" aria-label="模型与连接管理" onKeyDown={event => {
    if (event.key === "Escape" && screen.type !== "list") {
      event.preventDefault(); event.stopPropagation();
      if (!saving) navigate({ type: "list" });
    }
  }}>
    {screen.type === "list" ? <>
      <div className="connections-toolbar"><p className="connections-count">{available.length + 1} 个连接</p><button ref={addButtonRef} className="compact-button primary" disabled={disabled} onClick={() => navigate({ type: "add" })}><span aria-hidden="true">＋ </span>添加连接</button></div>
      <div className="connection-filters" role="group" aria-label="按连接类型筛选">
        {([['all', '全部', available.length + 1], ['subscription', '订阅', 1], ['api', 'API', available.length]] as const).map(([value, text, count]) => <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{text}<span>{count}</span></button>)}
      </div>
      {available.length > 3 && <div className="connection-search"><label className="sr-only" htmlFor="connection-search">搜索连接、模型或地址</label><input id="connection-search" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索连接、模型或地址" /></div>}
      <div className="connection-list">
        {showSubscription && <button className="connection-list-item" onClick={() => navigate({ type: "detail", id: "siwc" })} aria-label="查看 ChatGPT 订阅连接详情">
          <ProviderIcon subscription /><span className="connection-list-copy"><span className="connection-list-title">ChatGPT<span className="connection-kind">订阅</span></span><span className="connection-list-model">{subscription.modelLabel || "连接后选择模型"}</span><span className="connection-list-footer"><span className={`connection-state ${subscription.ready ? "ready" : ""}`}><i aria-hidden="true" />{subscription.status}</span>{flags("siwc")}</span></span><span className="connection-chevron" aria-hidden="true">›</span>
        </button>}
        {showApi && filtered.map(item => <button key={item.id} className="connection-list-item" onClick={() => navigate({ type: "detail", id: item.id })} aria-label={`查看 ${item.label} 连接详情`}>
          <ProviderIcon /><span className="connection-list-copy"><span className="connection-list-title">{item.label}<span className="connection-kind">API</span></span><span className="connection-list-model">{item.modelId}</span><span className="connection-list-endpoint">{new URL(item.baseUrl).host} · {item.protocol === "responses" ? "Responses" : "Chat Completions"}</span><span className="connection-list-footer"><span className="connection-state"><i aria-hidden="true" />{item.deleted ? "已删除" : credentials.has(item.id) ? "密钥已配置" : "待恢复密钥"}</span>{flags(item.id)}</span></span><span className="connection-chevron" aria-hidden="true">›</span>
        </button>)}
        {!showSubscription && (!showApi || !filtered.length) && <div className="connection-empty"><p>{query ? "没有匹配的连接" : "还没有 API 连接"}</p><span>{query ? "试试其他名称、模型或地址。" : "添加服务地址和密钥，即可用于新对话。"}</span>{!query && <button className="text-button" disabled={disabled} onClick={() => openForm()}>添加 API 连接</button>}</div>}
      </div>
      {missingId && <div className="connection-local-error" role="status">{missingId === currentConnectionId ? "当前对话" : "默认连接"}的原连接配置缺失；添加其他连接不会替换旧对话的绑定。</div>}
      <p className="hint connection-footnote">默认连接用于新对话。已有对话继续使用原连接和模型。</p>
    </> : <>
      <button className="text-button connection-back" disabled={saving} onClick={() => navigate({ type: "list" })}>← 全部连接</button>
      {screen.type === "add" && <>
        <h2 ref={titleRef} tabIndex={-1} className="connection-page-title">添加连接</h2><p className="connection-page-description">选择接入方式</p>
        <div className="connection-add-options">
          <button onClick={() => navigate({ type: "detail", id: "siwc" })}><ProviderIcon subscription /><span><strong>ChatGPT 订阅</strong><small>使用账号授权，管理现有订阅连接</small></span><span aria-hidden="true">›</span></button>
          <button disabled={disabled} onClick={() => openForm()}><ProviderIcon /><span><strong>自定义 API</strong><small>使用服务地址、API Key 和模型</small></span><span aria-hidden="true">›</span></button>
        </div>
      </>}
      {screen.type === "detail" && screen.id === "siwc" && <>
        <div className="connection-detail-heading"><ProviderIcon subscription /><div><h2 ref={titleRef} tabIndex={-1} className="connection-page-title">ChatGPT 订阅</h2><span className={`connection-state ${subscription.ready ? "ready" : ""}`}><i aria-hidden="true" />{subscription.status}</span></div></div>
        <div className="connection-detail-flags">{flags("siwc")}</div>
        <div className="connection-subscription-content">{subscription.content}</div>
        <div className="connection-default-action">{defaultAction("siwc")}<p className="hint">只影响新建对话的默认选择。</p></div>
      </>}
      {screen.type === "detail" && screen.id !== "siwc" && (current ? <>
        <div className="connection-detail-heading"><ProviderIcon /><div><h2 ref={titleRef} tabIndex={-1} className="connection-page-title">{current.label}</h2><span className="connection-state"><i aria-hidden="true" />{current.deleted ? "已删除" : credentials.has(current.id) ? "密钥已配置 · 服务未验证" : "待恢复密钥"}</span></div></div>
        <div className="connection-detail-flags">{flags(current.id)}</div>
        <dl className="connection-facts"><div><dt>协议</dt><dd>{protocolLabel(current.protocol)}</dd></div><div><dt>模型</dt><dd>{current.modelId}</dd></div><div><dt>API 根地址</dt><dd>{current.baseUrl}</dd></div><div><dt>工具能力</dt><dd>{current.toolsEnabled ? "已声明支持工具调用" : "仅 Fast"}</dd></div></dl>
        {!current.deleted ? <form className="settings-card connection-credential-form" onSubmit={restoreCredentials}>
          <h3>{credentials.has(current.id) ? "更新密钥" : "恢复连接密钥"}</h3>
          <label htmlFor="restore-api-key">API Key</label><input id="restore-api-key" type="password" autoComplete="off" value={restoreKey} onChange={event => setRestoreKey(event.target.value)} disabled={disabled} aria-describedby="restore-key-hint" />
          <p className="hint" id="restore-key-hint">关闭侧栏后保留。保存期限由「连接与模型 → 记住这台设备」控制。</p>
          {error && <p className="connection-local-error" role="alert">{error}</p>}
          <button className="compact-button" type="submit" disabled={disabled || !restoreKey.trim()}>{saving ? "正在保存…" : "保存密钥并恢复权限"}</button>
        </form> : <p className="connection-local-error">此连接已删除。已有对话保留原绑定，其他连接无法替代它。</p>}
        {credentials.has(current.id) && <button className="text-button" disabled={disabled} onClick={() => {
          setSaving(true); setError("");
          void credentials.remove(current.id).then(async () => { await onSaved(); onNotice("已清除此连接保存的密钥，配置和历史仍保留。"); })
            .catch(() => setError("密钥清除失败，请检查浏览器存储后重试。")).finally(() => setSaving(false));
        }}>清除此连接密钥</button>}
        <div className="connection-detail-actions">{defaultAction(current.id, !!current.deleted)}<button className="compact-button" disabled={disabled} onClick={() => openForm(current)}>修改并另存连接</button></div>
        <p className="hint">修改配置将另存为新连接，原连接与已有对话保留。工具调用仍需配置搜索与读取，实际能力以执行结果为准。</p>
      </> : <><h2 ref={titleRef} tabIndex={-1} className="connection-page-title">连接配置缺失</h2><p className="hint">原连接配置不在本机记录中。新连接可用于新对话，不会改写已有对话的绑定。</p></>)}
      {screen.type === "form" && <form className="settings-card connection-editor" onSubmit={saveConnection} noValidate>
        <h2 ref={titleRef} tabIndex={-1} className="connection-page-title">{formSource ? "修改并另存连接" : "添加 API 连接"}</h2>
        <p className="connection-page-description">{formSource ? "原连接保留；请为新配置填写密钥。" : "连接兼容 Responses 或 Chat Completions 的服务。"}</p>
        <label htmlFor="api-label">连接名称</label><input id="api-label" value={label} onChange={event => setLabel(event.target.value)} placeholder="例如：我的模型服务" disabled={disabled} maxLength={100} aria-invalid={!!fieldErrors.label} aria-describedby={fieldErrors.label ? "api-label-error" : undefined} />
        {fieldErrors.label && <p id="api-label-error" className="connection-field-error">{fieldErrors.label}</p>}
        <label htmlFor="api-protocol">API 协议</label><select id="api-protocol" value={protocol} onChange={event => setProtocol(event.target.value as typeof protocol)} disabled={disabled}><option value="responses">Responses API</option><option value="chat-completions">Chat Completions API</option></select>
        <label htmlFor="api-base">API 根地址</label><input id="api-base" type="url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="https://api.example.com/v1" disabled={disabled} aria-invalid={!!fieldErrors.baseUrl} aria-describedby={fieldErrors.baseUrl ? "api-base-error" : "api-base-hint"} />
        {fieldErrors.baseUrl ? <p id="api-base-error" className="connection-field-error">{fieldErrors.baseUrl}</p> : <p id="api-base-hint" className="hint">包含服务要求的 /v1 等路径。</p>}
        <label htmlFor="api-model">模型 ID</label><input id="api-model" value={modelId} onChange={event => setModelId(event.target.value)} placeholder="填写服务提供的模型 ID" disabled={disabled} maxLength={200} aria-invalid={!!fieldErrors.modelId} aria-describedby={fieldErrors.modelId ? "api-model-error" : undefined} />
        {fieldErrors.modelId && <p id="api-model-error" className="connection-field-error">{fieldErrors.modelId}</p>}
        <label htmlFor="api-key">API Key</label><input id="api-key" type="password" autoComplete="off" value={key} onChange={event => setKey(event.target.value)} disabled={disabled} aria-invalid={!!fieldErrors.key} aria-describedby={fieldErrors.key ? "api-key-error" : "api-key-hint"} />
        {fieldErrors.key ? <p id="api-key-error" className="connection-field-error">{fieldErrors.key}</p> : <p id="api-key-hint" className="hint">关闭侧栏后保留；可在连接设置中选择「记住这台设备」。</p>}
        <details className="connection-advanced"><summary>工具能力与请求地址</summary><label className="check-label"><input type="checkbox" checked={toolsEnabled} onChange={event => setToolsEnabled(event.target.checked)} disabled={disabled} />此服务与模型支持工具调用</label><p className="hint">开启后可使用 Think；还需在「搜索与工具」配置搜索和公开资料读取。</p><p className="hint endpoint-preview">最终请求：{baseUrl.trim().replace(/\/+$/, "") || "API 根地址"}/{protocol === "responses" ? "responses" : "chat/completions"}</p></details>
        <label className="check-label connection-default-check"><input type="checkbox" checked={makeDefault} onChange={event => setMakeDefault(event.target.checked)} disabled={disabled} />设为新对话默认连接</label>
        {Object.keys(fieldErrors).length > 0 && <p className="connection-local-error" role="alert">请修正上方标出的连接信息。</p>}
        {error && <p className="connection-local-error" role="alert">{error}</p>}
        <div className="connection-form-actions"><button className="primary" type="submit" disabled={disabled}>{saving ? "正在保存…" : formSource ? "保存为新连接" : "保存连接"}</button><button type="button" disabled={saving} onClick={() => navigate(formSource ? { type: "detail", id: formSource.id } : { type: "list" })}>取消</button></div>
      </form>}
    </>}
  </section>;
}

/** Show the active Think search path and manage the Brave configuration for custom API connections. */
export function SearchSettings({ busy, onNotice, externalEnabled, onExternalChange, subscription, toolsAvailable }: {
  busy: boolean; onNotice: (text: string) => void; externalEnabled: boolean;
  onExternalChange: (enabled: boolean) => Promise<void>; subscription: boolean; toolsAvailable: boolean;
}) {
  const [searchKey, setSearchKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const disabled = busy || saving;
  const hasSearchKey = credentials.has(SEARCH_CREDENTIAL_ID);
  const configured = externalEnabled && hasSearchKey;
  /** Request access in the submit gesture and save the enabled preference after permission is granted. */
  function enableSearch(event: React.FormEvent) {
    event.preventDefault();
    if (disabled) return;
    if (!searchKey.trim() && !hasSearchKey) { setError("请先填写自己的 Brave Search API Key。"); return; }
    const credentialError = searchKey.trim() ? keyError(searchKey) : undefined;
    if (credentialError) { setError(credentialError); return; }
    setError("");
    const permission = requestOrigins(["https://*/*"]);
    setSaving(true);
    void permission.then(async granted => {
      if (!granted) { setError("请授予 HTTPS 访问权限，以便自定义 API 连接搜索和读取公开资料。"); return; }
      if (searchKey.trim()) await credentials.save(SEARCH_CREDENTIAL_ID, searchKey.trim());
      await onExternalChange(true);
      setSearchKey(""); onNotice("已为自定义 API 连接配置 Brave 搜索与公开资料读取。");
    }).catch(() => setError("外部读取配置失败，请检查浏览器权限与存储。"))
      .finally(() => setSaving(false));
  }
  /** Disable external tools and erase the search key after the preference write succeeds. */
  async function disableSearch() {
    setSaving(true); setError("");
    try { await onExternalChange(false); await credentials.remove(SEARCH_CREDENTIAL_ID); setSearchKey(""); onNotice("已停用自定义 API 连接的 Brave 搜索并清除密钥。"); }
    catch { setError("停用状态保存失败，请重试。"); }
    finally { setSaving(false); }
  }
  return <div className="search-settings">
    <section className="settings-card search-readiness" aria-labelledby="search-readiness-title">
      <h2 id="search-readiness-title">{subscription ? "订阅连接的 Think 搜索" : "自定义 API 的 Think 搜索"}</h2>
      {subscription ? <p>由 OpenAI 搜索并打开公开网页，无需 Brave Key 或公开资料读取权限。采集当前标签页仍需文档授权。</p> : <>
        <ul><li><span>模型工具调用</span><strong>{toolsAvailable ? "已声明支持" : "当前模型未启用"}</strong></li><li><span>Brave 搜索密钥</span><strong>{hasSearchKey ? "已配置" : "待填写"}</strong></li><li><span>公开资料读取</span><strong>{externalEnabled ? "已开启" : "未开启"}</strong></li></ul>
        <p className="hint">{configured ? "发送时会检查模型的工具能力与浏览器权限。" : "请配置下方的 Brave 搜索并开启公开资料读取。"}</p>
      </>}
    </section>
    <form className="settings-card search-service-form" onSubmit={enableSearch}>
      <div className="section-heading"><h2>Brave Search</h2><span className="connection-kind">仅自定义 API</span></div>
      <p className="hint">自定义 API 连接使用你自己的搜索密钥。Brave 与模型服务分别计费。</p>
      <label htmlFor="search-key">{hasSearchKey ? "替换 API Key（可留空）" : "Brave Search API Key"}</label><input id="search-key" type="password" autoComplete="off" value={searchKey} onChange={event => setSearchKey(event.target.value)} disabled={disabled} aria-describedby="search-key-hint" />
      <p className="hint" id="search-key-hint">关闭侧栏后保留。保存期限由「连接与模型 → 记住这台设备」控制。</p>
      {error && <p className="connection-local-error" role="alert">{error}</p>}
      <div className="connection-form-actions"><button className="compact-button primary" type="submit" disabled={disabled}>{saving ? "正在保存…" : configured ? "更新配置与访问权限" : "启用搜索与公开资料读取"}</button>{(externalEnabled || hasSearchKey) && <button className="text-button" type="button" disabled={disabled} onClick={() => void disableSearch()}>停用并清除搜索密钥</button>}</div>
      <p className="hint">搜索查询发送至 Brave，读取的资料发送至当前对话的模型；公开资料读取不携带网页登录信息。网页文档授权在「网页权限」单独管理。</p>
      <details className="connection-advanced"><summary>使用范围与费用</summary><p className="hint">最多 3 次搜索、5 次外部读取、6 轮工具往返。仅读取登记的公开 HTTPS 来源；动态页面和重定向可能无法读取，结果会明确记录。</p><p className="hint"><a href="https://api-dashboard.search.brave.com/documentation/pricing" target="_blank" rel="noopener noreferrer">查看 Brave 用量与价格</a></p></details>
    </form>
  </div>;
}
