import { feedbackUrl, privacyPolicyUrl } from "./project-links";
/** Execution-page entry point: coordinates authentication, persisted conversations, page reads, and UI state. */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createSubscription } from "./auth/subscription";
import type { TokenStatus } from "./auth/token-session";
import { ProtocolError } from "./auth/protocol";
import { readSettings, writeSettings } from "./storage/local-value";
import { storeEdition } from "./edition";
import { credentialVault } from "./auth/credential-vault";
import { SendConfirmation, type SendDisclosure, type SendTarget } from "./ui/send-disclosure";
import { CredentialSettings } from "./ui/credential-settings";
import { ExecutionOwner } from "./execution/owner";
import { TurnRepository } from "./execution/repository";
import { TaskRunner } from "./execution/runner";
import { prepareContext } from "./execution/context";
import { ExecutionError, type SessionRecord, type TurnRecord, type TurnStatus } from "./execution/types";
import { Diagnostics } from "./diagnostics";
import { CopyButton } from "./ui/markdown";
import { AnswerWithSources } from "./ui/answer-with-sources";
import { MaterialCard, TurnMaterials } from "./ui/materials";
import { ConnectionsSettings, connectionStore } from "./ui/connections";
import { credentials, type ConnectionRevision } from "./providers/connections";
import { createProviderAdapter } from "./providers/adapter";
import { ReasoningPicker, effortLabels } from "./ui/reasoning-picker";
import { executeMode } from "./execution/agent";
import { validateSendConnection, requireApiPermission } from "./execution/preflight";
import { ToolRunner } from "./tools/runner";
import { ToolError } from "./tools/types";
import { ToolEvidence, sourceReferences } from "./ui/tool-evidence";
import type { AgentState } from "./execution/agent-state";
import { MaterialError, sameDocument, snapshotMaterials, type MaterialSnapshot, type DraftState } from "./materials/types";
import { grantCurrentDocument, rememberSite, listSites, revokeSite, revokeDocument,
  peekSelections, acknowledgeSelections, discardPendingSelection, subscribePageChanges, type PageInfo } from "./pages/bridge";
import { authorizeSelectedPages, captureSelectedPage, listPageTabs, reopenSelectedPage, watchSidebarContext,
  type SidebarContext, type SidebarScreenshot } from "./pages/sidebar-bridge";
import { snapshotAttachments, type AttachmentRef, type SharedPage } from "./materials/attachments";
import { ChatMenu, ComposerAddMenu, ContextTray, type ContextItem } from "./ui/sidebar-controls";
import { TurnAttachments } from "./ui/turn-attachments";
import { resolvePages, screenshotFile, sharedPage } from "./ui/composer-context";
import "./ui/markdown.css";
import "./app.css";
import "./ui/connections.css";
import { settingsPages, settingsForError, type SettingsPage } from "./ui/settings-navigation";

// Services live for this document; changing the visible panel does not recreate credentials or execution state.
const diagnostics = new Diagnostics();
let credentialRecoveryError: string | undefined;
let owner: ExecutionOwner | null = null;
let repository: TurnRepository;
let runner: TaskRunner | undefined;
let notify = () => {};
let closing = false;
let actionInFlight = false;
const inExtension = typeof chrome !== "undefined" && !!chrome.runtime?.id;
const hasPageBridge = inExtension && typeof chrome.runtime?.sendMessage === "function";
const subscription = storeEdition ? undefined : createSubscription(diagnostics, () => notify());
const signedOut: TokenStatus = { state: "signed_out", expiresAt: null, nextRefreshAt: null, refreshCount: 0 };
// Translate stable state codes at the UI boundary so persistence and diagnostics remain locale-independent.
const statusText: Record<TokenStatus["state"], string> = {
  signed_out: "未连接", ready: "订阅已连接", refreshing: "正在续期", cooldown: "续期暂不可用，等待重试", expired: "登录已过期", revoking: "正在撤销会话", blocked: "连接需要修复",
};
const turnText: Record<TurnStatus, string> = {
  queued: "已保存，等待执行", running: "正在回答", completed: "已完成", cancelled: "已停止", failed: "请求失败", interrupted: "执行已中断，未自动重发",
};
/** Expose codes from typed application errors while redacting untyped exceptions. */
function safeError(error: unknown): string {
  const authCode = subscription?.tokenErrorCode(error);
  if (authCode) return authCode;
  return error instanceof ProtocolError || error instanceof ExecutionError || error instanceof MaterialError || error instanceof ToolError ? error.code : "unexpected_error_redacted";
}
/** Map recoverable failures to guidance while keeping diagnostic codes available for unknown cases. */
function message(code: string): string {
  const messages: Record<string, string> = {
    attachment_type_unsupported: "文件格式或内容不匹配。请选择图片、UTF-8 文本、代码、CSV 或 PDF。",
    attachment_size_invalid: "请选择非空且不超过 8 MiB 的文件。",
    attachment_text_encoding: "文本文件须使用 UTF-8 编码。",
    invalid_attachment: "附件格式无效，请重新选择文件。",
    attachment_budget_exceeded: "本轮附件与相关历史文件超过 16 MiB，请移除部分附件或新建对话。",
    attachment_not_found: "找不到已保存的附件，请重新添加。",
    attachment_input_unsupported: "此模型服务拒绝了图片或文件输入。请将问题和附件放回输入框后调整。",
    invalid_shared_pages: "选择的页面过多或已失效，请检查标签页列表。",
    credential_storage_failed: "凭据保存或恢复失败，请检查浏览器存储后重试。尚未确认保存成功。",
    credential_restore_invalid: "保存的登录信息不完整，请重新登录；对话和草稿仍保留。",
    credential_rotation_interrupted: "上次令牌更新或退出过程被中断，无法确认会话状态，请重新登录。",
    think_tools_unavailable: "此连接未启用工具能力。请配置支持工具的连接，或手动选择 Fast；草稿已保留。",
    hosted_web_search_unavailable: "服务提示当前模型或工作区不支持托管网页搜索。可选择 Fast 继续提问，或在新对话中使用支持该工具的模型。",
    reasoning_effort_unsupported: "当前服务不支持所选的思考强度。将问题放回输入框，改选「默认」或其他档位后重新发送。",
    api_key_required: "原连接的 API Key 尚未恢复。请在设置中填写，历史和绑定模型保持不变。",
    legacy_connection_read_only: "此旧连接仅支持查看历史。请添加 Responses API 连接并新建对话。",
    connection_unavailable: "会话绑定的原连接不可用。请恢复该连接；不会自动改用其他服务。",
    api_permission_required: "原模型地址的访问权限缺失。请在浏览器扩展设置中恢复该地址的权限。",
    fast_tool_call_received: "Fast 收到意外工具调用，已停止且未执行工具。请检查服务协议，或在下一轮主动选择 Think。",
    tool_protocol_error: "工具调用不符合所选协议，已停止；不会降级为 Fast。",
    tool_round_budget_exceeded: "已达到 Think 的工具往返预算，保留已有内容与真实来源。",
    tool_call_budget_exceeded: "已达到 Think 的工具调用预算，保留已有内容与真实来源。",
    agent_round_budget_exceeded: "已达到 Think 的 6 轮工具往返预算，保留已有内容与真实来源。",
    agent_tool_budget_exceeded: "已达到 Think 的 12 次工具调用预算，保留已有内容与真实来源。",
    agent_input_budget_exceeded: "继续推理所需的材料与工具记录超过输入预算，本轮已停止。",
    tool_output_budget_exceeded: "工具结果超过本轮文本预算，已停止继续推理；保存的读取范围仍可查看。",
    api_key_missing: "原 API 连接缺少可用密钥，请在设置中恢复。",
    response_empty_output: "服务返回完成事件，但没有回答或工具调用，本轮未标为成功。",
    invalid_tool_call: "服务返回的工具调用不完整或不一致，本轮已停止。",
    invalid_tool_arguments: "工具参数无法解析或不符合约束，未执行该工具。",
    unsupported_tool_call: "模型请求了未开放的工具，已阻止执行。",
    unpaired_tool_calls: "工具调用与结果无法完整配对，本轮已停止。",
    invalid_provider_transcript: "服务的工具续传记录不兼容，本轮已停止。",
    unsupported_provider_output: "服务返回不支持的响应类型，本轮已停止。",
    page_permission_required: "读取当前网页需要访问权限。草稿已保留，可再次发送。",
    page_permission_denied: "浏览器未授予网页访问权限。草稿已保留，可再次发送。",
    page_permission_revoked: "网页访问权限已撤销。草稿已保留，可再次发送。",
    page_document_changed: "当前网页已切换或重新加载。请核对页面后再次发送，草稿已保留。",
    page_capture_gesture_required: "请在要截图的网页点击 Chrome 工具栏上的 Page2Models 图标，再从「＋」选择截图。",
    page_capture_view_changed: "网页的滚动位置、缩放或视口已变化，请重新框选。",
    page_capture_too_large: "裁图过大，请缩小选框后重试。",
    page_loading: "页面仍在加载，请完成加载后再试；草稿已保留。",
    page_unavailable: "来源标签已关闭或不可访问；草稿和保存摘录仍保留。",
    selection_lost: "选区已消失，请回到原文重新选择。已有草稿未变。",
    selection_changed: "选区已变化，未加入可能错误的引用。请重新选择。",
    selection_unsupported: "该选区无法可靠采集，请在普通正文或代码块中重新选择。",
    page_selection_changed: "原选区已变化，请回到原文重新选择。",
    page_selection_queue_full: "待处理引用过多，请先处理草稿后再添加。",
    page_budget_exceeded: "内容超过读取预算，未截断发送。请切换到篇幅较小的文档后重试。",
    page_node_budget_exceeded: "页面结构超过安全读取预算，未发送。请切换到结构较简单的文档后重试。",
    material_scope_incomplete: "材料读取范围不完整，本轮未发送。请明确选择较小范围后重试。",
    material_document_mismatch: "材料与本轮文档身份不匹配，已阻止发送；草稿已保留。",
    material_not_found: "本轮所需的历史材料不可用，已停止请求，未冒用其他来源。",
    page_changed: "页面已切换，本轮未发送。请核对当前文档后重试，草稿已保留。",
    document_changed: "文档身份已变化，本轮未发送。请重新确认当前文档，草稿已保留。",
    page_unsupported: "当前页面不支持正文读取。请打开普通 HTML 技术文档；草稿已保留。",
    page_incomplete: "页面包含尚未读取的区域，本轮已停止。请展开或加载完整内容后重试，或打开内容完整的 HTML 文档。",
    page_too_large: "页面超过本轮读取预算，未截断发送。请切换到篇幅较小的文档后重试。",
    page_empty: "没有取得可用正文，本轮未发送，草稿已保留。",
    page_read_failed: "无法读取当前页面，请检查页面和浏览器访问权限；草稿已保留。",
    page_bridge_unavailable: "网页读取服务暂不可用，请重新打开扩展；草稿已保留。",
    material_incomplete: "材料读取范围不完整，本轮未发送。请明确选择较小范围后重试。",
    material_storage_budget_exceeded: "引用材料超过本机单次保存预算，请移除部分引用；问题已保留。",
    sign_in_required: "请重新登录。历史和会话绑定已保留。",
    refresh_not_due: "尚未到允许续期的时点，请等待页面显示的续期时间。",
    invalid_grant: "刷新会话已失效，请使用原注册重新登录。",
    subscription_scope_missing: "该账号未授予套餐使用权限。",
    subscription_scope_not_granted: "该账号未授予套餐使用权限。",
    session_binding_mismatch: "当前账号或模型与旧会话不同，请恢复原连接或新建会话。",
    execution_owner_lost: "此页面没有执行权，请回到正在执行的页面。",
    subscription_usage_limited: "订阅额度受限，请在 ChatGPT 设置中查看用量。",
    responses_http_429: "订阅请求受到额度或频率限制，请稍后手动重试。",
    authorization_cancelled: "授权已取消。",
    stream_ended_without_response_completed: "响应流已结束，但未收到服务端的完成确认；本轮未完成。",
    auth_required: "连接需要重新验证。请退出后使用原注册登录；历史已保留。",
    usage_limited: "请求受到额度或频率限制，请在模型服务中查看用量后手动重试。",
    provider_unavailable: "服务暂不可用或网络中断，请稍后手动重试。",
    provider_rejected: "服务拒绝了当前请求，请检查账号授权和模型能力。",
    stream_incomplete: "本轮回复未完整结束；旧记录未区分具体原因。",
    responses_unexpected_content_type: "服务返回的响应类型不符合流式协议，未能开始读取回答。请检查接口兼容性。",
    invalid_sse_json: "回复事件包含无效 JSON，已停止解析；本轮未完成。",
    invalid_sse_encoding: "回复流包含无效的 UTF-8 编码，已停止解析；本轮未完成。",
    missing_response_stream: "服务未返回可读取的响应正文，本轮没有完成。",
    response_failed: "服务端明确报告本次生成失败，本轮没有完成。",
    response_error: "服务端返回了错误事件，本轮没有完成。",
    response_incomplete: "服务端明确报告生成未完成，本轮未判定为成功。",
    responses_stream_interrupted: "读取回复流时发生传输错误，本轮未完成。",
    response_event_budget_exceeded: "单个回复事件超过本地处理上限，已停止解析。",
    response_output_budget_exceeded: "回复文本超过本地接收上限，已停止接收。",
    output_budget_exceeded: "回复文本超过本地历史保存上限，已停止接收。",
    input_budget_exceeded: "问题、材料与历史合计超过 100,000 字符输入预算，本轮未发送且未截断。请精简问题、减少引用、切换到较短文档或新建会话；历史仍保留。",
    model_unavailable: "绑定模型不在当前账号的可用目录中，请修复原连接或新建会话。",
    authorization_cleanup_unconfirmed: "未能接管授权会话，远端撤销也未确认。请在 ChatGPT 设置中断开此应用。",
    token_exchange_timeout: "授权码交换超过 25 秒。请检查网络后重新登录；不会自动重用本次授权码。",
    token_exchange_network_error: "浏览器未能完成授权码交换。请检查网络、代理和扩展访问权限后重新登录。",
    token_exchange_browser_invocation_error: "浏览器调用授权接口失败。请重新构建并在扩展管理页重新加载 Page2Models 后再登录。",
    refresh_timing_invalid: "续期令牌在验证期间已到刷新时间或过期，自动续期已暂停。请检查系统时间后重新登录。",
    request_timeout: "回答超时，已保留收到的内容。可以将问题放回输入框后重新发送。",
    execution_context_lost: "上次回答因执行页面关闭而中断，已保留收到的内容。",
    history_unavailable: "无法打开本机历史存储，请检查浏览器的存储权限。",
    history_write_failed: "历史保存失败，本轮已停止。请检查扩展存储空间。",
  };
  return messages[code] ?? `操作未完成（${code}）。`;
}
// Token deadlines are absolute timestamps; format them only when presenting diagnostics.
const time = (value: number | null) => value ? new Date(value).toLocaleTimeString("zh-CN", { hour12: false }) : "—";

