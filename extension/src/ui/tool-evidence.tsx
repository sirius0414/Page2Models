/** Present persisted tool activity and citations from evidence included in completed model requests. */
import React from "react";
import type { AgentState, ToolRecord } from "../execution/agent-state";
import { usedExternalSources } from "../execution/verified-sources";
import type { MaterialSnapshot } from "../materials/types";
import type { SourceReference } from "./markdown";
export { usedExternalSources };

// Translate machine codes at display time; persisted activity stays independent of UI wording.
const toolNames: Record<string, string> = { web_search: "Search the web", read_source: "Read web page", read_material: "Read saved materials" };
const statuses: Record<ToolRecord["status"], string> = {
  started: "In progress", succeeded: "Succeeded", failed: "Failed", truncated: "Partially read", cached: "Reused saved result", cancelled: "Cancelled", interrupted: "Interrupted",
};
const hostedStatuses = { completed: "Complete", failed: "Failed", incomplete: "Incomplete", in_progress: "In progress", searching: "Searching" };
const toolErrors: Record<string, string> = {
  tool_cancelled: "Tool stopped", tool_interrupted: "Tool did not finish", execution_context_lost: "Execution page closed",
  external_permission_required: "External access missing or revoked", search_configuration_missing: "Search key missing",
  search_query_restricted: "Query contains private data", source_url_restricted: "URL outside the allowed public scope",
  source_not_registered: "Source missing from this search", source_redirect_restricted: "Source redirect blocked",
  source_private_or_pdf_unsupported: "Sign-in pages and PDFs are unsupported", source_content_type_unsupported: "Unsupported source format",
  source_unreadable: "No readable text found", material_not_found: "Approved material unavailable", source_range_invalid: "Invalid text range",
  tool_network_error: "Network request failed", tool_timeout: "Tool request timed out", tool_http_auth: "Provider denied access",
  tool_http_rate_limited: "Provider usage or rate limit reached", tool_http_failed: "Provider request failed", search_response_invalid: "Unsupported search result format",
  tool_budget_exceeded: "Tool call limit reached", search_budget_exceeded: "Search limit reached", source_read_budget_exceeded: "External reading limit reached",
  tool_text_budget_exceeded: "Tool text limit reached for this turn", source_response_too_large: "Source response too large", source_parse_budget_exceeded: "Page parsing limit reached",
  invalid_tool_call: "Incomplete tool call", invalid_tool_arguments: "Invalid tool arguments", unknown_tool: "Tool unavailable", tool_call_id_conflict: "Duplicate tool call ID",
};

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
  const toolsRunning = state.tools.some(tool => tool.status === "started");
  return <>
    {!!activityCount && <details className="tool-activity" data-running={toolsRunning} open={toolsRunning}>
      <summary>Tool activity · {activityCount}{state.tools.some(tool => tool.status === "started") ? " · Running" : ""}</summary>
      <ul>{hosted.map(({ id, action, status }, index) => <li key={id ?? `hosted-${index}`} role="status">
        {state.transcript?.protocol === "siwc" ? "OpenAI" : "Provider"} · {action ? { search: "Web search", open_page: "Open search result", find_in_page: "Find on page" }[action.type] : "Web tool"}
        {" · "}{status ? hostedStatuses[status] : "Recorded by provider"}
        {action?.type === "search" && <div>{action.queries?.join(", ") || action.query}</div>}
        {action?.type === "find_in_page" && <div>{action.pattern}</div>}
        {action && action.type !== "search" && action.url && <div>{action.url}</div>}
      </li>)}{state.tools.map((tool, index) => <li key={`${tool.callId}:${index}`} role="status">
        {toolNames[tool.name] ?? "Unsupported tool"} · {statuses[tool.status]}
        {tool.errorCode && <span title={tool.errorCode}> · {toolErrors[tool.errorCode] ?? "Tool use restricted"}</span>}
      </li>)}</ul>
    </details>}
    {!!sources.length && <details className="external-sources">
      <summary>Tool sources and history · {sources.length}</summary>
      {sources.map(source => <div className="material-card" key={`${source.turnId}:${source.id}`}>
        <a className="external-source-title" href={source.finalUrl} target="_blank" rel="noopener noreferrer">{source.label} · {source.title || source.finalUrl}</a>
        <div>{source.kind === "search_summary" ? "Search summary · Full text not read" : source.kind === "material_excerpt" ? "Local excerpt" : "Text read"}
          {source.truncated ? " · Truncated" : ""}{source.turnId !== state.turnId ? " · From a previous turn" : ""}
          {!used.some(item => item.id === source.id && item.turnId === source.turnId) ? " · Delivery to model unconfirmed" : ""}</div>
        <div>Characters {source.range.start}–{source.range.end} / {source.range.total} · {new Date(source.capturedAt).toLocaleString("en-US", { hour12: false })}</div>
        <div>Version · {source.version.match === "same" ? "Matches target" : source.version.match === "different" ? "Differs from target" : "Unknown"}{source.version.detected ? ` (${source.version.detected})` : ""}</div>
        <details className="material-detail"><summary>View saved excerpt</summary><pre tabIndex={0}>{source.text}</pre></details>
      </div>)}
    </details>}
  </>;
}
