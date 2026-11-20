/** Centralize settings routes and recovery destinations without depending on rendered translations. */
/** Panels hosted within the same execution document. */
export type SettingsPage = "home" | "connections" | "tools" | "permissions" | "help";

/** Shared headings and introductions, checked against every settings route. */
export const settingsPages = {
  home: { title: "设置", description: "连接你的模型，按需管理阅读与搜索。" },
  connections: { title: "连接与模型", description: "管理订阅与 API，为新对话选择默认连接。" },
  tools: { title: "搜索与工具", description: "查看当前对话的搜索方式，管理自定义 API 的 Brave 搜索。" },
  permissions: { title: "网页权限", description: "管理当前文档与已记住的站点。" },
  help: { title: "帮助与高级", description: "使用说明、快捷键与故障排查。" },
} satisfies Record<SettingsPage, { title: string; description: string }>;

/** Route actionable failures without interpreting translated notice text. */
export function settingsForError(code: string): Exclude<SettingsPage, "home"> | null {
  if (["think_search_unconfigured", "think_read_permission_required"].includes(code)) return "tools";
  if (["api_key_required", "api_key_missing", "api_permission_required", "connection_unavailable", "think_tools_unavailable", "hosted_web_search_unavailable",
    "credential_storage_failed", "credential_restore_invalid", "credential_rotation_interrupted",
    "sign_in_required", "auth_required", "invalid_grant", "session_binding_mismatch", "model_unavailable"].includes(code)) return "connections";
  return null;
}