// Share one pending ownership attempt between initialization and manual recovery clicks.
let claimPromise: Promise<boolean> | undefined;
/** Acquire the exclusive execution lease and mark unfinished persisted turns as interrupted before accepting work. */
function claim(): Promise<boolean> {
  if (owner?.held) return Promise.resolve(true);
  if (claimPromise) return claimPromise;
  claimPromise = (async () => {
    const candidate = await ExecutionOwner.acquire();
    if (!candidate) { diagnostics.record("owner", "info", "another_execution_page_active"); return false; }
    if (closing) { await candidate.release(); return false; }
    const candidateRunner = new TaskRunner({ repository, owner: candidate, onChange: () => notify() });
    try {
      await candidateRunner.recover();
      if (inExtension) {
        await credentialVault.open();
        credentials.restore();
        credentialRecoveryError = undefined;
        try { await subscription?.tokens.restore(); }
        catch (error) { credentialRecoveryError = safeError(error); }
      }
      if (closing) { await candidate.release(); return false; }
    }
    catch (error) { credentials.clear(); subscription?.tokens.clear(); credentialVault.dispose(); await candidate.release(); throw error; }
    owner = candidate; runner = candidateRunner;
    diagnostics.record("owner", "pass", "exclusive_owner_acquired");
    diagnostics.record("recovery", "pass", "unfinished_turns_interrupted_no_replay");
    return true;
  })().finally(() => { claimPromise = undefined; });
  return claimPromise;
}

