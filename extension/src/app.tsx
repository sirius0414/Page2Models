import { feedbackUrl, privacyPolicyUrl } from "./project-links";
/** Side-panel entry point for persisted conversations, explicit page reads and worker execution. */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ProtocolError } from "./auth/protocol";
import { readSettings } from "./storage/local-value";
import { credentialVault } from "./auth/credential-vault";
import { sameSendTarget, SendConfirmation, type SendDisclosure, type SendTarget } from "./ui/send-disclosure";
import { CredentialSettings } from "./ui/credential-settings";
import { getExecutionStatus, subscribeExecutionChanges, startWorkerTurn, cancelWorkerTurn } from "./execution/bridge";
import { TurnRepository } from "./execution/repository";
import { ExecutionError, sameBinding, type SessionRecord, type TurnRecord, type TurnStatus } from "./execution/types";
import { Diagnostics } from "./diagnostics";
import { CopyButton } from "./ui/markdown";
import { AnswerBody } from "./ui/answer-body";
import { Question } from "./ui/question";
import { HandoffPanel } from "./ui/handoff-panel";
import { MaterialCard } from "./ui/materials";
import { ConnectionsSettings, connectionStore } from "./ui/connections";
import { credentials, isLegacyAccountConnection, isReadOnlyConnection, type ConnectionRevision } from "./providers/connections";
import { ReasoningPicker, effortLabels } from "./ui/reasoning-picker";
import { authorizeSend, hasApiPermission, selectionFallback } from "./execution/preflight";
import { ToolError } from "./tools/types";
import type { AgentState } from "./execution/agent-state";
import { MaterialError, sameDocument, snapshotMaterials, type MaterialSnapshot, type DraftState } from "./materials/types";
import { pageBindingKey, resolvePageSessionTransition, type SidebarMode, type TrackedPageRef } from "./pages/page-binding";
import { getPanelState, recordActivePage, bindPageSession, unbindPage, setMeaningfulSession, setSidebarMode, setAutoReadOnOpen, type PanelState, getPage, grantCurrentDocument, rememberSite, listSites, revokeSite, revokeDocument,
  peekSelections, acknowledgeSelections, discardPendingSelection, subscribePageChanges, subscribeComposerFocus, type PageInfo } from "./pages/bridge";
import { captureSelectedPage, listPageTabs, reopenSelectedPage, watchSidebarContext,
  type SidebarContext, type SidebarScreenshot } from "./pages/sidebar-bridge";
import { snapshotAttachments, type AttachmentRef, type SharedPage } from "./materials/attachments";
import { Icon } from "./ui/icon";
import { ChatMenu, ContinuationBar, ComposerAddMenu, ComposerContext, ContextTray, type ComposerItem } from "./ui/sidebar-controls";
import { resolvePages, screenshotFile, sharedPage } from "./ui/composer-context";
import { hasSendConsent, isOpenedPage } from "./pages/send-consent";
import { History, type Conversation } from "./ui/history";
import { PageMark, Suggestions, Welcome } from "./ui/welcome";
import { useConversationScroll } from "./ui/conversation-scroll";
import "./ui/markdown.css";
import "./app.css";
import "./ui/connections.css";
import "./ui/handoff-panel.css";
import "./ui/motion.css";
import { settingsPages, settingsForError, type SettingsPage } from "./ui/settings-navigation";

// One repository connection and draft write queue belong to this panel document.
const EMPTY_ATTACHMENTS: AttachmentRef[] = [];
const diagnostics = new Diagnostics();
let repository: TurnRepository;
const draftWrites = { current: Promise.resolve() };
let closing = false;
let actionInFlight = false;
const inExtension = typeof chrome !== "undefined" && !!chrome.runtime?.id;
const buildVersion = inExtension ? chrome.runtime.getManifest?.().version_name : undefined;
const hasPageBridge = inExtension && typeof chrome.runtime?.sendMessage === "function";
const turnText: Record<TurnStatus, string> = {
  queued: "已保存，等待执行", running: "正在回答", completed: "已完成", cancelled: "已停止", failed: "请求失败", interrupted: "执行已中断，未自动重发",
};
/** Expose codes from typed application errors while redacting untyped exceptions. */
function safeError(error: unknown): string {
  if (error instanceof DOMException && error.name === "QuotaExceededError") return "storage_quota_exceeded";
  return error instanceof ProtocolError || error instanceof ExecutionError || error instanceof MaterialError || error instanceof ToolError ? error.code : "unexpected_error_redacted";
}
/** Map recoverable failures to guidance while keeping diagnostic codes available for unknown cases. */
function message(code: string): string {
  const messages: Record<string, string> = {
    attachment_type_unsupported: "文件格式或内容不匹配。请选择图片、UTF-8 文本、代码、CSV 或 PDF。",
    attachment_size_invalid: "请选择非空且不超过 8 MiB 的文件。",
    attachment_text_encoding: "文本文件须使用 UTF-8 编码。",
    invalid_attachment: "附件无效或数量超过 100 个，请检查后重新选择。",
    storage_quota_exceeded: "扩展存储空间不足，未能保存更改。请释放空间后重试。",
    attachment_budget_exceeded: "本轮附件与相关历史文件超过 16 MiB，请移除部分附件或新建对话。",
    attachment_not_found: "找不到已保存的附件，请重新添加。",
    attachment_input_unsupported: "此模型服务拒绝了图片或文件输入。请将问题和附件放回输入框后调整。",
    invalid_shared_pages: "选择的页面过多或已失效，请检查标签页列表。",
    invalid_draft: "草稿无效或合并后超过 10 万字符，请精简内容后重试。",
    credential_storage_failed: "凭据保存或恢复失败，请检查浏览器存储后重试。尚未确认保存成功。",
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
    session_binding_mismatch: "连接或模型与此对话的绑定不同，请检查原连接或新建对话。",
    execution_owner_lost: "后台执行服务暂不可用，请在设置中重新检查连接。",
    stream_ended_without_response_completed: "响应流已结束，但未收到服务端的完成确认；本轮未完成。",
    auth_required: "模型服务未接受此连接的凭据。",
    usage_limited: "请求受到额度或频率限制，请在模型服务中查看用量后手动重试。",
    provider_unavailable: "服务暂不可用或网络中断，请稍后手动重试。",
    provider_rejected: "服务拒绝了当前请求，请检查 API Key 权限和模型能力。",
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
    model_unavailable: "会话绑定的模型不可用，请检查原连接或新建对话。",
    request_timeout: "回答超时，已保留收到的内容。可以将问题放回输入框后重新发送。",
    execution_context_lost: "上次回答因后台执行中断而停止，已保留收到的内容。",
    turn_not_retryable: "这轮对话已更新，请重新查看历史。",
    draft_in_use: "请先处理当前草稿，以免覆盖。",
    history_unavailable: "无法打开本机历史存储，请检查浏览器的存储权限。",
    history_write_failed: "历史保存失败，本轮已停止。请检查扩展存储空间。",
  };
  return messages[code] ?? `操作未完成（${code}）。`;
}
function liveSelectionHint(code: string): string {
  const hints: Record<string, string> = {
    selection_unsupported: "当前选区无法自动读取（可能跨受限区域），可重新划选正文或直接粘贴到输入框。",
    selection_changed: "当前选区内容仍在变动，未能自动引用，请重新选择。",
    page_budget_exceeded: "当前选区超过读取预算，未自动附带；请缩小选择范围。",
    page_node_budget_exceeded: "页面结构超过安全读取预算，未能自动读取选区。",
  };
  return hints[code] ?? "当前选区未能自动读取，可重新划选或直接粘贴到输入框。";
}
function bindingKey(page: SharedPage | PageInfo) {
  return pageBindingKey(page.identity.tabId, page.identity.url);
}

function trackedPage(page: PageInfo): TrackedPageRef {
  return { tabId: page.identity.tabId, url: page.identity.url, title: page.title };
}

function hasDraftContent(value: DraftState) {
  return !!value.text.trim() || !!value.materials.length || !!value.attachments?.length;
}

