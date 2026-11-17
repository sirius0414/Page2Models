/** Stable tool failure category, kept separate from transport errors and response bodies. */
export class ToolError extends Error {
  constructor(public readonly code: string) { super(code); this.name = "ToolError"; }
}

/** Only these categories may be exposed in model-visible tool failures. */
export const TOOL_ERROR_CODES = new Set([
  "invalid_tool_call", "invalid_tool_arguments", "unknown_tool", "tool_call_id_conflict", "tool_cancelled",
  "tool_budget_exceeded", "tool_text_budget_exceeded", "search_budget_exceeded", "source_read_budget_exceeded",
  "search_configuration_missing", "external_permission_required", "search_query_restricted", "source_url_restricted",
  "source_not_registered", "material_not_found", "source_range_invalid", "source_content_type_unsupported",
  "source_private_or_pdf_unsupported", "source_unreadable", "source_parse_budget_exceeded", "source_response_too_large",
  "tool_network_error", "tool_timeout", "tool_http_auth", "tool_http_rate_limited", "tool_http_failed",
  "search_response_invalid", "source_redirect_restricted", "invalid_external_source", "tool_execution_failed",
]);
