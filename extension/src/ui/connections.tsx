import React, { useState } from "react";
import { ConnectionStore, ExtensionCredentialStore, createConnectionRevision, connectionEndpoint, credentials, type ConnectionRevision } from "../providers/connections";

export const connectionStore = new ConnectionStore({ storage: {
  get: key => typeof chrome === "undefined" ? Promise.resolve({}) : chrome.storage.local.get(key),
  set: values => chrome.storage.local.set(values),
} });
export const SEARCH_CREDENTIAL_ID = "brave-search";

export function ConnectionsSettings({ connections, selected, locked, busy, onSelect, onSaved, onNotice, externalEnabled, onExternalChange }: {
  connections: ConnectionRevision[]; selected: string; locked: boolean; busy: boolean;
  onSelect: (id: string) => void; onSaved: (connection?: ConnectionRevision) => Promise<void>;
  onNotice: (text: string) => void; externalEnabled: boolean; onExternalChange: (enabled: boolean) => Promise<void>;
}) {
  const [label, setLabel] = useState("");
  const [protocol, setProtocol] = useState<"responses" | "chat-completions">("responses");
  const [baseUrl, setBaseUrl] = useState("");
  const [modelId, setModelId] = useState("");
  const [key, setKey] = useState("");
  const [restoreKey, setRestoreKey] = useState("");
  const [searchKey, setSearchKey] = useState("");
  const [toolsEnabled, setToolsEnabled] = useState(false);
  const [saving, setSaving] = useState(false);
  const current = connections.find(item => item.id === selected);
  const disabled = busy || saving;
  function validKey(value: string): boolean {
    try { const temporary = new ExtensionCredentialStore(); temporary.set("validation", value); temporary.clear(); return true; }
    catch { onNotice("密钥不能为空、包含换行或超过长度限制。请重新填写。"); return false; }
  }

  function saveConnection() {
    let revision: ConnectionRevision;
    try { revision = createConnectionRevision({ label, protocol, baseUrl, modelId, toolsEnabled }); }
    catch { onNotice("请填写连接名称、有效 API 根地址和模型名。默认使用 HTTPS；HTTP 只允许显式配置的本机服务。地址不能含凭据或查询参数。"); return; }
    if (!validKey(key)) return;
    const endpoint = new URL(connectionEndpoint(revision));
    // Initiated directly from the click, while the browser user gesture exists.
    const permission = chrome.permissions.request({ origins: [`${endpoint.protocol}//${endpoint.hostname}/*`] });
    setSaving(true);
    void permission.then(async granted => {
      if (!granted) { onNotice("未授予 API 地址访问权限，连接尚未保存。"); return; }
      await connectionStore.save(revision);
      credentials.set(revision.id, key.trim());
      setKey(""); setLabel(""); setBaseUrl(""); setModelId(""); setToolsEnabled(false);
      await onSaved(revision);
      onNotice(locked ? "新连接已保存。当前会话保持原绑定，新建会话后可选择它。" : "连接已保存。密钥只在当前执行页可用，关闭或重载后需重新填写。");
    }).catch(() => onNotice("连接保存或浏览器授权失败，请检查扩展权限与存储。")).finally(() => setSaving(false));
  }

  function enableSearch() {
    if (!searchKey.trim() && !credentials.has(SEARCH_CREDENTIAL_ID)) { onNotice("请先填写自己的 Brave Search API Key。"); return; }
    if (searchKey.trim() && !validKey(searchKey)) return;
    const permission = chrome.permissions.request({ origins: ["https://*/*"] });
    setSaving(true);
    void permission.then(async granted => {
      if (!granted) { onNotice("未授予外部资料访问权限。Think 保持不可用，草稿不变。"); return; }
      if (searchKey.trim()) credentials.set(SEARCH_CREDENTIAL_ID, searchKey.trim());
      await onExternalChange(true);
      setSearchKey(""); onNotice("已启用 Think 外部搜索和公开资料读取。网页文档授权仍单独管理。");
    }).catch(() => onNotice("外部读取配置失败，请检查浏览器权限与存储。")).finally(() => setSaving(false));
  }

  return <>
    <section className="settings-card" aria-labelledby="connection-title">
      <h2 id="connection-title">模型接入</h2>
      <label htmlFor="connection">{locked ? "当前会话绑定的连接" : "用于新会话的连接"}</label>
      <select id="connection" value={selected} disabled={disabled || locked} onChange={event => onSelect(event.target.value)}>
        <option value="siwc">ChatGPT 套餐 · SIWC</option>
        {selected !== "siwc" && !current && <option value={selected}>原连接配置缺失，请恢复原连接</option>}
        {connections.filter(item => !item.deleted || item.id === selected).map(item => <option key={item.id} value={item.id}>{item.label} · {item.protocol}{item.deleted ? "（已删除）" : ""}</option>)}
      </select>
      {current && <>
        <p className="hint endpoint-preview">{connectionEndpoint(current)}<br />模型：{current.modelId} · {current.toolsEnabled ? "已声明支持工具，实际能力以执行结果为准" : "仅启用 Fast"}</p>
        {!current.deleted && <><label htmlFor="restore-api-key">{credentials.has(current.id) ? "替换本次 API Key" : "恢复原连接的 API Key"}</label>
          <input id="restore-api-key" type="password" autoComplete="off" value={restoreKey} onChange={event => setRestoreKey(event.target.value)} disabled={disabled} />
          <button className="compact-button" disabled={disabled || !restoreKey.trim()} onClick={() => {
            if (!validKey(restoreKey)) return;
            const endpoint = new URL(connectionEndpoint(current));
            const permission = chrome.permissions.request({ origins: [`${endpoint.protocol}//${endpoint.hostname}/*`] });
            setSaving(true);
            void permission.then(async granted => {
              if (!granted) { onNotice("未恢复原 API 地址的访问权限，连接仍不可用。"); return; }
              credentials.set(current.id, restoreKey.trim()); setRestoreKey(""); await onSaved(); onNotice("已恢复原连接凭据与访问权限，会话模型保持不变。");
            }).catch(() => onNotice("原连接恢复失败，请检查密钥和浏览器权限。")).finally(() => setSaving(false));
          }}>保存本次密钥并恢复访问权限</button></>}
      </>}
      <details className="connection-form">
        <summary>添加自定义 API 连接</summary>
        <label htmlFor="api-label">连接名称</label><input id="api-label" value={label} onChange={event => setLabel(event.target.value)} disabled={disabled} maxLength={100} />
        <label htmlFor="api-protocol">协议</label><select id="api-protocol" value={protocol} onChange={event => setProtocol(event.target.value as typeof protocol)} disabled={disabled}><option value="responses">Responses API</option><option value="chat-completions">Chat Completions API</option></select>
        <label htmlFor="api-base">API 根地址（包含 /v1 等路径）</label><input id="api-base" type="url" placeholder="https://api.example.com/v1" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} disabled={disabled} />
        <label htmlFor="api-model">模型 ID</label><input id="api-model" value={modelId} onChange={event => setModelId(event.target.value)} disabled={disabled} />
        <label htmlFor="api-key">API Key · 仅当前执行页内存</label><input id="api-key" type="password" autoComplete="off" value={key} onChange={event => setKey(event.target.value)} disabled={disabled} />
        <label className="check-label"><input type="checkbox" checked={toolsEnabled} onChange={event => setToolsEnabled(event.target.checked)} disabled={disabled} />服务和模型支持 function calling，启用 Think</label>
        <p className="hint endpoint-preview">最终请求：{baseUrl.replace(/\/$/, "") || "API 根地址"}/{protocol === "responses" ? "responses" : "chat/completions"}</p>
        <button className="compact-button" disabled={disabled} onClick={saveConnection}>保存新连接</button>
      </details>
      <p className="hint">账号、协议、地址和模型随首次发送绑定。新增配置不会替换旧会话；密钥不进入历史或浏览器同步。</p>
    </section>
    <section className="settings-card" aria-labelledby="search-title">
      <h2 id="search-title">Think 搜索与资料读取</h2>
      <p className="hint">使用你自己的 Brave Search key。搜索服务费用独立于模型订阅或 API 费用；公共技术查询发送至 Brave，读取的资料发送至本会话绑定模型。仅读取登记的公开 HTTPS 来源，不携带网页登录信息。</p>
      <label htmlFor="search-key">Brave Search API Key · 仅当前执行页内存</label>
      <input id="search-key" type="password" autoComplete="off" value={searchKey} onChange={event => setSearchKey(event.target.value)} disabled={disabled} />
      <p className="hint">{externalEnabled && credentials.has(SEARCH_CREDENTIAL_ID) ? "搜索已配置；每次使用时重新检查浏览器权限。" : "搜索未就绪；选择 Think 发送时会明确提示。"}</p>
      <div className="row"><button className="compact-button" disabled={disabled} onClick={enableSearch}>启用搜索与公开资料读取</button>
        {externalEnabled && <button className="text-button" disabled={disabled} onClick={() => {
          credentials.delete(SEARCH_CREDENTIAL_ID); setSearchKey(""); void onExternalChange(false).catch(() => onNotice("停用状态保存失败。"));
        }}>停用外部工具并清除搜索 key</button>}</div>
      <p className="hint">最多 3 次搜索、5 次外部读取、6 轮工具往返。动态页面和重定向可能无法读取，结果会明确记录。<a href="https://api-dashboard.search.brave.com/documentation/pricing" target="_blank" rel="noopener noreferrer">查看 Brave 用量与价格</a></p>
    </section>
  </>;
}