/** Keep chat, settings, and history in one mounted execution document. */
function App() {
  // Navigation and focus refs preserve keyboard access when switching between mounted panels.
  const [view, setView] = useState<"chat" | "settings" | "history" | "materials" | "handoff">("chat");
  const currentView = useRef(view);
  currentView.current = view;
  const [handoffTurnId, setHandoffTurnId] = useState<string>();
  const [settingsPage, setSettingsPage] = useState<SettingsPage>("home");
  const [focusConnection, setFocusConnection] = useState<{ id: string; request: number }>();
  const settingsScroll = useRef<HTMLDivElement>(null);
  const auxiliaryTitle = useRef<HTMLHeadingElement>(null);
  const libraryScroll = useRef<HTMLDivElement>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const settingsTitle = useRef<HTMLHeadingElement>(null);
  const categoryToRestore = useRef<HTMLButtonElement | null>(null);
  // Runtime readiness is separate from credentials and from the connection pinned to an existing session.
  const [ready, setReady] = useState(false);
  const [panelVisible, setPanelVisible] = useState(true);
  const resumingPanel = useRef(false);
  const [active, setActive] = useState(false);
  const [pendingStage, setPendingStage] = useState<string>();
  const pending = !!pendingStage;
  const [checkingSession, setCheckingSession] = useState<string>();
  const [connections, setConnections] = useState<ConnectionRevision[]>([]);
  const [connectionId, setConnectionId] = useState("");
  const [rememberDevice, setRememberDevice] = useState(false);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [sessionId, setSessionId] = useState<string>(() => crypto.randomUUID());
  const activeSession = useRef(sessionId);
  activeSession.current = sessionId;
  const [turns, setTurns] = useState<TurnRecord[]>([]);
  const scroll = useConversationScroll(sessionId, turns, view === "chat");
  const [historySession, setHistorySession] = useState<string | null>(null);
  // State drives rendering; refs expose the latest draft to asynchronous selection and storage callbacks.
  const [draftState, setDraftState] = useState<DraftState & { sessionId: string }>({ sessionId, text: "", materials: [] });
  const { text: draft, materials: draftMaterials, mode = "fast", reasoningEffort } = draftState;
  const [savedMaterials, setSavedMaterials] = useState<MaterialSnapshot[]>([]);
  const [agentStates, setAgentStates] = useState<AgentState[]>([]);
  const draftValue = useRef(draftState);
  const defaultDraftPage = useRef<PageInfo | null>(null);
  const panelWindowId = useRef<number | undefined>(undefined);
  const [sidebarMode, showSidebarMode] = useState<SidebarMode>("per-page");
  const [autoReadOnOpen, showAutoReadOnOpen] = useState(true);
  const [tabBindings, setTabBindings] = useState<Record<string, string>>({});
  const [lastMeaningfulSessionId, setLastMeaningfulSessionId] = useState<string>();
  const [previousPage, setPreviousPage] = useState<TrackedPageRef>();
  const [showContinuationBar, setShowContinuationBar] = useState(false);
  const [continuationFrom, setContinuationFrom] = useState<string>();
  const [unsentDrafts, setUnsentDrafts] = useState<{ id: string; title: string }[]>([]);
  const editedSession = useRef<string | undefined>(undefined);
  const lastSyncedKeyRef = useRef<string | null>(null);
  // Page revisions discard late bridge responses after navigation or a newer refresh request.
  const [sendRequest, setSendRequest] = useState<SendDisclosure>();
  const checkingSend = useRef(false);
  const focusRestoredDraft = useRef(false);
  const [currentPage, setCurrentPage] = useState<PageInfo | null>(null);
  const [tabs, setTabs] = useState<PageInfo[]>([]);
  const [selection, setSelection] = useState<MaterialSnapshot | null>(null);
  const lastSelectionEvent = useRef<{ id?: string } | null>(null);
  const [liveSelectionError, setLiveSelectionError] = useState<string | undefined>(undefined);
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
  const [{ text: notice, target: noticeTarget, turnId: noticeTurn }, showNotice] = useState<{
    text: string; target?: Exclude<SettingsPage, "home"> | null; turnId?: string;
  }>({ text: "" });
  function setNotice(text: string) { showNotice({ text }); }
  function reportError(code: string, turnId?: string) { showNotice({ text: message(code), target: settingsForError(code), turnId }); }
  const [records, setRecords] = useState(diagnostics.records());
  const [runningSessions, setRunningSessions] = useState<Set<string>>(() => new Set());
  const running = runningSessions.has(sessionId);
  const anyRunning = runningSessions.size > 0;
  const [revision, setRevision] = useState(0);
  const notify = () => setRevision(value => value + 1);
  const session = sessions.find(value => value.id === sessionId);
  // Defaults apply only to new conversations. History keeps its original destination.
  const selectedConnectionId = session?.binding.connectionRevisionId ?? connectionId;
  const apiConnection = connections.find(item => item.id === selectedConnectionId && !item.deleted);
  const readOnlyConnection = isLegacyAccountConnection(selectedConnectionId) || !!apiConnection && isReadOnlyConnection(apiConnection);
  const modelAvailable = !session || session.binding.modelId === apiConnection?.modelId;
  const accountMatches = !session || session.binding.accountRegistrationId === apiConnection?.accountRegistrationId;
  const connectionReady = apiConnection && !readOnlyConnection && credentials.has(apiConnection.id);
  // History and draft must belong to this session before edits or sends can consume either snapshot.
  const canEditDraft = active && ready && panelVisible && historySession === sessionId && draftSession === sessionId && !readOnlyConnection;
  const canSend = canEditDraft && !pending && !running && !pageBusy && connectionReady && modelAvailable && accountMatches;
  const selectedPages = draftState.sharedPages ?? [];
  const resolved = useMemo(() => resolvePages(draftState.sharedPages ?? [], tabs, savedMaterials),
    [draftState.sharedPages, tabs, savedMaterials]);
  const attachments = draftState.attachments ?? EMPTY_ATTACHMENTS;
  const loadAttachmentDataUrl = useCallback((ref: AttachmentRef) => repository.getAttachmentDataUrl(sessionId, ref), [sessionId]);
  const editing = canEditDraft && !running && !pending && !pageBusy;
  const hasDraft = !!draft.trim() || draftMaterials.length > 0 || attachments.length > 0 || !!selection;
  const conversations = useMemo<Conversation[]>(() => {
    const savedIds = new Set(sessions.map(item => item.id));
    return [...sessions, ...unsentDrafts.filter(item => !savedIds.has(item.id))];
  }, [sessions, unsentDrafts]);
  const candidates = conversations.filter(item => item.id !== sessionId);
  const primarySession = candidates.find(item => item.id === (continuationFrom ?? lastMeaningfulSessionId)) ?? candidates[0];
  const otherSessions = candidates.filter(item => item !== primarySession).slice(0, 8);
  const liveSelection = selection && !draftMaterials.some(item => item.id === selection.id) ? selection : null;
  const contextKey = JSON.stringify([mode, currentPage?.identity, draftMaterials.map(item => item.id), attachments.map(item => item.id), resolved.map(({ page, live, snapshot }) =>
    [page.identity, live ? "live" : snapshot?.id ?? "missing"])]);
  const sendTarget: SendTarget | undefined = canSend ? {
    contextKey, liveSelectionId: liveSelection?.id, connectionId: selectedConnectionId, modelId: apiConnection.modelId, sessionId,
    accountId: apiConnection.accountRegistrationId,
  } : undefined;
  const liveTarget = useRef(sendTarget);
  liveTarget.current = sendTarget;
  const recipient = apiConnection ? new URL(apiConnection.baseUrl).origin : "";
  const connectionHint = !inExtension ? "当前为界面预览，请在扩展中使用。"
    : !ready ? (notice ? "初始化未完成，请查看设置。" : "正在恢复会话…")
    : readOnlyConnection ? message("legacy_connection_read_only")
    : !active ? "后台执行服务暂不可用，可在设置中重新检查连接。"
    : !apiConnection ? (session ? message("connection_unavailable") : "请在设置中添加 Responses API 连接。")
    : !connectionReady ? "请在设置中恢复原 API Key。"
    : !accountMatches ? message("session_binding_mismatch")
    : !modelAvailable ? message("model_unavailable") : "";

  // Focus the newly visible panel, falling back to usable controls when the composer is disabled.
  useLayoutEffect(() => {
    if (view === "handoff") return;
    if (view === "settings") {
      if (settingsPage === "home" && categoryToRestore.current) {
        categoryToRestore.current.focus();
        categoryToRestore.current = null;
      } else settingsTitle.current?.focus({ preventScroll: true });
    } else if (view !== "chat") {
      libraryScroll.current?.scrollTo?.({ top: 0 });
      const filter = libraryScroll.current?.querySelector<HTMLInputElement>('input[type="search"]');
      (filter ?? auxiliaryTitle.current)?.focus({ preventScroll: true });
    } else if (!promptInput.current?.disabled) promptInput.current?.focus({ preventScroll: true });
    else (stopButton.current ?? settingsButton.current)?.focus({ preventScroll: true });
  }, [view, settingsPage, draftSession, historySession]);

  useEffect(() => {
    if (!pending && focusRestoredDraft.current) {
      focusRestoredDraft.current = false;
      if (currentView.current === "chat") promptInput.current?.focus();
    }
  }, [pending, draftState, sendRequest]);

  // Re-measure line wrapping when the user resizes Chrome's side panel.
  useLayoutEffect(() => {
    const input = promptInput.current;
    if (!input || view !== "chat") return;
    const resize = () => {
      input.style.height = "auto";
      input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
    };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [draft, view]);

  async function connectWorker() {
    setNotice("");
    try {
      const status = await getExecutionStatus();
      if (closing) return;
      setRunningSessions(new Set(status.runningSessionIds));
      await credentialVault.open();
      if (closing) { credentialVault.dispose(); return; }
      credentials.restore();
      setRememberDevice(credentialVault.rememberDevice);
      setActive(status.ready);
    } catch (error) { setActive(false); reportError(safeError(error)); }
  }

  function applyPanelState(state: PanelState) {
    showSidebarMode(state.sidebarMode);
    showAutoReadOnOpen(state.autoReadOnOpen);
    if (state.sidebarMode === "global") setShowContinuationBar(false);
    setTabBindings(state.tabBindings);
    setLastMeaningfulSessionId(state.lastMeaningfulSessionId);
    setPreviousPage(state.previousPage);
  }

  useEffect(() => {
    const unsubscribe = hasPageBridge ? subscribeExecutionChanges(event => {
      setRunningSessions(new Set(event.runningSessionIds));
      if (event.type === "draft_cleared" && event.sessionId === activeSession.current) {
        showDraft(event.nextDraft, event.sessionId);
      }
      if (event.type === "turn_finished") {
        diagnostics.record("inference", event.status === "completed" ? "pass" : "fail", event.status);
        if (event.errorCode && event.sessionId === activeSession.current) reportError(event.errorCode, event.turnId);
      }
      notify();
    }) : undefined;
    void (async () => {
      try {
        repository = await TurnRepository.open();
        if (closing) { repository.close(); return; }
        if (inExtension) {
          await connectWorker();
          if (closing) return;
          const available = hasPageBridge ? await listPageTabs().catch(() => []) : [];
          if (closing) return;
          const page = available.find(tab => tab.tabActive) ?? null;
          const key = page && bindingKey(page);
          const [state, saved, storedConnections, history, panelWindow] = await Promise.all([
            hasPageBridge ? getPanelState(page?.identity.tabId, page?.identity.url).catch(error => { reportError(safeError(error)); return undefined; }) : undefined,
            readSettings(chrome.storage.local, ["activeSessionId", "defaultConnectionId"]),
            connectionStore.list(), repository.listSessions(), hasPageBridge ? chrome.windows.getCurrent() : undefined,
          ]);
          if (closing) return;
          panelWindowId.current = panelWindow?.id;
          setSessions(history); setConnections(storedConnections);
          setCurrentPage(page); setTabs(available);
          defaultDraftPage.current = page;
          lastSyncedKeyRef.current = key;
          if (state) applyPanelState(state);
          const previous = page && state ? (await recordActivePage(trackedPage(page)).catch(error => {
            reportError(safeError(error)); return state;
          })).previousPage : state?.previousPage;
          if (closing) return;
          setPreviousPage(previous);
          const bound = state?.sidebarMode === "per-page" && key && state.tabBindings[key];
          if (bound) setSessionId(bound);
          else if (state?.sidebarMode === "per-page" && state.explicitOpen) {
            setContinuationFrom(state.lastMeaningfulSessionId);
            setShowContinuationBar(!!state.lastMeaningfulSessionId || !!history.length ||
              !!previous && available.some(tab => bindingKey(tab) === pageBindingKey(previous.tabId, previous.url) && bindingKey(tab) !== key));
          } else if (typeof saved.activeSessionId === "string" && saved.activeSessionId.trim()) setSessionId(saved.activeSessionId);
          if (typeof saved.defaultConnectionId === "string") {
            setConnectionId(isLegacyAccountConnection(saved.defaultConnectionId) ? "" : saved.defaultConnectionId);
          }
        }
        setReady(true);
      } catch (error) { reportError(safeError(error)); }
    })();
    return unsubscribe;
  }, []);

  // Discard reads that finish after session navigation or a newer repository refresh.
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void Promise.all([repository.listSessions(), repository.listTurns(sessionId), repository.listMaterials(sessionId), repository.listAgentStates(sessionId)]).then(([history, messages, materials, agents]) => {
      if (!cancelled) { setSessions(history); setTurns(messages); setSavedMaterials(materials); setAgentStates(agents); setHistorySession(sessionId); }
    }).catch(() => setNotice("无法读取历史，请检查扩展存储空间。"));
    setRecords(diagnostics.records());
    return () => { cancelled = true; };
  }, [ready, revision, sessionId]);

  useEffect(() => {
    if (!ready || !panelVisible) return;
    let cancelled = false;
    setDraftSession(null);
    // Restore after queued writes so switching sessions cannot resurrect an older draft.
    const writesBeforeRestore = draftWrites.current;
    const previousDraft = draftValue.current;
    void repository.getDraftState(sessionId, writesBeforeRestore).then(value => {
      if (cancelled || activeSession.current !== sessionId) return;
      if (draftValue.current !== previousDraft) { setDraftSession(sessionId); return; }
      if (value.sharedPages === undefined) {
        const page = !session && defaultDraftPage.current;
        value = { ...value, sharedPages: page ? [sharedPage(page)] : [] };
      }
      showDraft(value, sessionId); setDraftSession(sessionId);
    }).catch(() => setNotice("无法恢复草稿，请检查扩展存储。"));
    return () => { cancelled = true; };
  }, [ready, sessionId, panelVisible]);

  function rememberOpenSession(id: string) {
    if (inExtension) return chrome.storage.local.set({ activeSessionId: id })
      .catch(() => setNotice("最近会话尚未保存，扩展存储写入失败。"));
  }

  useEffect(() => {
    if (active && session) void rememberOpenSession(session.id);
  }, [active, session?.id]);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void draftWrites.current.then(() => repository.listUnsentDrafts()).then(items => {
      if (!cancelled) setUnsentDrafts(items);
    }).catch(error => reportError(safeError(error)));
    return () => { cancelled = true; };
  }, [ready, sessionId, view]);

  function showDraft(value: DraftState, id: string) {
    const current = { ...value, sessionId: id };
    draftValue.current = current;
    setDraftState(current);
  }

  /** Snapshot and serialize draft writes so slow storage cannot overwrite newer typing or citations. */
  function persistDraft(value: DraftState, id = sessionId): Promise<void> {
    const frozen = structuredClone(value);
    const write = draftWrites.current.catch(() => {}).then(async () => {
      await repository.saveDraftState(id, frozen);
      await rememberEditedDraft(id, frozen);
    });
    draftWrites.current = write;
    return write;
  }

  /** Edit only after both history and draft are loaded for the current conversation. */
  function updateDraft(changes: Partial<DraftState>) {
    if (!canEditDraft) return;
    const updated = { ...draftValue.current, ...changes };
    showDraft(updated, sessionId);
    void persistDraft(updated).catch(() => setNotice("草稿尚未保存，扩展存储写入失败。"));
  }

  /** Refresh page identity and permissions without capturing page contents. */
  async function refreshPage() {
    if (!hasPageBridge || document.visibilityState === "hidden") return;
    const request = ++pageRevision.current;
    try {
      const [available, state] = await Promise.all([listPageTabs(), getPanelState()]);
      const page = available.find(tab => tab.tabActive) ?? null;
      if (request === pageRevision.current) { setCurrentPage(page); setTabs(available); applyPanelState(state); setPageError(""); }
    } catch (error) {
      if (request === pageRevision.current) { setCurrentPage(null); setTabs([]); setPageError(message(safeError(error))); }
    } finally {
      if (request === pageRevision.current) setPanelVisible(true);
    }
  }

  /** Bring the side-panel document forward before focusing the composer textarea. */
  function focusComposer() { window.focus?.(); promptInput.current?.focus(); }

  /** Merge queued selections into the draft and acknowledge delivery only after durable storage. */
  async function receiveSelections() {
    if (!hasPageBridge || !canEditDraft || pending || running || actionInFlight || inboxBusy.current || document.hidden) return;
    inboxBusy.current = true;
    const receivingSession = sessionId;
    try {
      const inbox = await peekSelections();
      if (activeSession.current !== receivingSession || actionInFlight || document.hidden) return;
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
      if (currentView.current === "chat" && !promptInput.current?.disabled) focusComposer();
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
    const update = () => { void refreshPage(); };
    update();
    const unsubscribe = subscribePageChanges(update);
    // Chrome keeps a separate document for each tab panel. A sibling may edit the same
    // draft or change this tab's binding while this document is hidden.
    const visible = () => {
      if (document.visibilityState === "hidden") {
        ++pageRevision.current;
        setPanelVisible(false);
        setDraftSession(null);
      } else {
        resumingPanel.current = true;
        update();
      }
    };
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", visible);
    return () => { ++pageRevision.current; window.removeEventListener("focus", update); document.removeEventListener("visibilitychange", visible); unsubscribe(); };
  }, [ready]);

  const currentKey = currentPage && bindingKey(currentPage);
  useEffect(() => {
    if (sidebarMode === "global" || (!resumingPanel.current && currentKey === lastSyncedKeyRef.current)) void receiveSelections();
  }, [tabs, sidebarMode, canEditDraft, sessionId, pending, running]);

  useEffect(() => {
    if (!hasPageBridge) return;
    return subscribeComposerFocus(() => {
      if (!active || !ready || document.hidden || pending || running || pageBusy || actionInFlight || sendRequest || promptInput.current?.disabled) return;
      if (currentView.current === "chat") focusComposer();
      else setView("chat");
    });
  }, [active, ready, pending, running, pageBusy, sendRequest]);

  // Tie live selection and tab marks to the mounted owner. Ignore stale events across chat switches.
  useEffect(() => {
    if (!hasPageBridge || !canEditDraft) return;
    let disposed = false;
    const watcher = watchSidebarContext(sessionId, (value, error) => {
      if (disposed || actionInFlight) return;
      lastSelectionEvent.current = { id: value?.id };
      if (value && value.id === dismissedSelection.current) {
        setLiveSelectionError(undefined);
        return;
      }
      dismissedSelection.current = undefined;
      setSelection(value);
      setLiveSelectionError(value ? undefined : error);
    });
    sidebar.current = watcher;
    return () => {
      disposed = true; watcher.dispose(); sidebar.current = null; dismissedSelection.current = undefined;
      setSelection(null); setLiveSelectionError(undefined); setScreenPreview(null);
    };
  }, [canEditDraft, sessionId]);
  useEffect(() => {
    // A confirmation still needs live updates. Pausing observation clears the worker's selection.
    sidebar.current?.setPages((draftState.sharedPages ?? []).flatMap(page =>
      tabs.some(tab => sameDocument(tab.identity, page.identity)) ? [page.identity] : []),
      view === "chat" && editing ? currentPage?.identity ?? null : null);
  }, [draftState.sharedPages, tabs, currentPage, view, editing, draftSession, sessionId]);
  useEffect(() => {
    setSelection(null); setLiveSelectionError(undefined); dismissedSelection.current = undefined;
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

  async function bindPages(pages: Pick<TrackedPageRef, "tabId" | "url">[], id: string, meaningful = false) {
    await bindPageSession(pages, id, { meaningful });
    setTabBindings(current => {
      const next = { ...current };
      for (const page of pages) {
        const key = pageBindingKey(page.tabId, page.url);
        if (key) next[key] = id;
      }
      return next;
    });
    if (meaningful) setLastMeaningfulSessionId(id);
  }

  async function rememberEditedDraft(id: string, value: DraftState) {
    await rememberOpenSession(id);
    if (id !== activeSession.current || editedSession.current === id || !hasDraftContent(value)) return;
    const home = defaultDraftPage.current;
    const key = home && bindingKey(home);
    if (sidebarMode === "per-page" && home && key && !tabBindings[key]) {
      await bindPages([home.identity], id, true);
    } else {
      await setMeaningfulSession(id);
      setLastMeaningfulSessionId(id);
    }
    editedSession.current = id;
  }

  async function rememberLeaving() {
    await draftWrites.current;
    if (session || running || hasDraftContent(draftValue.current)) {
      await setMeaningfulSession(sessionId);
      setLastMeaningfulSessionId(sessionId);
      return true;
    }
    return false;
  }

  function selectSession(id: string) {
    if (id === activeSession.current) return;
    defaultDraftPage.current = currentPage;
    editedSession.current = undefined;
    activeSession.current = id;
    queuedScreenSend.current = false; setSendAfterCapture(false);
    setSelection(null); setLiveSelectionError(undefined); setScreenPreview(null); setDraftSession(null); setHistorySession(null); setTurns([]); setSavedMaterials([]); setAgentStates([]);
    showDraft({ text: "", materials: [] }, id); setSessionId(id);
  }

  function openSession(id?: string) {
    if (!ready || pending || pageBusy || actionInFlight || sendRequest) return;
    if (!active) {
      if (id && sessions.some(item => item.id === id)) { selectSession(id); setView("chat"); }
      return;
    }
    void action("navigation", async () => {
      await rememberLeaving();
      if (!id && currentPage && currentKey) {
        await unbindPage(currentPage.identity.tabId, currentPage.identity.url);
        setTabBindings(current => { const next = { ...current }; delete next[currentKey]; return next; });
      }
      if (id) await rememberOpenSession(id);
      focusRestoredDraft.current = true;
      selectSession(id ?? crypto.randomUUID());
      lastSyncedKeyRef.current = currentKey;
      setShowContinuationBar(false); setView("chat");
    });
  }

  const previousKey = previousPage && pageBindingKey(previousPage.tabId, previousPage.url);
  const otherTabs = tabs.filter(tab => bindingKey(tab) !== currentKey && !selectedPages.some(page => bindingKey(page) === bindingKey(tab)));
  const previousPageCandidate = otherTabs.find(tab => bindingKey(tab) === previousKey) ??
    (primarySession && otherTabs.find(tab => tabBindings[bindingKey(tab)!] === primarySession.id));

  useEffect(() => {
    if (!hasPageBridge || !ready || !active || !panelVisible || document.hidden || draftSession !== sessionId || historySession !== sessionId ||
        !currentPage || !currentKey || pending || pageBusy || actionInFlight) return;
    const resuming = resumingPanel.current;
    if (!sendRequest) resumingPanel.current = false;
    const transition = resolvePageSessionTransition({ sidebarMode, sendRequestOpen: !!sendRequest, currentPage,
      lastSyncedKey: resuming ? null : lastSyncedKeyRef.current,
      currentSharedPages: resuming ? [] : (draftValue.current.sharedPages ?? []).filter(page => !page.referenceOnly),
      currentSessionId: sessionId, tabBindings, hasMeaningfulHistoryOrPrevPage: !!primarySession || !!previousPageCandidate });
    if (transition.action === "stay" && transition.reason !== "already_bound" && transition.reason !== "already_shared") return;
    lastSyncedKeyRef.current = currentKey;
    void action("navigation", async () => {
      const leavingMeaningful = !resuming && transition.action !== "stay" && await rememberLeaving();
      const { previousPage: previous } = await recordActivePage(trackedPage(currentPage));
      setPreviousPage(previous);
      if (transition.action === "stay") {
        defaultDraftPage.current = currentPage;
        if (transition.reason === "already_shared") await bindPages([currentPage.identity], sessionId);
        setShowContinuationBar(false);
      } else {
        const isNew = transition.action === "new_chat";
        selectSession(isNew ? crypto.randomUUID() : transition.sessionId);
        if (!isNew) await rememberOpenSession(transition.sessionId);
        setContinuationFrom(leavingMeaningful ? sessionId : lastMeaningfulSessionId);
        setShowContinuationBar(isNew && (!!leavingMeaningful || !!primarySession || !!lastMeaningfulSessionId || !!previous &&
          tabs.some(tab => bindingKey(tab) === pageBindingKey(previous.tabId, previous.url) && bindingKey(tab) !== currentKey)));
      }
    });
  }, [active, ready, panelVisible, draftSession, historySession, currentPage, sessionId, tabBindings, sidebarMode, sendRequest, pending, pageBusy]);

  function continueSession(id: string) {
    if (!editing) return;
    const source = draftValue.current;
    const addLiveQuote = liveSelection && !source.materials.some(item => item.id === liveSelection.id);
    void action("navigation", async () => {
      await draftWrites.current;
      await repository.continueDraft(source.sessionId, id, {
        ...source, materials: addLiveQuote ? [...source.materials, liveSelection] : source.materials,
      }, currentPage ? sharedPage(currentPage) : undefined);
      await rememberOpenSession(id);
      await bindPages(currentPage ? [currentPage.identity] : [], id, true);
      selectSession(id); setShowContinuationBar(false);
    });
  }

  function includePreviousPage(tab: PageInfo) {
    if (!editing) return;
    if (selectedPages.length >= 100) { setNotice("最多同时选择 100 个标签页。"); return; }
    void action("navigation", async () => {
      updateDraft({ sharedPages: [...selectedPages, { ...sharedPage(tab), referenceOnly: true }] });
      await draftWrites.current;
      if (currentPage) await bindPages([currentPage.identity], sessionId);
      setShowContinuationBar(false);
      focusRestoredDraft.current = true;
    });
  }

  function stopTurn() {
    // The stop control becomes a disabled submit button as soon as the worker settles.
    if (document.activeElement === stopButton.current) promptInput.current?.focus({ preventScroll: true });
    void cancelWorkerTurn(sessionId).then(result => setRunningSessions(new Set(result.runningSessionIds)))
      .catch(error => reportError(safeError(error)));
  }

  /** Serialize user actions and convert failures into redacted diagnostics and actionable notices. */
  async function action(stage: string, fn: () => Promise<void>) {
    if (!active || closing || actionInFlight) return;
    actionInFlight = true;
    setPendingStage(stage); setNotice("");
    try { await fn(); }
    catch (error) { const code = safeError(error); diagnostics.record(stage, "fail", code); reportError(code); }
    finally { actionInFlight = false; setPendingStage(undefined); notify(); }
  }

  function restorePrompt(turn: TurnRecord) {
    if (!editing || hasDraft) return;
    return action("history", async () => {
      await draftWrites.current;
      const materials = await repository.getMaterials(sessionId, turn.materialIds);
      const restored = { ...draftValue.current, attachments: turn.attachments ?? [], text: turn.prompt, materials: materials.filter(item => item.kind === "selection"),
        mode: turn.mode ?? "fast", reasoningEffort: turn.reasoningEffort };
      await repository.deleteIncompleteTurn(sessionId, turn.id, restored);
      focusRestoredDraft.current = true;
      showDraft(restored, sessionId);
    });
  }

  function removeSharedPage(page: SharedPage) {
    if (!editing) return;
    const remaining = (draftValue.current.sharedPages ?? []).filter(item => !sameDocument(item.identity, page.identity));
    updateDraft({ sharedPages: remaining });
    if (page.referenceOnly || remaining.some(item => bindingKey(item) === bindingKey(page))) return;
    draftWrites.current = draftWrites.current.then(() => unbindPage(page.identity.tabId, page.identity.url, sessionId));
    void draftWrites.current.catch(error => reportError(safeError(error)));
  }

  function toggleTab(tabId: number) {
    const tab = tabs.find(item => item.identity.tabId === tabId);
    if (!tab || !editing) return;
    const pages = draftValue.current.sharedPages ?? [];
    const included = pages.find(item => sameDocument(item.identity, tab.identity));
    if (included) return removeSharedPage(included);
    if (pages.length >= 100) { setNotice("最多同时选择 100 个标签页。"); return; }
    updateDraft({ sharedPages: [...pages, sharedPage(tab)] });
    draftWrites.current = draftWrites.current.then(() => bindPageSession([tab.identity], sessionId, { temporary: true }));
    void draftWrites.current.catch(error => reportError(safeError(error)));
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
        ? alreadySelected ? [] : [{ ...page, ...sharedPage(live) }] : [item]) });
      await refreshPage();
    } catch (error) { reportError(safeError(error)); }
    finally { setPageBusy(false); }
  }

  async function addFiles(files: File[], source?: SharedPage) {
    if (!editing || !files.length || activeSession.current !== sessionId) return false;
    let imported = false;
    await action("draft", () => {
      draftWrites.current = draftWrites.current.catch(() => {}).then(async () => {
        const { draft, errors } = await repository.addAttachmentsToDraft(sessionId, draftValue.current, files, source);
        if (draft) { showDraft(draft, sessionId); await rememberEditedDraft(sessionId, draft); imported = true; }
        if (errors.length) setNotice(errors.map(({ name, error }) => name + " · " + message(safeError(error))).join(" / "));
      });
      return draftWrites.current;
    });
    return imported;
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

  const attachmentItem = useCallback((ref: AttachmentRef, index?: number) => {
    return { id: ref.id, kind: ref.kind, title: index === undefined ? ref.name : `A${index + 1} · ${ref.name}`,
      detail: ref.source?.title ?? `${Math.max(1, Math.ceil(ref.size / 1024))} KB`,
      url: ref.source?.url, loadDataUrl: () => loadAttachmentDataUrl(ref) };
  }, [loadAttachmentDataUrl]);

  const draftItems: ComposerItem[] = [
    ...resolved.map(({ page, live, snapshot }): ComposerItem => ({
      id: "page:" + JSON.stringify(page.identity), kind: "page", title: live?.title || page.title || page.identity.url,
      identity: page.identity, iconUrl: live?.cachedIconUrl, url: page.identity.url, text: !live ? snapshot?.text : undefined,
      detail: live ? hasSendConsent(live.sendConsents ?? [], live, recipient, mode, resolved.length === 1) ? "已授权 · 发送时读取" :
        live.autoRead ? "可读取 · 发送前确认" : "发送时确认" :
        snapshot ? "已存快照 · " + new Date(snapshot.capturedAt).toLocaleString("zh-CN") : "尚无快照",
      onRemove: editing ? () => removeSharedPage(page) : undefined,
      refreshLabel: live ? "允许读取网页" : undefined,
      onRefresh: !editing ? undefined : !live ? () => void refreshSource(page) :
        !live.browserPermission || live.permission === "required" ? () => void authorizePage(live) : undefined,
    })),
    ...draftMaterials.map((material): ComposerItem => ({
      id: material.id, kind: material.kind, title: material.source.title || material.source.url, url: material.source.url, text: material.text,
      identity: material.source, iconUrl: tabs.find(tab => sameDocument(tab.identity, material.source))?.cachedIconUrl,
      detail: material.kind === "page" ? "本机网页快照" : "已固定",
      onRemove: editing ? () => {
        dismissedSelection.current = material.id;
        if (selection?.id === material.id) setSelection(null);
        updateDraft({ materials: draftValue.current.materials.filter(item => item.id !== material.id) });
      } : undefined,
    })),
    ...(liveSelection ? [{ id: liveSelection.id, kind: "selection" as const, title: liveSelection.source.title || liveSelection.source.url,
      identity: liveSelection.source, iconUrl: tabs.find(tab => sameDocument(tab.identity, liveSelection.source))?.cachedIconUrl,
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
  async function send() {
    if (!apiConnection || !draft.trim() || !canSend || actionInFlight || checkingSend.current || sendRequest) return;
    // Snapshot mutable selections before awaiting; later UI changes must not redirect this request.
    const frozenSessionId = sessionId;
    if (captureInFlight.current) {
      queuedScreenSend.current = true; sidebar.current?.finishScreenshot(); return;
    }
    if (!hasPageBridge || !sendTarget) { reportError("page_bridge_unavailable"); return; }
    const draftAtSend = draftValue.current;
    const prompt = draft.trim();
    const frozenMode = draftAtSend.mode ?? "fast";
    const frozenEffort = draftAtSend.reasoningEffort;
    const frozenConnection = structuredClone(apiConnection);
    let files: AttachmentRef[];
    try {
      files = snapshotAttachments(draftAtSend.attachments);
    } catch (error) { reportError(safeError(error)); return; }
    const attachmentTurns = turns.filter(turn => turn.status === "completed" && turn.attachments?.length);
    const frozenBinding = { connectionRevisionId: frozenConnection.id, accountRegistrationId: frozenConnection.accountRegistrationId, modelId: frozenConnection.modelId };
    const historyAttachments = attachmentTurns
      .flatMap(turn => (turn.attachments ?? []).map(file => file.name));
    const missing = resolved.find(item => !item.live && !item.snapshot);
    if (missing) { setNotice(`「${missing.page.title}」尚无快照。请重新打开并更新，或从本轮移除。`); return; }
    const intentIsCurrent = (target: SendTarget) => sameSendTarget(liveTarget.current, target) &&
      draftValue.current === draftAtSend && !closing && !actionInFlight;
    checkingSend.current = true; setCheckingSession(sessionId);
    let draftSources: MaterialSnapshot[] = [];
    let effectiveLiveSelection = liveSelection;
    const eventAtSend = lastSelectionEvent.current;
    try {
      const [pages, apiGranted, flushed] = await Promise.all([
        Promise.all(resolved.map(async item => ({ ...item, live: item.live ? await getPage(item.live.identity) : undefined }))),
        hasApiPermission(frozenConnection),
        sidebar.current?.flushSelection?.().catch(() => null) ?? Promise.resolve(null),
      ]);
      // The probe may beat the debounced preview. Its matching selection event can render
      // before or after the reply, but only the probed quote may appear in the disclosure.
      const sampled = flushed && !flushed.unchanged ? flushed : null;
      // A selection can appear and be cleared again while the other tabs are checked.
      // Comparing only the initial and final rendered previews misses that change.
      if (lastSelectionEvent.current !== eventAtSend &&
          lastSelectionEvent.current?.id !== (sampled ? sampled.material?.id : selection?.id)) {
        setNotice("选区已变化，请核对后重新发送。");
        return;
      }
      if (sampled) {
        const quote = sampled.material;
        effectiveLiveSelection = quote && quote.id !== dismissedSelection.current &&
          !draftAtSend.materials.some(item => item.id === quote.id) ? quote : null;
      }
      const target = { ...sendTarget, liveSelectionId: effectiveLiveSelection?.id };
      if (!intentIsCurrent(sendTarget) && !intentIsCurrent(target)) return;
      if (sampled) {
        if (sampled.material?.id !== dismissedSelection.current) dismissedSelection.current = undefined;
        setSelection(effectiveLiveSelection);
        setLiveSelectionError(sampled.error);
      }
      draftSources = snapshotMaterials([...draftAtSend.materials, ...(effectiveLiveSelection ? [effectiveLiveSelection] : [])]);
      const coveredQuote = (quote: MaterialSnapshot) => quote.kind === "selection" && pages.some(({ live }) => live && sameDocument(live.identity, quote.source));
      const livePagesOnly = pages.length > 0 && pages.every(item => item.live) && draftSources.every(coveredQuote) &&
        !files.length && attachmentTurns.every(turn => turn.sessionId === sessionId && sameBinding(turn.binding, frozenBinding));
      const openedPage = livePagesOnly && pages.length === 1 && !!pages[0].live && isOpenedPage(pages[0].live);
      const needsConsent = (page: PageInfo) => !hasSendConsent(page.sendConsents ?? [], page, recipient, frozenMode, openedPage);
      const newPages = pages.flatMap(({ live }) => live && needsConsent(live) ? [live] : []);
      if (apiGranted && livePagesOnly && !newPages.length) {
        void submit(pages, newPages, false, openedPage);
      } else {
        setSendRequest({
          target, recipient, mode: frozenMode, historyAttachments,
          rememberOpenedPages: openedPage && newPages.length > 0,
          mayFallBackToQuotes: draftSources.some(item => item.kind === "selection") && pages.some(item => item.live),
          sources: [
            ...pages.map(({ live, snapshot }) => {
              if (!live) return { name: snapshot!.source.title, url: snapshot!.source.url,
                detail: "本机网页快照 · " + new Date(snapshot!.capturedAt).toLocaleString("zh-CN") };
              if (openedPage && needsConsent(live)) return { name: live.title, url: live.identity.url, detail: "当前页的可见正文" };
              const scope = live.permission === "site" ? "此站点" : "此文档";
              return { name: live.title, url: live.identity.url,
                detail: needsConsent(live) ? "可见正文 · 本次会话记住" + scope : "可见正文 · 沿用发送授权" };
            }),
            ...draftSources.map(item => ({ name: item.source.title, url: item.source.url,
              detail: item.kind === "page" ? "本机网页快照" : "重点引用 · " + item.text.slice(0, 120) })),
            ...files.map(item => ({ name: item.name, url: item.source?.url, detail: "重点附件 · " + item.mimeType })),
          ],
          confirm() {
            setSendRequest(undefined);
            if (!intentIsCurrent(target)) { setNotice("对话或草稿已更新，请核对后再次发送。"); return; }
            void submit(pages, newPages, !apiGranted, openedPage);
          },
        });
      }
    } catch (error) { reportError(safeError(error)); }
    finally { checkingSend.current = false; setCheckingSession(undefined); }

    async function submit(pages: typeof resolved, newPages: PageInfo[], requestApiHost: boolean, openedPage: boolean) {
      focusRestoredDraft.current = true;
      await action("inference", async () => {
        if (!credentials.has(frozenConnection.id)) throw new ExecutionError("api_key_required");
        await authorizeSend(newPages, frozenConnection, frozenMode, requestApiHost);
        let includedDraftSources = draftSources;
        const captures: MaterialSnapshot[] = [];
        const skipped: string[] = [];
        for (const { live, snapshot } of pages) {
          if (!live) { captures.push(snapshot!); continue; }
          try {
            captures.push(await captureSelectedPage(live.identity, {
              recipient, mode: frozenMode, confirmed: newPages.includes(live), rememberSite: live.permission === "site", openedPage,
            }));
          } catch (error) {
            includedDraftSources = selectionFallback(error, draftSources);
            skipped.push(live.title);
          }
        }
        if (skipped.length) setNotice(`以下网页正文超过预算，本轮仅发送所附引用、其他已选材料和相关历史：${skipped.join("、")}。`);
        const materials = [...new Map([...includedDraftSources, ...captures].map(item => [item.id, item])).values()];
        const pageIdentities = materials.filter(item => item.kind === "page").map(item => item.source);
        await draftWrites.current;
        // A page read early in the batch can be revoked or navigated while later pages are captured.
        for (const { live } of pages) {
          if (!live) continue;
          const current = await getPage(live.identity);
          if (openedPage && !isOpenedPage(current)) throw new ExecutionError("page_permission_revoked");
          if (!hasSendConsent(current.sendConsents ?? [], current, recipient, frozenMode, openedPage)) throw new ExecutionError("page_permission_revoked");
        }
        const requestId = crypto.randomUUID();
        scroll.prepareQuestion(requestId);
        const started = await startWorkerTurn({ requestId, sessionId: frozenSessionId,
          connection: frozenConnection, mode: frozenMode, reasoningEffort: frozenEffort,
          prompt, materials, pageIdentities, attachments: files,
          sharedPages: pages.map(({ page, snapshot }) => ({ ...page, ...(snapshot ? { snapshotId: snapshot.id } : {}) })),
        });
        dismissedSelection.current = effectiveLiveSelection?.id ?? draftAtSend.materials.at(-1)?.id;
        setSelection(null); setLiveSelectionError(undefined); setRunningSessions(new Set(started.runningSessionIds));
        if (activeSession.current === frozenSessionId) showDraft(started.nextDraft, frozenSessionId);
        const sentPages = pages.filter(({ page, live }) => !page.referenceOnly &&
          (!live || captures.some(material => sameDocument(material.source, live.identity))));
        await bindPages(sentPages.map(({ page }) => page.identity), frozenSessionId, true);
        await rememberOpenSession(frozenSessionId);
        setShowContinuationBar(false);
      });
    }
  }

  /** Download the bounded stage log and release its object URL after the browser starts the download. */
  function exportDiagnostics() {
    const url = URL.createObjectURL(new Blob([diagnostics.export()], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = "page2models-lifecycle-results.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const canOpenConversation = ready && active && !pending && !pageBusy;
  const defaultConnection = connections.find(item => item.id === connectionId && !item.deleted);
  const defaultConnectionName = defaultConnection?.label ?? "尚未设置";
  const thinkSearchHint = "由所选模型服务托管网页搜索";
  const preparing = !running && (checkingSession === sessionId || pendingStage === "inference");
  const restoring = !notice && (!ready || historySession !== sessionId || draftSession !== sessionId);
  const composerHint = running ? "正在回答，按 Esc 停止" : preparing ? "正在准备发送…" :
    pendingStage === "draft" ? "正在添加附件…" : pageBusy ? "正在更新网页…" : mode === "think" ? thinkSearchHint : "";
  const pageHint = pageError;
  const promptDescription = [pageHint && "composer-page", composerHint && "composer-hint"].filter(Boolean).join(" ");
  const hasQuote = draftItems.some(item => item.kind === "selection");
  const hasPage = draftItems.some(item => item.kind === "page");
  const promptPlaceholder = hasQuote ? "就所选文字提问…" : turns.length ? "继续追问…" :
    attachments.length ? "就附件提问…" : hasPage ? "就网页内容提问…" : "想问些什么？";
  const setup = !restoring && !notice && !turns.length && !session && ready && active && inExtension && !apiConnection;
  const chatTitle = session?.title || "Page2Models";
  // A saved failure has a persistent explanation and recovery action in its own reply.
  const banner = noticeTurn && turns.some(turn => turn.id === noticeTurn && turn.errorCode) ? "" : notice;

  function fillPrompt(text: string) {
    if (!editing || draft.trim()) return;
    updateDraft({ text });
    promptInput.current?.focus({ preventScroll: true });
  }

  function openHandoff(turnId?: string) {
    setHandoffTurnId(turnId);
    setView("handoff");
  }

  /** Navigate within the execution document and optionally reset connection-detail navigation. */
  function openSettings(page: SettingsPage = "home", resetConnection = true) {
    if (view !== "settings") categoryToRestore.current = null;
    else if (settingsPage === "home" && document.activeElement?.tagName === "BUTTON")
      categoryToRestore.current = document.activeElement as HTMLButtonElement;
    if (page === "connections" && resetConnection) setFocusConnection(current => ({ id: "", request: (current?.request ?? 0) + 1 }));
    setSettingsPage(page); setView("settings");
    settingsScroll.current?.scrollTo?.({ top: 0 });
  }
  /** Increment the request counter so reopening the same connection still resets its detail view. */
  function openConnection(id = selectedConnectionId) {
    setFocusConnection(current => ({ id, request: (current?.request ?? 0) + 1 }));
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
  // Panels remain mounted; hiding settings or chat must not terminate the active request.
  return <main className="app-shell" onKeyDown={event => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    if (view === "settings" && settingsPage !== "home") openSettings();
    else if (view !== "chat") setView("chat");
    else if (running && !sendRequest && !event.repeat) stopTurn();
    else return;
    event.preventDefault();
  }}>
    {sendRequest && <SendConfirmation request={sendRequest} current={sendTarget} onCancel={() => {
      setSendRequest(undefined); focusRestoredDraft.current = true;
    }} />}
    <section className="chat-view" hidden={view !== "chat"} inert={view !== "chat"} aria-label="对话">
      <header className="app-header">
        <div className="wordmark" title={[chatTitle, buildVersion && `v${buildVersion}`].filter(Boolean).join(" · ")}>
          <img className="sidebar-brand-icon" src="icons/page-48.png" alt="" />
          <h1 key={chatTitle}>{chatTitle}</h1>
        </div>
        <div className="chat-header-actions">
          <button className="icon-button" aria-label="历史对话" title="历史对话" onClick={() => setView("history")}><Icon name="history" /></button>
          <button className="icon-button" aria-label="新建对话" title="新建对话" disabled={!canOpenConversation} onClick={() => openSession()}><Icon name="compose" /></button>
          <ChatMenu sessions={conversations} runningSessions={runningSessions} currentId={sessionId} canSwitch={ready && !pending && !pageBusy}
            triggerRef={settingsButton} onSession={openSession} onHistory={() => setView("history")} onMaterials={() => setView("materials")}
            onSettings={() => openSettings()} onHandoff={ready ? () => openHandoff() : undefined} onNewChat={canOpenConversation ? () => openSession() : undefined} />
        </div>
      </header>
      {!setup && !restoring && (connectionHint || banner) && <div className="connection-notice" role="status">
        <span className="status-dot" aria-hidden="true" /><span>{banner || connectionHint}</span>
        {banner && noticeTarget ? <button className="text-button" onClick={() => openRecovery(noticeTarget)}>去配置</button> : banner ? <button className="text-button" onClick={() => setNotice("")}>关闭</button> : ready && active && !connectionReady && <button className="text-button" onClick={() => openConnection()}>配置连接</button>}
      </div>}
      <div className="message-stage">
        <div className="messages-scroll" ref={scroll.viewport} tabIndex={0} aria-label="对话消息">
          <div className="messages-content" key={sessionId}>
            {!turns.length && <Welcome loading={restoring ? (session ? "正在恢复对话…" : "正在准备对话…") : undefined}>
              {setup && <div className="connection-notice setup-notice" role="status">
                <span>{connectionHint}</span>
                <button onClick={() => openConnection()}><Icon name="models" />配置连接<Icon name="next" /></button>
              </div>}
            </Welcome>}
            {turns.map(turn => {
              const streaming = turn.status === "running" || turn.status === "queued";
              return <article className="turn" key={turn.id} aria-label="问答" data-streaming={streaming}>
              <Question text={turn.prompt} editing={editing} hasDraft={!!draft.trim()} onReuse={fillPrompt} />
              <div className="assistant-message" data-status={turn.status}>
                <div className="assistant-label">
                  <PageMark busy={streaming} />
                  <span className="assistant-name">{streaming && !turn.output ?
                    turn.status === "queued" ? "等待回答" : turn.mode === "think" ? "正在思考" : "正在等待回复" : "Page2Models"}</span>
                  <span className="mode-badge">{turn.mode === "think" ? "Think" : "Fast"}{turn.reasoningEffort && ` · 思考强度 ${effortLabels[turn.reasoningEffort]}`}</span>
                </div>
                <AnswerBody turn={turn} states={agentStates} materials={savedMaterials} describe={attachmentItem} />
                <div className="answer-actions">
                  <span className={`turn-status ${turn.status}${streaming && !turn.output ? " sr-only" : ""}`} role="status">{streaming && <i aria-hidden="true" />}{turnText[turn.status]}</span>
                  {!!turn.output && <CopyButton text={turn.output} label="复制回答" />}
                  {turn.status === "completed" && <button className="handoff-button" onClick={() => openHandoff(turn.id)}><Icon name="handoff" />交接给 Agent</button>}
                </div>
                {turn.errorCode && <p className="turn-error" role="status">{message(turn.errorCode)} {!readOnlyConnection && settingsForError(turn.errorCode) && <button className="text-button" onClick={() => openRecovery(settingsForError(turn.errorCode!)!)}>去配置</button>}</p>}
                {["failed", "interrupted", "cancelled"].includes(turn.status) && <button className="text-button restore-prompt"
                  disabled={!editing || hasDraft}
                  title={draft.trim() ? "请先处理当前草稿，以免覆盖。" : "将问题放回输入框，由你决定是否再次发送"}
                  onClick={() => void restorePrompt(turn)}>将问题放回输入框</button>}
              </div>
            </article>;
            })}
          </div>
        </div>
        {scroll.showLatest && <button className="jump-latest" onClick={scroll.jump} aria-label="回到最新消息" title="回到最新消息"><Icon name="down" /></button>}
      </div>
      <footer className="composer-dock">
        {!turns.length && editing && !restoring && <div className="suggestions-slot" inert={!!draft.trim()}>
          <Suggestions context={hasQuote ? "selection" : attachments.length ? "files" : selectedPages.length > 1 ? "pages" : hasPage ? "page" : "blank"}
            onPick={fillPrompt} />
        </div>}
        {!turns.length && showContinuationBar && (primarySession || previousPageCandidate) &&
          <ContinuationBar primary={primarySession} others={otherSessions} previous={previousPageCandidate}
            runningSessions={runningSessions} disabled={!editing} onContinue={continueSession}
            onInclude={() => previousPageCandidate && includePreviousPage(previousPageCandidate)} onDismiss={() => setShowContinuationBar(false)} />}
        <form className="composer" data-running={running} data-preparing={preparing} onSubmit={event => { event.preventDefault(); if (canSend) void send(); }}>
          {pageHint && <p className="page-hint" id="composer-page">{pageHint}</p>}
          {canEditDraft && pendingSelection && <div className="selection-consent" role="status">
            <span>引用来自 {pendingSelection.title || pendingSelection.origin}，需允许读取该文档。</span>
            <div className="row"><button type="button" className="text-button" disabled={pageBusy || pending || running || !active} onClick={() => authorizePage(pendingSelection)}>允许加入选区</button>
              <button type="button" className="text-button" disabled={pageBusy} onClick={() => void discardPendingSelection().then(() => setPendingSelection(null)).catch(error => reportError(safeError(error)))}>拒绝</button></div>
          </div>}
          {canEditDraft && !pendingSelection && !liveSelection && liveSelectionError && <div className="selection-consent" role="status">
            <span>{liveSelectionHint(liveSelectionError)}</span>
          </div>}
          <ComposerContext key={sessionId} items={draftItems} />
          <div className="composer-toolbar">
            <ComposerAddMenu tabs={tabs.map(tab => ({ id: tab.identity.tabId, title: tab.title, url: tab.identity.url, iconUrl: tab.cachedIconUrl,
              current: !!currentPage && sameDocument(tab.identity, currentPage.identity),
              selected: selectedPages.some(page => sameDocument(page.identity, tab.identity)) }))}
              canCapture={!!currentPage} canNewChat={canOpenConversation} disabled={!canOpenConversation} canEditContext={editing}
              onOpen={() => void refreshPage()} onToggleTab={toggleTab} onCapture={() => void selectScreen()}
              onFiles={files => void addFiles(files)} onNewChat={() => openSession()} />
            <div className="composer-input">
              <label className="sr-only" htmlFor="prompt">输入问题</label>
              <textarea ref={promptInput} id="prompt" rows={1} value={draft} maxLength={50_000} onFocus={() => sidebar.current?.finishScreenshot()}
                disabled={!canEditDraft || pending} onChange={event => updateDraft({ text: event.target.value })}
                placeholder={promptPlaceholder} aria-describedby={promptDescription || undefined} onKeyDown={event => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    event.preventDefault(); if (canSend && draft.trim()) void send();
                  }
                }} />
            </div>
            <div className="composer-options">
              <div className="mode-selector" role="group" aria-label="本轮回答模式">
                {(["fast", "think"] as const).map(value => <button key={value} type="button" aria-pressed={mode === value}
                  disabled={!canEditDraft || pending || running}
                  title={value === "fast" ? "结合问题、引用与所选材料直接回答" : thinkSearchHint}
                  onClick={() => updateDraft({ mode: value })}>{value === "fast" ? "Fast" : "Think"}</button>)}
              </div>
              <ReasoningPicker key={sessionId} value={reasoningEffort}
                disabled={view !== "chat" || !canEditDraft || pending || running}
                onChange={value => updateDraft({ reasoningEffort: value })} />
            </div>
            {running ? <button ref={stopButton} className="send-button stop-button" type="button" aria-label="停止生成" title="停止生成 (Esc)" aria-keyshortcuts="Escape" onClick={stopTurn}>
              <svg key="stop" viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2" fill="currentColor" /></svg>
            </button> : <button className="send-button" type="submit" aria-label="发送消息" title="发送消息 (Enter)" aria-busy={preparing} disabled={!canSend || preparing || !draft.trim()}>
              {preparing ? <span className="spinner" aria-hidden="true" /> : <svg key="send" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 15V5m-5 5 5-5 5 5" /></svg>}
            </button>}
          </div>
          <div className="composer-hints">
            <p className={running ? "sr-only" : "composer-hint"} role="status" id="composer-hint">{composerHint}</p>
          </div>
        </form>
      </footer>
    </section>

    {view === "handoff" && <HandoffPanel key={sessionId} sessionId={sessionId} currentPage={currentPage}
      draft={draftState.sessionId === sessionId ? draft : ""} draftMaterials={draftState.sessionId === sessionId ? draftMaterials : []}
      draftAttachments={draftState.sessionId === sessionId ? attachments : EMPTY_ATTACHMENTS} loadAttachmentDataUrl={loadAttachmentDataUrl}
      savedMaterials={historySession === sessionId ? savedMaterials : []} turns={historySession === sessionId ? turns : []}
      agentStates={historySession === sessionId ? agentStates : []} focusTurnId={handoffTurnId} onBack={() => setView("chat")} />}
    <section className="settings-view" data-page={settingsPage} hidden={view !== "settings"} inert={view !== "settings"} aria-label="设置">
      <header className="app-header settings-header">
        <button className="back-button" onClick={() => settingsPage === "home" ? setView("chat") : openSettings()}><Icon name="back" /> {settingsPage === "home" ? "返回对话" : "全部设置"}</button>
        {settingsPage !== "home" && <button className="text-button" onClick={() => setView("chat")}>返回对话</button>}
      </header>
      <div className="settings-scroll" ref={settingsScroll}>
        <div className="settings-content">
          <h1 key={settingsPage} ref={settingsTitle} tabIndex={-1}>{settingsPages[settingsPage].title}</h1>
          <p className="settings-intro">{settingsPages[settingsPage].description}</p>
          {anyRunning && <div className="notice running-notice" role="status"><PageMark busy /><span>{running ? "回答仍在继续，随时可以返回查看。" : "后台仍有对话正在生成回答。"}</span>{running && <button className="text-button" onClick={stopTurn}>停止生成</button>}</div>}
          {notice && <div className="notice" role="status"><span>{notice}</span><button className="text-button" aria-label="关闭操作提示" onClick={() => setNotice("")}>关闭</button></div>}
          {!inExtension && <p className="notice">此页面仅作界面预览，请加载扩展后使用。</p>}
          {inExtension && !active && ready && <div className="notice"><p>后台执行服务暂不可用。</p><button onClick={() => void connectWorker()}>重新检查连接</button></div>}
          <div hidden={settingsPage !== "home"}>
            <div className="settings-overview"><span className="overview-icon"><Icon name="connection" /></span><div><small>新对话默认连接</small><strong>{defaultConnectionName}</strong><span>{defaultConnection?.modelId || "添加或恢复连接"}</span></div><button className="text-button" onClick={() => openConnection(connectionId)}>管理</button></div>
            <nav className="settings-categories" aria-label="设置分类">
              <button className="settings-category" onClick={() => openSettings("connections")}><span className="category-icon"><Icon name="models" /></span><span><strong>连接与模型</strong><small>API Key、服务地址与默认模型</small></span><Icon name="next" /></button>
              <button className="settings-category" onClick={() => openSettings("permissions")}><span className="category-icon"><Icon name="shield" /></span><span><strong>网页权限</strong><small>{autoReadOnOpen ? "打开插件时允许读取当前页" : "按需授权，管理已记住的站点"}</small></span><Icon name="next" /></button>
              <button className="settings-category" onClick={() => openSettings("help")}><span className="category-icon"><Icon name="help" /></span><span><strong>帮助与高级</strong><small>使用说明、快捷键与故障排查</small></span><Icon name="next" /></button>
            </nav>
            <p className="settings-footnote">对话与草稿保存在本机。连接变更用于新对话。</p>
            {buildVersion && <p className="build-version">Page2Models v{buildVersion}</p>}
          </div>
          <div hidden={settingsPage !== "connections"}>
            <ConnectionsSettings connections={connections} selected={connectionId} currentConnectionId={session ? selectedConnectionId : undefined} focusConnection={focusConnection}
              busy={view !== "settings" || settingsPage !== "connections" || pending || running || !active || !ready} onSelect={selectDefaultConnection} onNotice={setNotice}
              onSaved={async () => { setConnections(await connectionStore.list()); notify(); }} />
            <CredentialSettings rememberDevice={rememberDevice} busy={pending || running || !active || !ready}
              onChange={value => action("storage", async () => {
                await credentialVault.setRememberDevice(value); setRememberDevice(value);
                if (!value) setNotice("已移除本机保存的凭据，本次浏览器会话仍可继续使用。");
              })} />
          </div>
          <div hidden={settingsPage !== "permissions"}>
          {hasPageBridge && <section className="settings-card" aria-labelledby="page-permissions-title">
            <h2 id="page-permissions-title">网页读取与授权</h2>
            <label className="check-label settings-switch"><input type="checkbox" checked={autoReadOnOpen} disabled={pending || running || pageBusy || !active}
              aria-describedby="auto-read-hint" onChange={event => {
                setPageBusy(true);
                void setAutoReadOnOpen(event.target.checked).then(refreshPage).catch(error => reportError(safeError(error))).finally(() => setPageBusy(false));
              }} />打开插件时允许读取当前页</label>
            <p className="hint" id="auto-read-hint">点击插件图标、使用快捷键或右键引用即可授权。打开侧栏不会发送正文。首次确认后，本次浏览器会话内换网站也能直接向同一服务提问，限主动打开插件的当前页。关闭后恢复逐页确认。</p>
            <p className="hint">临时授权在刷新、关闭或离开页面后失效。选择「记住此站点」后，在同源页面上无需再次点击插件图标。</p>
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
            <section className="settings-card help-card">
              <h2>围绕网页提问</h2><p>发送问题时自动结合当前网页。选中文字或代码，可以把它作为提问重点。</p>
              <div className="shortcut-row"><span>打开侧栏并聚焦输入框</span><kbd>Alt / ⌥ + Shift + E</kbd></div>
              <div className="shortcut-row"><span>引用选中内容</span><kbd>Alt / ⌥ + Shift + Q</kbd></div>
              <p className="hint">也可以使用右键“引用到 Page2Models”。添加引用后，补充问题并手动发送。快捷键可在浏览器扩展快捷键设置中调整。</p>
              <div className="shortcut-row"><span>发送问题</span><kbd>Enter</kbd></div>
              <div className="shortcut-row"><span>输入换行</span><kbd>Shift + Enter</kbd></div>
              <div className="shortcut-row"><span>返回上一级或停止回答</span><kbd>Esc</kbd></div>
            </section>
            <section className="settings-card help-card"><h2>Fast 与 Think</h2><p>Fast 使用网页与会话材料回答。Think 还允许模型服务在其服务器上搜索网页，服务需支持 Responses 网页搜索。</p></section>
            <section className="settings-card">
              <a href={privacyPolicyUrl} target="_blank" rel="noopener noreferrer">隐私政策</a>
              {" · "}<a href={feedbackUrl} target="_blank" rel="noopener noreferrer">问题反馈</a>
              {" · "}<a href="./privacy.html" target="_blank" rel="noopener noreferrer">离线隐私说明</a>
            </section>
            <section className="settings-card sidebar-mode-card" aria-labelledby="sidebar-mode-title">
              <h2 id="sidebar-mode-title">侧栏切页行为</h2>
              {([
                ["per-page", "按页面独立（默认）", "未打开过侧栏的标签页默认收起；唤出后自动恢复该页绑定的对话或新建空白对话，并提供续接提示。"],
                ["global", "全局常驻（切页保持当前对话）", "侧栏跨标签页保持展开，切换标签页时不自动切换当前对话。"],
              ] as const).map(([value, title, hint]) => <label key={value}>
                <input type="radio" name="sidebarMode" value={value} checked={sidebarMode === value}
                  disabled={!hasPageBridge || !active || !ready || pending} onChange={() => void action("settings", async () => {
                    const result = await setSidebarMode(value, currentPage?.identity.tabId, panelWindowId.current, sessionId);
                    showSidebarMode(result.sidebarMode);
                    if (value === "global") setShowContinuationBar(false);
                  })} />
                <span><strong>{title}</strong><small>{hint}</small></span>
              </label>)}
            </section>
          <details className="settings-card advanced-settings">
            <summary>高级诊断</summary>
            <div className="advanced-content">
              <h2 className="diagnostics-title">阶段日志</h2>
              <pre className="log" tabIndex={0}>{records.map(record => `${record.at} ${record.stage} ${record.result} ${record.code ?? ""}`).join("\n") || "尚无记录"}</pre>
              <button onClick={exportDiagnostics}>导出脱敏阶段记录</button>
              <p className="hint">日志仅记录阶段、时间和错误分类。关闭侧栏后仍可在后台回答。后台执行中断后会保留已保存的内容。</p>
              {buildVersion && <p className="build-info">Page2Models v{buildVersion}</p>}
            </div>
          </details>
          </div>
        </div>
      </div>
    </section>
    <section className="library-view" hidden={view !== "history" && view !== "materials"} inert={view !== "history" && view !== "materials"}
      aria-label={view === "materials" ? "本会话材料" : "历史对话"}>
      <header className="app-header settings-header">
        <button className="back-button" onClick={() => setView("chat")}><Icon name="back" />返回对话</button>
        {view === "history" && <button className="compact-button new-chat" disabled={!canOpenConversation} onClick={() => openSession()}><Icon name="compose" />新建对话</button>}
      </header>
      <div className="settings-scroll" ref={libraryScroll}><div className="settings-content">
        <h1 ref={auxiliaryTitle} tabIndex={-1}>{view === "materials" ? "本会话材料" : "历史对话"}</h1>
        {view === "history" && <History items={conversations} selected={sessionId} running={runningSessions}
          disabled={!ready || pending || pageBusy} onOpen={openSession} />}
        <div hidden={view !== "materials"}>
          <p className="settings-intro">查看本次对话使用的页面、选区和附件。</p>
          {view === "materials" && turns.some(turn => turn.attachments?.length) && <ContextTray items={[...new Map(turns.flatMap(turn => turn.attachments ?? []).map(ref => [ref.id, ref])).values()].map(ref => attachmentItem(ref))} />}
          {savedMaterials.length ? <div className="materials-library">{savedMaterials.map(material => <MaterialCard key={material.id} material={material} />)}</div> : !turns.some(turn => turn.attachments?.length) && <div className="library-empty"><Icon name="pages" /><h2>还没有保存的材料</h2><p>发送问题后，本次使用的网页与引用会出现在这里。</p></div>}
        </div>
      </div></div>
    </section>
  </main>;
}

// Teardown drops page copies only. The vault retains API keys according to the selected retention policy.
window.addEventListener("pagehide", () => {
  closing = true; root.unmount(); credentials.clear();
  void Promise.allSettled([credentialVault.flush(), draftWrites.current]).finally(() => {
    credentialVault.dispose(); repository?.close();
  });
});
// The static extension document supplies one React mount point.
const root = createRoot(document.getElementById("root")!);
root.render(<App />);