/** Keep chat, settings, and history in one mounted execution document. */
function App() {
  // Navigation and focus refs preserve keyboard access when switching between mounted panels.
  const [view, setView] = useState<"chat" | "settings" | "history" | "materials">("chat");
  const [settingsPage, setSettingsPage] = useState<SettingsPage>("home");
  const [focusConnection, setFocusConnection] = useState<{ id: string; request: number }>();
  const settingsScroll = useRef<HTMLDivElement>(null);
  const auxiliaryTitle = useRef<HTMLHeadingElement>(null);
  const [showLatest, setShowLatest] = useState(false);
  const messageScroll = useRef<HTMLDivElement>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const settingsTitle = useRef<HTMLHeadingElement>(null);
  const followLatest = useRef(true);
  // Runtime readiness is separate from credentials and from the connection pinned to an existing session.
  const [ready, setReady] = useState(false);
  const [active, setActive] = useState(false);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState(subscription?.tokens.status() ?? signedOut);
  const [models, setModels] = useState<{ id: string; label: string }[]>([]);
  const [model, setModel] = useState("");
  const [connections, setConnections] = useState<ConnectionRevision[]>([]);
  const [connectionId, setConnectionId] = useState(storeEdition ? "" : "siwc");
  const [rememberDevice, setRememberDevice] = useState(false);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [sessionId, setSessionId] = useState<string>(crypto.randomUUID());
  const activeSession = useRef(sessionId);
  activeSession.current = sessionId;
  const [turns, setTurns] = useState<TurnRecord[]>([]);
  const [historySession, setHistorySession] = useState<string | null>(null);
  // State drives rendering; refs expose the latest draft to asynchronous selection and storage callbacks.
  const [draftState, setDraftState] = useState<DraftState & { sessionId: string }>({ sessionId, text: "", materials: [] });
  const { text: draft, materials: draftMaterials, mode = "fast", reasoningEffort } = draftState;
  const [savedMaterials, setSavedMaterials] = useState<MaterialSnapshot[]>([]);
  const [agentStates, setAgentStates] = useState<AgentState[]>([]);
  const draftValue = useRef(draftState);
  const draftWrites = useRef<Promise<void>>(Promise.resolve());
  // Page revisions discard late bridge responses after navigation or a newer refresh request.
  const [sendRequest, setSendRequest] = useState<SendDisclosure>();
  const [currentPage, setCurrentPage] = useState<PageInfo | null>(null);
  const [tabs, setTabs] = useState<PageInfo[]>([]);
  const [selection, setSelection] = useState<MaterialSnapshot | null>(null);
  const dismissedSelection = useRef<string | undefined>(undefined);
  const [screenPreview, setScreenPreview] = useState<SidebarScreenshot | null>(null);
  const sidebar = useRef<SidebarContext | null>(null);
  const captureInFlight = useRef(false);
  const [sendAfterCapture, setSendAfterCapture] = useState(false);
  const queuedScreenSend = useRef(false);
  const [pendingSelection, setPendingSelection] = useState<PageInfo | null>(null);
  const [sites, setSites] = useState<string[]>([]);
  const [pageBusy, setPageBusy] = useState(false);
  const [pageError, setPageError] = useState("");
  const pageRevision = useRef(0);
  const inboxBusy = useRef(false);
  const [draftSession, setDraftSession] = useState<string | null>(null);
  const [notice, setNoticeText] = useState("");
  const [noticeTarget, setNoticeTarget] = useState<Exclude<SettingsPage, "home"> | null>(null);
  function setNotice(text: string) { setNoticeText(text); setNoticeTarget(null); }
  function reportError(code: string) { setNoticeText(message(code)); setNoticeTarget(settingsForError(code)); }
  const [records, setRecords] = useState(diagnostics.records());
  const [running, setRunning] = useState(false);
  const [revision, setRevision] = useState(0);
  const session = sessions.find(value => value.id === sessionId);
  const hasTokens = !["signed_out", "revoking", "blocked"].includes(status.state);
  const hasCredentials = !!status.clientId;
  const refreshStatus = subscription?.scheduler.status();
  // Existing sessions resolve their original connection and model; defaults apply only to new sessions.
  const selectedConnectionId = session ? (session.binding.connectionRevisionId.startsWith("siwc:") ? "siwc" : session.binding.connectionRevisionId) : connectionId;
  const apiConnection = connections.find(item => item.id === selectedConnectionId && !item.deleted);
  const usesSubscription = !storeEdition && selectedConnectionId === "siwc";
  const selectedModel = session?.binding.modelId ?? (usesSubscription ? model : apiConnection?.modelId ?? "");
  const modelAvailable = usesSubscription ? models.some(item => item.id === selectedModel) : !!apiConnection && apiConnection.modelId === selectedModel;
  const accountMatches = !session || (usesSubscription ? session.binding.accountRegistrationId === `${status.clientId}:${status.subject}` : session.binding.accountRegistrationId === apiConnection?.accountRegistrationId);
  const connectionReady = usesSubscription ? hasTokens : apiConnection?.protocol === "responses" && credentials.has(apiConnection.id);
  // History and draft must both belong to this session before a send can consume either snapshot.
  const canSend = ready && active && !pending && !running && connectionReady && modelAvailable && accountMatches &&
    !pageBusy && draftSession === sessionId && historySession === sessionId;
  const selectedPages = draftState.sharedPages ?? [];
  const resolved = useMemo(() => resolvePages(draftState.sharedPages ?? [], tabs, savedMaterials),
    [draftState.sharedPages, tabs, savedMaterials]);
  const attachments = draftState.attachments ?? [];
  const editing = active && ready && !running && !pending && !pageBusy && draftSession === sessionId;
  const hasDraft = !!draft.trim() || draftMaterials.length > 0 || attachments.length > 0 || !!selection;
  const liveSelection = selection && !draftMaterials.some(item => item.id === selection.id) ? selection : null;
  const contextKey = JSON.stringify(resolved.map(({ page, live, snapshot }) =>
    [page.identity, live ? "live" : snapshot?.id ?? "missing"]));
  const sendTarget: SendTarget | undefined = canSend ? {
    contextKey: sendRequest?.probe ? JSON.stringify(currentPage?.identity) : contextKey, connectionId: selectedConnectionId, modelId: selectedModel, sessionId,
    accountId: usesSubscription ? `${status.clientId}:${status.subject}` : apiConnection!.accountRegistrationId,
  } : undefined;
  const connectionHint = !inExtension ? "当前为界面预览，请在扩展中使用。"
    : !ready ? (notice ? "初始化未完成，请查看设置。" : "正在恢复会话…")
    : !active ? "另一页面正在使用连接，此页可查看历史。"
    : (storeEdition && selectedConnectionId === "siwc" || apiConnection?.protocol === "chat-completions") ? "此旧连接仅支持查看历史。请添加 Responses API 连接并新建对话。"
    : !usesSubscription ? (!apiConnection ? "请在设置中添加 Responses API 连接。" : !connectionReady ? "请在设置中恢复原 API Key。" : "")
    : !hasCredentials ? "登录或配置 API 后即可开始对话。"
    : !hasTokens || status.state === "expired" ? "连接需要恢复，请前往设置。"
    : !accountMatches ? "当前账号与此会话不一致，请前往设置。"
    : !modelAvailable ? "当前模型不可用，请前往设置。"
    : refreshStatus?.state === "paused" ? "自动续期已暂停，请前往设置。"
    : status.state === "cooldown" ? "连接暂时受限，请稍后重试。" : "";

  /** Resume following streamed output after the user explicitly returns to the newest message. */
  function scrollToLatest() {
    const element = messageScroll.current;
    if (element) element.scrollTop = element.scrollHeight;
    followLatest.current = true;
    setShowLatest(false);
  }

  // Focus the newly visible panel, falling back to usable controls when the composer is disabled.
  useEffect(() => {
    if (view === "settings") settingsTitle.current?.focus();
    else if (view !== "chat") auxiliaryTitle.current?.focus();
    else if (!promptInput.current?.disabled) promptInput.current?.focus();
    else (stopButton.current ?? settingsButton.current)?.focus();
  }, [view, settingsPage, draftSession]);

  // Streaming must not pull a reader away from older messages they deliberately scrolled to.
  useEffect(() => {
    if (view === "chat" && followLatest.current) scrollToLatest();
  }, [turns, view]);

  // Grow the composer with its draft, then scroll within the textarea at its height limit.
  useEffect(() => {
    const input = promptInput.current;
    if (input && view === "chat") {
      input.style.height = "auto";
      input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
    }
  }, [draft, view]);

  // Only the exclusive owner restores credentials; history remains readable in other pages.
  useEffect(() => {
    let mounted = true;
    notify = () => { if (mounted) setRevision(value => value + 1); };
    void (async () => {
      try {
        repository = await TurnRepository.open();
        if (!mounted) { repository.close(); return; }
        const acquired = await claim();
        setActive(acquired);
        setRememberDevice(credentialVault.rememberDevice);
        if (inExtension) {
          const saved = await readSettings(chrome.storage.local, storeEdition ? ["activeSessionId", "defaultConnectionId"] : ["activeSessionId", "defaultConnectionId", "defaultSubscriptionModel"]);
          if (typeof saved.activeSessionId === "string") setSessionId(saved.activeSessionId);
          const storedConnections = await connectionStore.list();
          setConnections(storedConnections);
          // A retired or missing default must not silently redirect a new question to a different provider.
          if (typeof saved.defaultConnectionId === "string") {
            setConnectionId(storeEdition && saved.defaultConnectionId === "siwc" ? "" : saved.defaultConnectionId);
          }
          if (!storeEdition && typeof saved.defaultSubscriptionModel === "string") setModel(saved.defaultSubscriptionModel);
          if (acquired && subscription?.tokens.status().clientId) {
            try { await loadModels(typeof saved.defaultSubscriptionModel === "string" ? saved.defaultSubscriptionModel : ""); }
            catch (error) { reportError(safeError(error)); }
            if (!closing) subscription?.scheduler.start();
          }
        }
        if (inExtension) subscription?.initialize(stage => {
          diagnostics.record("authorization", "info", stage);
          if (stage === "remote_revocation_unconfirmed") setNotice(message("authorization_cleanup_unconfirmed"));
          notify();
        });
        if (credentialRecoveryError) reportError(credentialRecoveryError);
        setReady(true); notify();
      } catch (error) { reportError(safeError(error)); }
    })();
    // Only the owner advances refresh scheduling; all pages may update displayed runtime status.
    const interval = setInterval(() => {
      if (owner?.held && !closing) subscription?.scheduler.tick();
      setStatus(subscription?.tokens.status() ?? signedOut);
      setRunning(runner?.busy ?? false);
    }, 1000);
    return () => { mounted = false; clearInterval(interval); notify = () => {}; };
  }, []);

  // Discard reads that finish after session navigation or a newer repository refresh.
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void Promise.all([repository.listSessions(), repository.listTurns(sessionId), repository.listMaterials(sessionId), repository.listAgentStates(sessionId)]).then(([history, messages, materials, agents]) => {
      if (!cancelled) { setSessions(history); setTurns(messages); setSavedMaterials(materials); setAgentStates(agents); setHistorySession(sessionId); }
    }).catch(() => setNotice("无法读取历史，请检查扩展存储空间。"));
    setStatus(subscription?.tokens.status() ?? signedOut); setRunning(runner?.busy ?? false); setRecords(diagnostics.records());
    return () => { cancelled = true; };
  }, [ready, revision, sessionId]);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    setDraftSession(null);
    // Restore after queued writes so switching sessions cannot resurrect an older draft.
    const writesBeforeRestore = draftWrites.current;
    void repository.getDraftState(sessionId, writesBeforeRestore).then(async value => {
      if (cancelled) return;
      if (value.sharedPages === undefined) {
        const previous = (await repository.listSessions()).some(item => item.id === sessionId);
        const available = !previous && hasPageBridge ? await listPageTabs().catch(() => [] as PageInfo[]) : [];
        const page = available.find(tab => tab.tabActive);
        if (cancelled) return;
        value = { ...value, sharedPages: page ? [sharedPage(page)] : [] };
        if (active) await persistDraft(value, sessionId);
      }
      if (!cancelled) { showDraft(value, sessionId); setDraftSession(sessionId); }
    }).catch(() => setNotice("无法恢复草稿，请检查扩展存储。"));
    if (active && inExtension) void chrome.storage.local.set({ activeSessionId: sessionId }).catch(() => setNotice("最近会话尚未保存，扩展存储写入失败。"));
    return () => { cancelled = true; };
  }, [ready, sessionId, active]);

  function showDraft(value: DraftState, id: string) {
    const current = { ...value, sessionId: id };
    draftValue.current = current;
    setDraftState(current);
  }

  /** Snapshot and serialize draft writes so slow storage cannot overwrite newer typing or citations. */
  function persistDraft(value: DraftState, id = sessionId): Promise<void> {
    const frozen = structuredClone(value);
    const write = draftWrites.current.catch(() => {}).then(() => repository.saveDraftState(id, frozen));
    draftWrites.current = write;
    return write;
  }

  /** Accept edits only after this session has restored its draft and acquired execution ownership. */
  function updateDraft(changes: Partial<DraftState>) {
    if (!active || !ready || draftSession !== sessionId) return;
    const updated = { ...draftValue.current, ...changes };
    showDraft(updated, sessionId);
    void persistDraft(updated).catch(() => setNotice("草稿尚未保存，扩展存储写入失败。"));
  }

  /** Refresh page identity and permissions without capturing page contents. */
  async function refreshPage() {
    if (!hasPageBridge) return;
    const request = ++pageRevision.current;
    try {
      const available = await listPageTabs();
      const page = available.find(tab => tab.tabActive) ?? null;
      if (request === pageRevision.current) { setCurrentPage(page); setTabs(available); setPageError(""); }
    } catch (error) {
      if (request === pageRevision.current) { setCurrentPage(null); setTabs([]); setPageError(message(safeError(error))); }
    }
  }

  /** Merge queued selections into the draft and acknowledge delivery only after durable storage. */
  async function receiveSelections() {
    if (!hasPageBridge || !active || !ready || draftSession !== sessionId || pending || running || actionInFlight || inboxBusy.current) return;
    inboxBusy.current = true;
    const receivingSession = sessionId;
    try {
      const inbox = await peekSelections();
      if (activeSession.current !== receivingSession || actionInFlight) return;
      setPendingSelection(inbox.pending ?? null);
      if (inbox.error) setNotice(message(inbox.error));
      if (!inbox.items.length) return;
      const value = draftValue.current;
      if (value.sessionId !== receivingSession) return;
      const materials = snapshotMaterials([...new Map([...value.materials, ...inbox.items.map(item => item.material)].map(item => [item.id, item])).values()]);
      // Update the in-memory draft before awaiting the serial write queue, so
      // typing during storage work always includes the newly appended citations.
      const updated = { ...value, materials };
      showDraft(updated, receivingSession);
      await persistDraft(updated, receivingSession);
      // Failed persistence leaves delivery pending; merging by material version ID makes a later retry safe.
      await acknowledgeSelections(inbox.items.map(item => item.deliveryId));
      setNotice("选区已加入草稿，尚未发送。");
    } catch (error) { reportError(safeError(error)); }
    finally { inboxBusy.current = false; }
  }

  // Refresh on worker events and foreground transitions; remove listeners tied to stale session state.
  useEffect(() => {
    if (!hasPageBridge || !ready) return;
    const update = () => { void refreshPage(); void receiveSelections(); };
    update();
    const unsubscribe = subscribePageChanges(update);
    const visible = () => { if (document.visibilityState === "visible") update(); };
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", visible);
    return () => { ++pageRevision.current; window.removeEventListener("focus", update); document.removeEventListener("visibilitychange", visible); unsubscribe(); };
  }, [ready, active, sessionId, draftSession, pending, running]);

  // Tie live selection and tab marks to the mounted owner. Ignore stale events across chat switches.
  useEffect(() => {
    if (!hasPageBridge || !active || !ready || draftSession !== sessionId) return;
    let disposed = false;
    const watcher = watchSidebarContext(sessionId, value => {
      if (!disposed && value && !actionInFlight && value.id !== dismissedSelection.current) {
        dismissedSelection.current = undefined; setSelection(value);
      }
    });
    sidebar.current = watcher;
    return () => {
      disposed = true; watcher.dispose(); sidebar.current = null; dismissedSelection.current = undefined;
      setSelection(null); setScreenPreview(null);
    };
  }, [active, ready, draftSession, sessionId]);
  useEffect(() => {
    sidebar.current?.setPages((draftState.sharedPages ?? []).flatMap(page =>
      tabs.some(tab => sameDocument(tab.identity, page.identity)) ? [page.identity] : []),
      view === "chat" && editing && !sendRequest ? currentPage?.identity ?? null : null);
  }, [draftState.sharedPages, tabs, currentPage, view, editing, sendRequest, draftSession, sessionId]);
  useEffect(() => {
    setSelection(null); dismissedSelection.current = undefined;
  }, [currentPage?.identity.documentId, currentPage?.identity.navigationEpoch, currentPage?.permission, currentPage?.browserPermission]);

  // Reload remembered sites when entering a settings page.
  useEffect(() => {
    if (hasPageBridge && view === "settings") void listSites().then(setSites).catch(error => reportError(safeError(error)));
  }, [view, settingsPage]);

  /** Grant document or site access, then retry citation delivery without sending the draft. */
  function authorizePage(page: PageInfo, remember = false) {
    if (pageBusy || pending || running || !active) return;
    // Call directly from the click handler: Chrome permission prompts require
    // the original user gesture, before any asynchronous work.
    const grant = remember ? rememberSite(page) : grantCurrentDocument(page);
    setPageBusy(true); setNotice("");
    void grant.then(async () => {
      await refreshPage();
      if (remember) setSites(await listSites());
      await receiveSelections();
      setNotice("已允许读取。授权本身不会发送问题。");
    }).catch(error => reportError(safeError(error))).finally(() => setPageBusy(false));
  }

  /** Switch context only when no action or unsaved new-session draft would be displaced. */
  function openSession(id: string) {
    if (!ready || pending || running || pageBusy || actionInFlight || runner?.busy || (id !== sessionId && !session && hasDraft)) return;
    if (!active && !sessions.some(item => item.id === id)) return;
    if (id !== sessionId) {
      queuedScreenSend.current = false; setSendAfterCapture(false);
      setSelection(null); setScreenPreview(null); setDraftSession(null); setHistorySession(null); setTurns([]); setSavedMaterials([]); setAgentStates([]);
      showDraft({ text: "", materials: [] }, id); setSessionId(id);
      followLatest.current = true; setShowLatest(false);
    }
    setNotice(""); setView("chat");
  }

  /** Serialize user actions and convert failures into redacted diagnostics and actionable notices. */
  async function action(stage: string, fn: () => Promise<void>) {
    if (!owner?.held || closing || actionInFlight) return;
    actionInFlight = true;
    setPending(true); setNotice("");
    try { await fn(); }
    catch (error) { const code = safeError(error); diagnostics.record(stage, "fail", code); reportError(code); }
    finally { actionInFlight = false; setPending(false); notify(); }
  }

  /** Refresh the account catalog and retain the default model only while it remains available. */
  async function loadModels(preferred = model) {
    if (!subscription) return;
    const catalog = await subscription.models();
    setModels(catalog);
    selectDefaultModel(catalog.some(item => item.id === preferred) ? preferred : catalog[0]?.id ?? "");
    diagnostics.record("models", "pass", "account_catalog_loaded");
  }

  /** Install a validated session, or revoke the unclaimed grant if execution ownership disappeared. */
  async function signIn() {
    if (!subscription) return;
    await action("authorization", async () => {
      await subscription.signIn(() => !closing && !!owner?.held);
      if (closing || !owner?.held) return;
      await loadModels();
    });
  }

  function toggleTab(tabId: number) {
    const tab = tabs.find(item => item.identity.tabId === tabId);
    if (!tab || !editing) return;
    const pages = draftValue.current.sharedPages ?? [];
    const included = pages.some(item => sameDocument(item.identity, tab.identity));
    updateDraft({ sharedPages: included ? pages.filter(item => !sameDocument(item.identity, tab.identity)) : [...pages, sharedPage(tab)] });
  }

  async function refreshSource(page: SharedPage) {
    if (!editing) return;
    setPageBusy(true);
    try {
      const live = await reopenSelectedPage(page.identity);
      if (activeSession.current !== sessionId) return;
      const pages = draftValue.current.sharedPages ?? [];
      const alreadySelected = pages.some(item => !sameDocument(item.identity, page.identity) && sameDocument(item.identity, live.identity));
      updateDraft({ sharedPages: pages.flatMap(item => sameDocument(item.identity, page.identity)
        ? alreadySelected ? [] : [{ ...sharedPage(live), snapshotId: page.snapshotId }] : [item]) });
      await refreshPage();
    } catch (error) { reportError(safeError(error)); }
    finally { setPageBusy(false); }
  }

  async function addFiles(files: File[], source?: SharedPage) {
    if (!files.length || activeSession.current !== sessionId) return false;
    const added: AttachmentRef[] = [];
    const errors: string[] = [];
    setPageBusy(true);
    try {
      for (const file of files) {
        try { added.push(await repository.addAttachment(sessionId, file, source)); }
        catch (error) { errors.push(file.name + " · " + message(safeError(error))); }
      }
      if (activeSession.current !== sessionId || draftValue.current.sessionId !== sessionId) return false;
      const next = { ...draftValue.current, attachments: snapshotAttachments([...(draftValue.current.attachments ?? []), ...added]) };
      await persistDraftAfterDisplay(next);
      if (errors.length) setNotice(errors.join(" / "));
      return added.length > 0;
    } catch (error) { reportError(safeError(error)); return false; }
    finally {
      await Promise.all(added.filter(ref => !(draftValue.current.sessionId === sessionId &&
        draftValue.current.attachments?.some(item => item.id === ref.id))).map(ref => repository.releaseAttachment(sessionId, ref.id).catch(() => {})));
      setPageBusy(false);
    }
  }

  async function persistDraftAfterDisplay(next: DraftState) {
    showDraft(next, sessionId);
    await persistDraft(next);
  }

  async function removeAttachment(id: string) {
    if (!editing) return;
    try {
      await persistDraftAfterDisplay({ ...draftValue.current, attachments: (draftValue.current.attachments ?? []).filter(item => item.id !== id) });
      await repository.releaseAttachment(sessionId, id);
    } catch (error) { reportError(safeError(error)); }
  }

  async function selectScreen() {
    if (!editing || captureInFlight.current || !currentPage || !sidebar.current) return;
    const controller = sidebar.current;
    captureInFlight.current = true;
    try {
      const page = !currentPage.browserPermission || currentPage.permission === "required" ? await grantCurrentDocument(currentPage) : currentPage;
      const shot = await controller.captureScreenshot(page, preview => {
        if (sidebar.current === controller) setScreenPreview(preview);
      });
      if (shot && sidebar.current === controller) {
        const added = await addFiles([screenshotFile(shot.dataUrl, shot.capturedAt)], { identity: shot.source, title: shot.source.title });
        if (added && queuedScreenSend.current) setSendAfterCapture(true);
      }
    } catch (error) { if (sidebar.current === controller) reportError(safeError(error)); }
    finally { captureInFlight.current = false; queuedScreenSend.current = false; setScreenPreview(null); }
  }

  function attachmentItem(ref: AttachmentRef, index?: number): ContextItem {
    return { id: ref.id, kind: ref.kind, title: index === undefined ? ref.name : `A${index + 1} · ${ref.name}`,
      detail: ref.source?.title ?? `${Math.max(1, Math.ceil(ref.size / 1024))} KB`,
      url: ref.source?.url, loadDataUrl: () => repository.getAttachmentDataUrl(sessionId, ref) };
  }

  const draftItems: ContextItem[] = [
    ...resolved.map(({ page, live, snapshot }): ContextItem => ({
      id: "page:" + JSON.stringify(page.identity), kind: "page", title: page.title, url: page.identity.url, text: !live ? snapshot?.text : undefined,
      detail: live ? live.browserPermission && live.permission !== "required" ? "发送时读取" : "发送时授权" :
        snapshot ? "已存快照 · " + new Date(snapshot.capturedAt).toLocaleString("zh-CN") : "尚无快照",
      onRemove: editing ? () => updateDraft({ sharedPages: selectedPages.filter(item => !sameDocument(item.identity, page.identity)) }) : undefined,
      refreshLabel: live ? "允许读取网页" : undefined,
      onRefresh: !editing ? undefined : !live ? () => void refreshSource(page) :
        !live.browserPermission || live.permission === "required" ? () => void authorizePage(live) : undefined,
    })),
    ...draftMaterials.map((material): ContextItem => ({
      id: material.id, kind: "selection", title: material.source.title, url: material.source.url, text: material.text, detail: "已固定",
      onRemove: editing ? () => {
        dismissedSelection.current = material.id;
        if (selection?.id === material.id) setSelection(null);
        updateDraft({ materials: draftValue.current.materials.filter(item => item.id !== material.id) });
      } : undefined,
    })),
    ...(liveSelection ? [{ id: "live-selection", kind: "selection" as const, title: liveSelection.source.title,
      url: liveSelection.source.url, text: liveSelection.text, detail: "当前选区",
      onPin: editing ? () => { updateDraft({ materials: [...draftValue.current.materials, liveSelection] }); setSelection(null); } : undefined,
      onRemove: editing ? () => { dismissedSelection.current = liveSelection.id; setSelection(null); } : undefined }] : []),
    ...attachments.map(ref => ({ ...attachmentItem(ref), onRemove: editing ? () => void removeAttachment(ref.id) : undefined })),
    ...(screenPreview ? [{ id: "screen-preview", kind: "image" as const, title: "框选预览", detail: "调整选框或点击输入框完成",
      previewUrl: screenPreview.dataUrl }] : []),
  ];
  useEffect(() => {
    if (!sendAfterCapture || !canSend || captureInFlight.current) return;
    setSendAfterCapture(false); send();
  }, [sendAfterCapture, canSend]);

  /** Freeze the send intent, validate access, persist a turn, and execute the chosen answer mode. */
  function send(prompt = draft, consumeDraft = true) {
    if (!runner || !prompt.trim() || !canSend || runner.busy) return;
    // Snapshot mutable selections before awaiting; later UI changes must not redirect this request.
    const frozenSessionId = sessionId;
    const frozenModelId = selectedModel;
    const frozenMode = consumeDraft ? draftValue.current.mode ?? "fast" : "fast";
    const frozenEffort = consumeDraft ? draftValue.current.reasoningEffort : undefined;
    const frozenConnection = apiConnection ? structuredClone(apiConnection) : undefined;
    const frozenSubscription = usesSubscription;
    if (captureInFlight.current && consumeDraft) {
      queuedScreenSend.current = true; sidebar.current?.finishScreenshot(); return;
    }
    if (!hasPageBridge || !sendTarget) { reportError("page_bridge_unavailable"); return; }
    const frozenMaterials = consumeDraft ? snapshotMaterials([...draftValue.current.materials, ...(liveSelection ? [liveSelection] : [])]) : [];
    const frozenAttachments = consumeDraft ? structuredClone(draftValue.current.attachments ?? []) : [];
    const pages = consumeDraft ? resolved : currentPage ? resolvePages([sharedPage(currentPage)], [currentPage], []) : [];
    const missing = pages.find(item => !item.live && !item.snapshot);
    if (missing) { setNotice(`「${missing.page.title}」尚无快照。请重新打开并更新，或从本轮移除。`); return; }
    const draftAtSend = draftValue.current;
    setSendRequest({
      target: { ...sendTarget, contextKey: consumeDraft ? contextKey : JSON.stringify(currentPage?.identity) },
      probe: !consumeDraft,
      sources: [
        ...pages.map(({ page, live, snapshot }) => ({ name: page.title, url: page.identity.url,
          detail: live ? "网页背景 · 读取所选文档正文" : "已存网页快照 · " + new Date(snapshot!.capturedAt).toLocaleString("zh-CN") })),
        ...frozenMaterials.map(item => ({ name: item.source.title, url: item.source.url, detail: "重点引用 · " + item.text.slice(0, 120) })),
        ...frozenAttachments.map(item => ({ name: item.name, url: item.source?.url, detail: "重点附件 · " + item.mimeType })),
      ],
      historyAttachments: turns.filter(turn => turn.status === "completed").reduce((count, turn) => count + (turn.attachments?.length ?? 0), 0),
      recipient: frozenConnection ? new URL(frozenConnection.baseUrl).origin : "https://api.openai.com",
      mode: frozenMode,
      confirm() {
        setSendRequest(undefined);
        if (activeSession.current !== frozenSessionId || (consumeDraft && draftValue.current !== draftAtSend)) {
          setNotice("对话或草稿已更新，请核对后再次发送。");
          return;
        }
        void submit();
      },
    });
    async function submit() {
      followLatest.current = true; setShowLatest(false);
      await action("inference", async () => {
        const chosen = frozenModelId;
        const auth = subscription?.tokens.status() ?? signedOut;
        if (frozenSubscription && (!auth.clientId || !auth.subject)) throw new ExecutionError("sign_in_required");
        if (!frozenSubscription && !frozenConnection) throw new ExecutionError("connection_unavailable");
        if (frozenSubscription && !models.some(item => item.id === chosen)) throw new ExecutionError("model_unavailable");
        if (frozenConnection && !credentials.has(frozenConnection.id)) throw new ExecutionError("api_key_required");
        const registration = frozenSubscription ? `${auth.clientId}:${auth.subject}` : frozenConnection!.accountRegistrationId;
        validateSendConnection(frozenConnection, frozenMode);
        await authorizeSelectedPages(pages.flatMap(item => item.live ? [item.live] : []));
        if (frozenConnection) await requireApiPermission(frozenConnection);
        for (const { page, live, snapshot } of pages) {
          try { frozenMaterials.push(live ? await captureSelectedPage(live.identity) : snapshot!); }
          catch (error) { setNotice(`「${page.title}」：${message(safeError(error))}`); return; }
        }
        const pageIdentities = pages.map(item => item.live?.identity ?? item.snapshot!.source);
        const materials = [...new Map(frozenMaterials.map(item => [item.id, item])).values()];
        // Wait for queued draft writes before preparing context from the frozen send snapshot.
        await draftWrites.current;
        const { binding, messages: input, materials: preparedMaterials, manifest } = await prepareContext(repository, {
          sessionId: frozenSessionId, registrationId: registration, modelId: chosen, prompt: prompt.trim(), materials, pageIdentities, attachments: frozenAttachments, mode: frozenMode,
          binding: { connectionRevisionId: frozenSubscription ? `siwc:${registration}` : frozenConnection!.id, accountRegistrationId: registration, modelId: chosen },
        });
        let usedRefreshCount = 0;
        const result = await runner!.run({ requestId: crypto.randomUUID(), sessionId: frozenSessionId, binding, mode: frozenMode, reasoningEffort: frozenEffort,
          prompt: prompt.trim(), materials: preparedMaterials, pageIdentities, attachments: frozenAttachments }, async context => {
          const { signal } = context;
          signal.throwIfAborted();
          // The runner persisted the turn before this callback, so clearing the draft cannot lose the question.
          if (consumeDraft) {
            const nextDraft = { text: "", materials: [], attachments: [], mode: frozenMode, reasoningEffort: frozenEffort,
              sharedPages: pages.map(({ page }, index) => ({ ...page, snapshotId: preparedMaterials.find(item =>
                item.kind === "page" && sameDocument(item.source, pageIdentities[index]))?.id })) };
            dismissedSelection.current = liveSelection?.id ?? draftValue.current.materials.at(-1)?.id; setSelection(null);
            await persistDraft(nextDraft, frozenSessionId);
            signal.throwIfAborted();
            if (activeSession.current === frozenSessionId) showDraft(nextDraft, frozenSessionId);
          }
          const adapter = createProviderAdapter({
            protocol: frozenSubscription ? "siwc" : "responses",
            ...(frozenConnection ? { baseUrl: frozenConnection.baseUrl } : {}),
            // Resolve credentials and recheck API host access for each provider round.
            getCredential: async () => {
              if (frozenSubscription) {
                const grant = await subscription!.tokens.accessGrant(); usedRefreshCount = grant.refreshCount; return grant.accessToken;
              }
              const key = credentials.get(frozenConnection!.id);
              if (!key) throw new ExecutionError("api_key_required");
              await requireApiPermission(frozenConnection!);
              return key;
            },
          });
          // Think receives current materials and completed history; unfinished turns do not expand its scope.
          let toolRunner: ToolRunner | undefined;
          if (frozenMode === "think") {
            const completed = (await repository.listTurns(frozenSessionId)).filter(turn => turn.status === "completed");
            const ids = [...new Set([...completed.flatMap(turn => turn.materialIds), ...preparedMaterials.map(material => material.id)])];
            toolRunner = new ToolRunner({
              turnId: context.turn.id, materials: await repository.getMaterials(frozenSessionId, ids),
            });
          }
          signal.throwIfAborted();
          await executeMode({ repository, context, adapter, messages: input, toolRunner, manifest });
        });
        diagnostics.record("inference", result.status === "completed" ? "pass" : "fail", result.status);
        if (result.status === "completed" && usedRefreshCount > 0) diagnostics.record("refresh", "pass", "inference_after_real_refresh_completed");
        if (result.errorCode) reportError(result.errorCode);
      });
    }
  }

  /** Download the bounded stage log and release its object URL after the browser starts the download. */
  function exportDiagnostics() {
    const url = URL.createObjectURL(new Blob([diagnostics.export()], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = "page2models-lifecycle-results.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const canOpenConversation = ready && active && !pending && !running && !pageBusy && !(!session && hasDraft);
  const defaultConnection = connections.find(item => item.id === connectionId && !item.deleted);
  const defaultConnectionName = !storeEdition && connectionId === "siwc" ? "ChatGPT 订阅" : defaultConnection?.label ?? "尚未设置";
  const thinkSearchHint = "由所选模型服务托管网页搜索";
  const composerHint = running ? "本轮设置已锁定" : pending ? "正在处理…" : mode === "think" ? thinkSearchHint : "";
  const pageHint = pageError;
  const promptDescription = [pageHint && "composer-page", composerHint && "composer-hint"].filter(Boolean).join(" ");

  /** Navigate within the execution document and optionally reset connection-detail navigation. */
  function openSettings(page: SettingsPage = "home", resetConnection = true) {
    if (page === "connections" && resetConnection) setFocusConnection(current => ({ id: "", request: (current?.request ?? 0) + 1 }));
    setSettingsPage(page); setView("settings");
    settingsScroll.current?.scrollTo?.({ top: 0 });
  }
  /** Increment the request counter so reopening the same connection still resets its detail view. */
  function openConnection(id = selectedConnectionId) {
    const target = storeEdition && id === "siwc" ? "" : id;
    setFocusConnection(current => ({ id: target, request: (current?.request ?? 0) + 1 }));
    openSettings("connections", false);
  }
  /** Route recovery to the relevant settings page and the original session-bound connection. */
  function openRecovery(page: Exclude<SettingsPage, "home">) {
    if (page === "connections") openConnection(); else openSettings(page);
  }
  /** Persist a connection choice for future sessions without changing existing bindings. */
  function selectDefaultConnection(id: string) {
    setConnectionId(id);
    if (inExtension) void chrome.storage.local.set({ defaultConnectionId: id }).catch(() => setNotice("本次默认连接已更新，但未能保存到浏览器。"));
  }
  /** Persist the model preference independently of models pinned to saved conversations. */
  function selectDefaultModel(id: string) {
    setModel(id);
    if (inExtension) void writeSettings(chrome.storage.local, { defaultSubscriptionModel: id }).catch(() => setNotice("本次默认模型已更新，但未能保存到浏览器。"));
  }

  // Panels remain mounted; hiding settings or chat must not terminate the active request.
  return <main className="app-shell" onKeyDown={event => {
    if (event.key === "Escape" && view !== "chat") { event.preventDefault(); if (view === "settings" && settingsPage !== "home") openSettings(); else setView("chat"); }
  }}>
    {sendRequest && <SendConfirmation request={sendRequest} current={sendTarget} onCancel={() => setSendRequest(undefined)} />}
    <section className="chat-view" hidden={view !== "chat"} aria-label="对话">
      <header className="app-header">
        <div className="wordmark"><img className="sidebar-brand-icon" src="icons/page-48.png" alt="" /><h1>Page2Models</h1></div>
        <ChatMenu sessions={sessions} currentId={sessionId} canSwitch={ready && !pending && !running && !pageBusy && (!!session || !hasDraft)}
          triggerRef={settingsButton} onSession={openSession} onHistory={() => setView("history")} onMaterials={() => setView("materials")}
          onSettings={() => openSettings()} />
      </header>
      {(connectionHint || notice) && <div className="connection-notice" role="status">
        <span className="status-dot" aria-hidden="true" /><span>{notice || connectionHint}</span>
        {noticeTarget ? <button className="text-button" onClick={() => openRecovery(noticeTarget)}>去配置</button> : notice ? <button className="text-button" onClick={() => setNotice("")}>关闭</button> : ready && active && !connectionReady && <button className="text-button" onClick={() => openConnection()}>配置连接</button>}
      </div>}
      <div className="message-stage">
        <div className="messages-scroll" ref={messageScroll} tabIndex={0} aria-label="对话消息" onScroll={event => {
          const element = event.currentTarget;
          const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
          followLatest.current = nearBottom; setShowLatest(!nearBottom);
        }}>
          <div className="messages-content">
            {!turns.length && <div className="empty-state">
              <img className="empty-symbol" src="icons/page-48.png" width="42" height="42" alt="" />
              <h2>{ready ? "有什么想了解的？" : "正在准备对话"}</h2>
              {(liveSelection || draftMaterials.length > 0 || selectedPages.length > 0) && <button type="button" className="empty-suggestion"
                disabled={!editing || !!draft.trim()} onClick={() => {
                  updateDraft({ text: liveSelection || draftMaterials.length ? "请结合上下文解释所选内容。" : "请总结所选网页的要点。" });
                  promptInput.current?.focus();
                }}>{liveSelection || draftMaterials.length ? "解释所选内容" : "总结所选网页"}</button>}
            </div>}
            {turns.map(turn => {
              const state = agentStates.find(state => state.turnId === turn.id);
              return <article className="turn" key={turn.id} aria-label="问答">
              <div className="user-message"><span className="sr-only">你：</span><div className="prompt">{turn.prompt}</div></div>
              <div className="assistant-message">
                <div className="assistant-label"><span className="assistant-symbol" aria-hidden="true">✳</span>Page2Models <span className="mode-badge">{turn.mode === "think" ? "Think" : "Fast"}{turn.reasoningEffort && ` · 思考强度 ${effortLabels[turn.reasoningEffort]}`}</span></div>
                <ToolEvidence state={state} states={agentStates} />
                {turn.output ? <AnswerWithSources text={turn.output} transcript={state?.transcript}
                  materials={turn.materialIds.map(id => savedMaterials.find(material => material.id === id))}
                  attachments={(turn.attachments ?? []).map((ref, index) => attachmentItem(ref, index))} sourceReferences={sourceReferences(state, agentStates, savedMaterials, turn.materialIds)} /> : <p className="answer-placeholder">{
                  turn.status === "running" ? "正在等待回复…" : turn.status === "queued" ? "问题已保存，等待回答…" : "本轮没有回答内容。"
                }</p>}
                <TurnMaterials ids={turn.materialIds} materials={savedMaterials} />
                <TurnAttachments refs={turn.attachments} describe={attachmentItem} />
                <div className="answer-actions">
                  <span className={`turn-status ${turn.status}`} role="status">{turnText[turn.status]}</span>
                  {!!turn.output && <CopyButton text={turn.output} label="复制回答" />}
                </div>
                {turn.errorCode && <p className="turn-error">{message(turn.errorCode)} {settingsForError(turn.errorCode) && <button className="text-button" onClick={() => openRecovery(settingsForError(turn.errorCode!)!)}>去配置</button>}</p>}
                {["failed", "interrupted", "cancelled"].includes(turn.status) && <button className="text-button restore-prompt"
                  disabled={!active || pending || running || draftSession !== sessionId || hasDraft}
                  title={draft.trim() ? "请先处理当前草稿，以免覆盖。" : "将问题放回输入框，由你决定是否再次发送"}
                  onClick={() => {
                    updateDraft({ text: turn.prompt, materials: savedMaterials.filter(item => turn.materialIds.includes(item.id) && item.kind === "selection"),
                      attachments: turn.attachments ?? [], mode: turn.mode ?? "fast", reasoningEffort: turn.reasoningEffort });
                    promptInput.current?.focus();
                  }}>将问题放回输入框</button>}
              </div>
            </article>;
            })}
          </div>
        </div>
        {showLatest && <button className="jump-latest" onClick={scrollToLatest}>↓ 回到最新消息</button>}
      </div>
      <footer className="composer-dock">
        <form className="composer" onSubmit={event => { event.preventDefault(); if (canSend) void send(); }}>
          {pageHint && <p className="page-hint" id="composer-page">{pageHint}</p>}
          {pendingSelection && <div className="selection-consent" role="status">
            <span>引用来自 {pendingSelection.title || pendingSelection.origin}，需允许读取该文档。</span>
            <div className="row"><button type="button" className="text-button" disabled={pageBusy || pending || running || !active} onClick={() => authorizePage(pendingSelection)}>允许加入选区</button>
              <button type="button" className="text-button" disabled={pageBusy} onClick={() => void discardPendingSelection().then(() => setPendingSelection(null)).catch(error => reportError(safeError(error)))}>拒绝</button></div>
          </div>}
          <ContextTray items={draftItems} />
          <label className="sr-only" htmlFor="prompt">输入问题</label>
          <textarea ref={promptInput} id="prompt" rows={2} value={draft} maxLength={50_000} onFocus={() => sidebar.current?.finishScreenshot()}
            disabled={!active || pending || draftSession !== sessionId} onChange={event => updateDraft({ text: event.target.value })}
            placeholder="想问些什么？" aria-describedby={promptDescription || undefined} onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault(); if (canSend && draft.trim()) void send();
              }
            }} />
          <div className="composer-toolbar">
            <div className="composer-options">
              <ComposerAddMenu tabs={tabs.map(tab => ({ id: tab.identity.tabId, title: tab.title, url: tab.identity.url, iconUrl: tab.cachedIconUrl,
                current: !!currentPage && sameDocument(tab.identity, currentPage.identity),
                selected: selectedPages.some(page => sameDocument(page.identity, tab.identity)) }))}
                canCapture={!!currentPage} canNewChat={canOpenConversation} disabled={!editing}
                onOpen={() => void refreshPage()} onToggleTab={toggleTab} onCapture={() => void selectScreen()}
                onFiles={files => void addFiles(files)} onNewChat={() => openSession(crypto.randomUUID())} />
              <div className="mode-selector" role="group" aria-label="本轮回答模式">
                {(["fast", "think"] as const).map(value => <button key={value} type="button" aria-pressed={mode === value}
                  disabled={!active || pending || running || draftSession !== sessionId}
                  title={value === "fast" ? "结合问题、Quote、当前页和已保存资料直接回答" : thinkSearchHint}
                  onClick={() => updateDraft({ mode: value })}>{value === "fast" ? "Fast" : "Think"}</button>)}
              </div>
              <ReasoningPicker key={sessionId} value={reasoningEffort}
                disabled={view !== "chat" || !active || pending || running || draftSession !== sessionId}
                onChange={value => updateDraft({ reasoningEffort: value })} />
              {composerHint && <span id="composer-hint">{composerHint}</span>}
            </div>
            {running ? <button ref={stopButton} className="send-button stop-button" type="button" aria-label="停止生成" title="停止生成" onClick={() => { runner?.cancel(); notify(); }}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2" fill="currentColor" /></svg>
            </button> : <button className="send-button" type="submit" aria-label="发送消息" title="发送消息" disabled={!canSend || !draft.trim()}>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 15V5m-5 5 5-5 5 5" /></svg>
            </button>}
          </div>
        </form>
      </footer>
    </section>

    <section className="settings-view" hidden={view !== "settings"} aria-label="设置">
      <header className="app-header settings-header">
        <button className="back-button" onClick={() => settingsPage === "home" ? setView("chat") : openSettings()}><span aria-hidden="true">←</span> {settingsPage === "home" ? "返回对话" : "全部设置"}</button>
        {settingsPage !== "home" && <button className="text-button" onClick={() => setView("chat")}>返回对话</button>}
      </header>
      <div className="settings-scroll" ref={settingsScroll}>
        <div className="settings-content">
          <h1 ref={settingsTitle} tabIndex={-1}>{settingsPages[settingsPage].title}</h1>
          <p className="settings-intro">{settingsPages[settingsPage].description}</p>
          {running && <div className="notice running-notice" role="status"><span>回答仍在继续，随时可以返回查看。</span><button className="text-button" onClick={() => { runner?.cancel(); notify(); }}>停止生成</button></div>}
          {notice && <div className="notice" role="status"><span>{notice}</span><button className="text-button" aria-label="关闭操作提示" onClick={() => setNotice("")}>关闭</button></div>}
          {!inExtension && <p className="notice">此页面仅作界面预览，请加载扩展后使用。</p>}
          {ready && !active && <div className="notice"><p>另一页面正在使用连接。此页可查看历史；关闭原执行页后可以重新检查。</p><button onClick={() => void claim().then(async value => {
            setActive(value); setRememberDevice(credentialVault.rememberDevice);
            if (value && subscription?.tokens.status().clientId) { subscription?.scheduler.start(); await loadModels(); }
            if (credentialRecoveryError) reportError(credentialRecoveryError);
            notify();
          }).catch(error => reportError(safeError(error)))}>重新检查连接</button></div>}
          <div hidden={settingsPage !== "home"}>
            <div className="settings-overview"><span className="overview-icon" aria-hidden="true">✳</span><div><small>新对话默认连接</small><strong>{defaultConnectionName}</strong><span>{!storeEdition && connectionId === "siwc" ? model || "登录后选择模型" : defaultConnection?.modelId || "添加或恢复连接"}</span></div><button className="text-button" onClick={() => openConnection(connectionId)}>管理</button></div>
            <nav className="settings-categories" aria-label="设置分类">
              <button className="settings-category" onClick={() => openSettings("connections")}><span className="category-icon" aria-hidden="true">◇</span><span><strong>连接与模型</strong><small>{storeEdition ? "API Key、服务地址与默认模型" : "订阅登录、自定义 API 与默认模型"}</small></span><span aria-hidden="true">›</span></button>
              <button className="settings-category" onClick={() => openSettings("permissions")}><span className="category-icon" aria-hidden="true">▧</span><span><strong>网页权限</strong><small>{sites.length ? `已记住 ${sites.length} 个站点` : "按需授权，管理已记住的站点"}</small></span><span aria-hidden="true">›</span></button>
              <button className="settings-category" onClick={() => openSettings("help")}><span className="category-icon" aria-hidden="true">?</span><span><strong>帮助与高级</strong><small>使用说明、快捷键与故障排查</small></span><span aria-hidden="true">›</span></button>
            </nav>
            <p className="settings-footnote">对话与草稿保存在本机。连接变更用于新对话。</p>
          </div>
          <div hidden={settingsPage !== "connections"}>
            {!storeEdition && <CredentialSettings rememberDevice={rememberDevice} busy={pending || running || status.state === "refreshing" || !active || !ready}
              onChange={value => action("storage", async () => {
                await credentialVault.setRememberDevice(value); setRememberDevice(value);
                if (!value) setNotice("已移除本机保存的凭据，本次浏览器会话仍可继续使用。");
              })} />}
            <ConnectionsSettings connections={connections} selected={connectionId} currentConnectionId={session ? selectedConnectionId : undefined} focusConnection={focusConnection}
              busy={pending || running || !active || !ready} onSelect={selectDefaultConnection} onNotice={setNotice}
              onSaved={async () => { setConnections(await connectionStore.list()); notify(); }}
              subscription={storeEdition ? undefined : { status: statusText[status.state], ready: status.state === "ready", modelLabel: model, content: <>
          <section className="subscription-account" aria-labelledby="account-title">
            <h2 id="account-title">账号授权</h2>
            <p className="hint">开发版实验连接。授权后向 OpenAI 发送的请求会使用所选 ChatGPT 账号的套餐额度。<a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">管理用量</a></p>
            <div className="row">
              {!hasCredentials && <button className="primary" disabled={!ready || !active || pending || !inExtension} onClick={() => void signIn()}>{pending ? "正在等待授权…" : "使用 ChatGPT 登录"}</button>}
              {pending && !running && !hasCredentials && <button onClick={() => subscription?.cancel()}>取消授权</button>}
              {hasCredentials && <button disabled={pending || running || !active} onClick={() => void action("revocation", async () => {
                if (!subscription) return;
                const result = await subscription.revoke();
                setModels([]);
                diagnostics.record("revocation", result.remoteRevoked ? "pass" : "fail", result.remoteRevoked ? "remote_session_revoked" : "remote_revocation_unconfirmed");
                setNotice(result.remoteRevoked ? "已退出，历史和草稿仍保留在本机。" : "本地凭据已清除，但无法确认远端撤销。请到 ChatGPT 设置中断开此应用。");
              })}>退出并撤销会话</button>}
              {hasTokens && !models.length && <button disabled={pending || !active} onClick={() => void action("models", loadModels)}>重新加载模型</button>}
            </div>
            <p className="hint">关闭侧栏后保持连接。{rememberDevice ? "已记住这台设备，重启浏览器后可恢复有效登录。" : "本次浏览器会话内记住登录；重启浏览器后需重新登录。"}授权完成后可关闭登录标签页。</p>
            {refreshStatus?.state === "paused" && <p className="inline-warning">自动续期已暂停，可在帮助与高级中排查，或退出后重新登录。</p>}
          </section>

          <section className="subscription-model" aria-labelledby="model-title">
            <h2 id="model-title">新对话默认模型</h2>
            <label htmlFor="model">选择模型</label>
            <select id="model" disabled={pending || running || !hasTokens || !active} value={model} onChange={event => selectDefaultModel(event.target.value)}>
              {!models.length && <option value={model}>{model || "登录后加载可用模型"}</option>}
              {models.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
            <p className="hint">用于之后的新对话；已有对话继续使用原模型。</p>
            {session && usesSubscription && hasCredentials && !accountMatches && <p className="inline-warning">当前账号与此对话的绑定不同。请登录原账号，或新建对话。</p>}
          </section>

              </> }} />
          </div>
          <div hidden={settingsPage !== "permissions"}>
          {hasPageBridge && <section className="settings-card" aria-labelledby="page-permissions-title">
            <h2 id="page-permissions-title">网页读取与授权</h2>
            <p className="hint">确认发送时可允许读取当前文档。授权在刷新、关闭或导航离开后失效。选择「记住此站点」可将授权用于该站点的其他页面。</p>
            {currentPage && <div className="site-permission">
              <p>{currentPage.title || currentPage.origin}<br /><small>{currentPage.origin}</small></p>
              <div className="row">
                {(currentPage.permission === "required" || !currentPage.browserPermission) && <button className="primary" disabled={pending || running || pageBusy || !active} onClick={() => authorizePage(currentPage)}>允许当前文档</button>}
                <button disabled={pending || running || pageBusy || !active} onClick={() => authorizePage(currentPage, true)}>记住此站点</button>
                {currentPage.permission === "document" && <button disabled={pending || running || pageBusy || !active} onClick={() => void revokeDocument(currentPage.identity).then(refreshPage).catch(error => reportError(safeError(error)))}>撤销当前文档</button>}</div>
            </div>}
            <h2 className="permissions-list-title">已记住的站点</h2>
            {!sites.length && <p className="hint">还没有记住任何站点。</p>}
            {sites.length > 0 && <ul className="site-list">{sites.map(origin => <li key={origin}><span>{origin}</span><button className="text-button" disabled={pageBusy || !active} onClick={() => {
              setPageBusy(true); void revokeSite(origin).then(async () => { setSites(await listSites()); await refreshPage(); }).catch(error => reportError(safeError(error))).finally(() => setPageBusy(false));
            }}>撤销</button></li>)}</ul>}
            <p className="hint">记住站点仅适用于上列具体来源，持续到撤销；不会后台读取。撤销影响后续读取，已保存摘录仍保留。</p>
          </section>}

            {!hasPageBridge && <p className="hint">请在浏览器扩展中管理网页授权。</p>}
          </div>
          <div hidden={settingsPage !== "help"}>
            <section className="settings-card help-card"><h2>围绕网页提问</h2><p>发送问题时自动结合当前网页。选中文字或代码，可以把它作为提问重点。</p><div className="shortcut-row"><span>引用选中内容</span><kbd>Alt / ⌥ + Shift + Q</kbd></div><p className="hint">也可以使用右键“引用到 Page2Models”。添加引用后，补充问题并手动发送。快捷键可在浏览器扩展快捷键设置中调整。</p><div className="shortcut-row"><span>发送问题</span><kbd>Enter</kbd></div><div className="shortcut-row"><span>输入换行</span><kbd>Shift + Enter</kbd></div></section>
            <section className="settings-card help-card"><h2>Fast 与 Think</h2><p>Fast 使用网页与会话材料回答。Think 还允许模型服务在其服务器上搜索网页，服务需支持 Responses 网页搜索。</p></section>
            <section className="settings-card">
              <a href={privacyPolicyUrl} target="_blank" rel="noopener noreferrer">隐私政策</a>
              {" · "}<a href={feedbackUrl} target="_blank" rel="noopener noreferrer">问题反馈</a>
              {" · "}<a href="./privacy.html" target="_blank" rel="noopener noreferrer">离线隐私说明</a>
            </section>
          <details className="settings-card advanced-settings">
            <summary>高级诊断</summary>
            <div className="advanced-content">
              {!storeEdition && <><h2>令牌与续期</h2>
              <p className="hint">登录按「记住这台设备」的选择保存；关闭侧栏保留登录，退出时清除并撤销。</p>
              <dl className="token-times"><div><dt>访问令牌到期</dt><dd>{time(status.expiresAt)}</dd></div><div><dt>下次允许续期</dt><dd>{time(status.nextRefreshAt)}</dd></div><div><dt>已完成续期</dt><dd>{status.refreshCount} 次</dd></div></dl>
              {refreshStatus?.state === "paused" && <p className="inline-warning">自动续期暂停：{refreshStatus.pauseReason === "retry_budget_exhausted" ? "本轮重试次数已用完" : refreshStatus.pauseReason === "refresh_timing_invalid" ? "令牌刷新时间异常" : "连接需要修复"}。</p>}
              <p className="hint">到允许时点后自动续期。续期成功后再完成一次推理，才能记录完整验证结果；重新登录不能替代续期。</p>
              <p className="hint">{currentPage ? `发送验证请求时将附上「${currentPage.title || currentPage.origin}」的正文。` : "请打开可读取的网页以发送验证请求。"}现有草稿和引用会保留。</p>
              <div className="row"><button disabled={!hasTokens || !active || pending || running || !status.nextRefreshAt || status.nextRefreshAt > Date.now()} onClick={() => void action("refresh", async () => {
                await subscription?.tokens.refresh(); diagnostics.record("refresh", "pass", "replacement_tokens_installed");
                subscription?.scheduler.manualReset(); subscription?.scheduler.start();
              })}>验证续期</button><button disabled={!canSend} onClick={() => void send("Reply with exactly LIFECYCLE_OK and nothing else.", false)}>发送验证请求</button></div></>}
              <h2 className="diagnostics-title">阶段日志</h2>
              <pre className="log" tabIndex={0}>{records.map(record => `${record.at} ${record.stage} ${record.result} ${record.code ?? ""}`).join("\n") || "尚无记录"}</pre>
              <button onClick={exportDiagnostics}>导出脱敏阶段记录</button>
              <p className="hint">日志不包含对话、账号值或令牌。关闭中的任务会在重新打开后标为中断，不会自动重发。</p>
              <p className="build-info">Page2Models · {storeEdition ? "Chrome 商店版" : "开发版"}</p>
            </div>
          </details>
          </div>
        </div>
      </div>
    </section>
    <section className="library-view" hidden={view !== "history" && view !== "materials"} aria-label={view === "materials" ? "本会话材料" : "历史对话"}>
      <header className="app-header settings-header"><button className="back-button" onClick={() => setView("chat")}><span aria-hidden="true">←</span> 返回对话</button><span className="settings-caption">Page2Models</span></header>
      <div className="settings-scroll"><div className="settings-content">
        <h1 ref={auxiliaryTitle} tabIndex={-1}>{view === "materials" ? "本会话材料" : "历史对话"}</h1>
        <p className="settings-intro">{view === "materials" ? "查看本轮及历史回答引用的页面与选区快照。" : "从之前的阅读和问题继续。"}</p>
        <div hidden={view !== "history"}>
          <section className="conversation-library" aria-labelledby="history-title">
            <div className="section-heading"><h2 id="history-title">保存在此浏览器</h2><button className="compact-button" disabled={!ready || !active || pending || running || pageBusy || hasDraft && !session} title={!session && (draft.trim() || draftMaterials.length) ? "请先发送或清空当前新会话的草稿" : "开始一个新的上下文"} onClick={() => openSession(crypto.randomUUID())}>＋ 新建对话</button></div>
            {!sessions.length && <p className="hint">发送第一个问题后，对话会保存在这里。</p>}
            <div className="history-list" aria-label="历史会话">
              {sessions.map(item => <button className={`history-item ${item.id === sessionId ? "selected" : ""}`} key={item.id}
                disabled={!ready || pending || running || pageBusy || !session && hasDraft && item.id !== sessionId}
                aria-current={item.id === sessionId ? "true" : undefined} onClick={() => openSession(item.id)}>
                <span className="history-title">{item.title}</span><span className="history-meta">{item.binding.modelId}<span>{new Date(item.updatedAt).toLocaleDateString("zh-CN", { month: "short", day: "numeric" })}</span></span>
              </button>)}
            </div>
            {!session && hasDraft && <p className="hint">当前新对话还有草稿或引用，请先发送或清空，再切换会话。</p>}
            {(pending || running) && <p className="hint">当前操作结束后可以新建或切换对话。</p>}
          </section>

        </div>
        <div hidden={view !== "materials"}>
          {view === "materials" && turns.some(turn => turn.attachments?.length) && <ContextTray items={[...new Map(turns.flatMap(turn => turn.attachments ?? []).map(ref => [ref.id, ref])).values()].map(ref => attachmentItem(ref))} />}
          {savedMaterials.length ? <div className="materials-library">{savedMaterials.map(material => <MaterialCard key={material.id} material={material} />)}</div> : !turns.some(turn => turn.attachments?.length) && <div className="library-empty"><span aria-hidden="true">▧</span><h2>还没有保存的材料</h2><p>发送问题后，本次使用的网页与引用会出现在这里。</p></div>}
        </div>
      </div></div>
    </section>
  </main>;
}

// Teardown drops page copies only. Saved credentials are removed by logout/explicit key removal.
window.addEventListener("pagehide", () => {
  closing = true; subscription?.dispose(); credentials.clear();
  // Best effort: the next owner recovers any transaction that could not commit.
  void Promise.allSettled([runner?.dispose(), credentialVault.flush()]).finally(() => { credentialVault.dispose(); void owner?.release(); });
});
// Foregrounding may reveal a refresh deadline missed while browser timers were suspended.
document.addEventListener("visibilitychange", () => { if (owner?.held && !closing) subscription?.scheduler.tick(); });
// Closing during a live answer still interrupts it; saved login alone does not require a warning.
window.addEventListener("beforeunload", event => {
  if (runner?.busy) { event.preventDefault(); event.returnValue = ""; }
});
// The static extension document supplies one React mount point.
createRoot(document.getElementById("root")!).render(<App />);
