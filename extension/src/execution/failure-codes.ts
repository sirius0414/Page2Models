/** Carries a stable application code for callers to classify without raw diagnostics. */
export class ExecutionError extends Error {
  constructor(public readonly code: string) { super(code); this.name = "ExecutionError"; }
}

/** Shared allowlist for runner error classification and repository event validation.
 * These are fixed, user-actionable categories, never raw provider or tool exception text. */
export const EXECUTION_FAILURE_CODES = [
  "fast_tool_call_received", "think_tools_unavailable", "think_search_unconfigured", "think_read_permission_required",
  "agent_round_budget_exceeded", "agent_tool_budget_exceeded", "agent_input_budget_exceeded", "tool_output_budget_exceeded",
  "tool_call_id_conflict", "invalid_tool_call", "invalid_tool_arguments", "tool_execution_failed", "history_write_failed",
  "provider_invalid_tool_call", "provider_tool_call_mismatch", "provider_invalid_transcript", "provider_stream_incomplete",
  "chat_stream_incomplete", "chat_finish_reason_invalid", "chat_unexpected_content_type", "provider_unexpected_content_type",
  "provider_protocol_error", "provider_output_budget_exceeded", "provider_event_budget_exceeded",
  "unsupported_tool_call", "unpaired_tool_calls", "invalid_provider_transcript", "unsupported_provider_output", "api_key_missing", "input_budget_exceeded", "invalid_provider_request",
  "api_key_required", "api_permission_required", "connection_unavailable", "legacy_connection_read_only",
  "attachment_budget_exceeded", "attachment_input_unsupported", "attachment_not_found",
  "response_empty_output", "hosted_web_search_unavailable", "reasoning_effort_unsupported",
  "credential_storage_failed", "credential_restore_invalid", "credential_rotation_interrupted",
] as const;
