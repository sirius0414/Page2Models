/** Centralize settings routes and recovery destinations without depending on rendered translations. */
/** Panels hosted within the same execution document. */
export type SettingsPage = "home" | "connections" | "permissions" | "help";

/** Shared headings and introductions, checked against every settings route. */
export const settingsPages = {
  home: { title: "Settings", description: "Choose a provider and manage page access." },
  connections: { title: "Connections and models", description: "Manage providers and set a default for new chats." },
  permissions: { title: "Page access", description: "Manage access to this document and remembered sites." },
  help: { title: "Help and advanced", description: "Tips, shortcuts and troubleshooting." },
} satisfies Record<SettingsPage, { title: string; description: string }>;

/** Route actionable failures without interpreting translated notice text. */
export function settingsForError(code: string): Exclude<SettingsPage, "home"> | null {
  if (["api_key_required", "api_key_missing", "api_permission_required", "connection_unavailable", "legacy_connection_read_only", "think_tools_unavailable", "hosted_web_search_unavailable",
    "credential_storage_failed",
    "auth_required", "session_binding_mismatch", "model_unavailable"].includes(code)) return "connections";
  return null;
}
