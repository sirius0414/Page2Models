/** Present persisted tool activity and citations from evidence included in completed model requests. */
import React from "react";
import type { AgentState, ToolRecord } from "../execution/agent-state";
import type { ExternalSource } from "../tools/types";
import type { MaterialSnapshot } from "../materials/types";
import type { SourceReference } from "./markdown";

// Translate machine codes at display time; persisted activity stays independent of UI wording.
const toolNames: Record<string, string> = { web_search: "搜索公开资料", read_source: "读取外部正文", read_material: "读取已保存材料" };
const statuses: Record<ToolRecord["status"], string> = {
  started: "进行中", succeeded: "成功", failed: "失败", truncated: "已读取部分范围", cached: "复用已保存结果", cancelled: "已取消", interrupted: "已中断",
};
const hostedStatuses = { completed: "已完成", failed: "失败", incomplete: "未完成", in_progress: "进行中", searching: "正在搜索" };
const toolErrors: Record<string, string> = {
  tool_cancelled: "已停止本次工具操作", tool_interrupted: "工具操作未完成", execution_context_lost: "执行页面已关闭",
  external_permission_required: "外部读取权限缺失或已撤销", search_configuration_missing: "搜索 key 未配置",
  search_query_restricted: "查询包含不适合外发的内容", source_url_restricted: "来源地址不符合公开读取范围",
  source_not_registered: "来源未由本轮搜索登记", source_redirect_restricted: "来源重定向受限",
  source_private_or_pdf_unsupported: "登录文档或 PDF 暂不支持", source_content_type_unsupported: "来源格式暂不支持",
  source_unreadable: "未取得可读取正文", material_not_found: "授权材料不可用", source_range_invalid: "请求的文本范围无效",
  tool_network_error: "网络读取失败", tool_timeout: "工具请求超时", tool_http_auth: "服务拒绝授权",
  tool_http_rate_limited: "服务额度或请求频率受限", tool_http_failed: "远端服务请求失败", search_response_invalid: "搜索结果格式不兼容",
  tool_budget_exceeded: "工具调用次数已达上限", search_budget_exceeded: "搜索次数已达上限", source_read_budget_exceeded: "外部读取次数已达上限",
  tool_text_budget_exceeded: "本轮工具文本预算已用完", source_response_too_large: "来源响应超过大小上限", source_parse_budget_exceeded: "正文解析超过处理上限",
  invalid_tool_call: "工具调用不完整", invalid_tool_arguments: "工具参数无效", unknown_tool: "工具未开放", tool_call_id_conflict: "调用标识冲突",
};

/** Resolve evidence against actual model-request manifests, never answer links. */
export function usedExternalSources(state: AgentState | undefined, states: AgentState[]): ExternalSource[] {
  if (!state) return [];
  const resolved = new Map<string, ExternalSource>();
  for (const request of state.requests.filter(request => request.status === "completed")) for (const entry of request.sources) {
    const source = states.find(item => item.turnId === entry.turnId)?.sources.find(item =>
      item.id === entry.sourceId && item.kind === entry.kind && item.contentHash === entry.contentHash &&
      item.range.start === entry.range.start && item.range.end === entry.range.end);
    if (source) resolved.set(`${source.turnId}:${source.id}`, source);
  }
  return [...resolved.values()];
}

/** Build trusted citation targets, qualifying historical labels with the originating turn ID. */
export function sourceReferences(state: AgentState | undefined, states: AgentState[], materials: MaterialSnapshot[], ids: string[]): SourceReference[] {
  // Turns without agent state use the original ordered material manifest for citations.
  if (!state) return ids.flatMap((id, index) => {
    const material = materials.find(item => item.id === id);
    return material ? [{ label: `S${index + 1}`, url: material.source.url }] : [];
  });
  const external = usedExternalSources(state, states);
  return state.requests.filter(request => request.status === "completed").flatMap(request => request.sources.flatMap(entry => {
    const url = entry.kind === "page" || entry.kind === "selection"
      ? materials.find(item => item.id === entry.materialVersionId && item.contentHash === entry.contentHash)?.source.url
      : external.find(item => item.id === entry.sourceId && item.turnId === entry.turnId)?.finalUrl;
    return url ? [{ label: entry.turnId === state.turnId ? entry.label : `${entry.turnId}:${entry.label}`, url }] : [];
  }));
}

/** Show confirmed request evidence and additional tool reads with distinct delivery status. */
export function ToolEvidence({ state, states }: { state?: AgentState; states: AgentState[] }) {
  if (!state) return null;
  const hosted = state.transcript?.items.filter(item => item.type === "web_search_call") ?? [];
  const activityCount = hosted.length + state.tools.length;
  const used = usedExternalSources(state, states);
  // Present confirmed evidence first while retaining unconsumed reads from partial or failed work.
  const sources = [...used, ...state.sources.filter(source => !used.some(item => item.id === source.id && item.turnId === source.turnId))];
  return <>
    {!!activityCount && <details className="tool-activity" open={state.tools.some(tool => tool.status === "started")}>
      <summary>工具活动 · {activityCount} 次{state.tools.some(tool => tool.status === "started") ? " · 执行中" : ""}</summary>
      <ul>{hosted.map(({ id, action, status }, index) => <li key={id ?? `hosted-${index}`} role="status">
        {state.transcript?.protocol === "siwc" ? "OpenAI" : "模型服务"} · {action ? { search: "网页搜索", open_page: "打开搜索结果", find_in_page: "在网页中查找" }[action.type] : "网页工具"}
        {" · "}{status ? hostedStatuses[status] : "服务端已记录"}
        {action?.type === "search" && <div>{action.queries?.join("、") || action.query}</div>}
        {action?.type === "find_in_page" && <div>{action.pattern}</div>}
        {action && action.type !== "search" && action.url && <div>{action.url}</div>}
      </li>)}{state.tools.map((tool, index) => <li key={`${tool.callId}:${index}`} role="status">
        {toolNames[tool.name] ?? "不支持的工具"} · {statuses[tool.status]}
        {tool.errorCode && <span title={tool.errorCode}> · {toolErrors[tool.errorCode] ?? "工具执行受限"}</span>}
      </li>)}</ul>
    </details>}
    {!!sources.length && <details className="external-sources">
      <summary>工具资料与历史证据 · {sources.length}</summary>
      {sources.map(source => <div className="material-card" key={`${source.turnId}:${source.id}`}>
        <a className="external-source-title" href={source.finalUrl} target="_blank" rel="noopener noreferrer">{source.label} · {source.title || source.finalUrl}</a>
        <div>{source.kind === "search_summary" ? "搜索摘要 · 未阅读全文" : source.kind === "material_excerpt" ? "本机材料片段" : "已读取正文范围"}
          {source.truncated ? " · 已截断" : ""}{source.turnId !== state.turnId ? " · 来自已完成历史轮次" : ""}
          {!used.some(item => item.id === source.id && item.turnId === source.turnId) ? " · 尚未确认模型接收" : ""}</div>
        <div>字符 {source.range.start}–{source.range.end} / {source.range.total} · {new Date(source.capturedAt).toLocaleString("zh-CN", { hour12: false })}</div>
        <div>版本：{source.version.match === "same" ? "与目标一致" : source.version.match === "different" ? "与目标不同" : "未知"}{source.version.detected ? `（${source.version.detected}）` : ""}</div>
        <details className="material-detail"><summary>查看保存摘录</summary><pre tabIndex={0}>{source.text}</pre></details>
      </div>)}
    </details>}
  </>;
}
