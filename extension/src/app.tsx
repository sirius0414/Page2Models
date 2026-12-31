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
  queued: "Saved and queued", running: "Answering", completed: "Complete", cancelled: "Stopped", failed: "Request failed", interrupted: "Interrupted. No automatic retry.",
};
/** Expose codes from typed application errors while redacting untyped exceptions. */
function safeError(error: unknown): string {
  if (error instanceof DOMException && error.name === "QuotaExceededError") return "storage_quota_exceeded";
  return error instanceof ProtocolError || error instanceof ExecutionError || error instanceof MaterialError || error instanceof ToolError ? error.code : "unexpected_error_redacted";
}
/** Map recoverable failures to guidance while keeping diagnostic codes available for unknown cases. */
function message(code: string): string {
  const messages: Record<string, string> = {
    attachment_type_unsupported: "Choose an image, UTF-8 text, code, CSV or PDF. The file contents must match its format.",
    attachment_size_invalid: "Choose a nonempty file up to 8 MiB.",
    attachment_text_encoding: "Text files must use UTF-8.",
    invalid_attachment: "Check your attachments and select up to 100 valid files.",
    storage_quota_exceeded: "Changes could not be saved. Free up space in extension storage and try again.",
    attachment_budget_exceeded: "Attachments in this request and its history exceed 16 MiB. Remove some files or start a new chat.",
    attachment_not_found: "This saved attachment is missing. Add it again.",
    attachment_input_unsupported: "The provider rejected an image or file. Restore the question to your draft and edit the attachments.",
    invalid_shared_pages: "Some pages are unavailable or too many are selected. Check the tab list.",
    invalid_draft: "The draft is invalid or would exceed 100,000 characters after merging. Shorten it and try again.",
    credential_storage_failed: "Could not save or restore credentials. Check browser storage and try again.",
    think_tools_unavailable: "This connection has tools disabled. Choose Fast or configure a connection with tools. Your draft is safe.",
    hosted_web_search_unavailable: "The model or workspace does not support hosted web search. Switch to Fast or start a new chat with a compatible model.",
    reasoning_effort_unsupported: "The provider does not support this reasoning effort. Restore your question, choose Default or another level and send again.",
    api_key_required: "Restore the original API key in Settings. Your history and model are unchanged.",
    legacy_connection_read_only: "This older connection is read-only. Add an API connection and start a new chat.",
    connection_unavailable: "Restore this chat’s original connection. Page2Models will not switch providers automatically.",
    api_permission_required: "Restore access to the original API endpoint in your browser’s extension settings.",
    fast_tool_call_received: "Fast stopped before running an unexpected tool call. Check the provider protocol or choose Think for the next message.",
    tool_protocol_error: "The tool call did not match the selected protocol. The request stopped without switching to Fast.",
    tool_round_budget_exceeded: "Think reached the tool round limit. The partial answer and sources are still available.",
    tool_call_budget_exceeded: "Think reached the tool call limit. The partial answer and sources are still available.",
    agent_round_budget_exceeded: "Think reached its limit of 6 tool rounds. The partial answer and sources are still available.",
    agent_tool_budget_exceeded: "Think reached its limit of 12 tool calls. The partial answer and sources are still available.",
    agent_input_budget_exceeded: "The request stopped because the materials and tool history exceeded the input limit.",
    tool_output_budget_exceeded: "Tool results exceeded the text limit for this turn. You can still view the saved excerpts.",
    api_key_missing: "Restore this connection’s API key in Settings.",
    response_empty_output: "The provider finished without an answer or tool call. This turn is incomplete.",
    invalid_tool_call: "The provider returned an incomplete or inconsistent tool call. This turn stopped.",
    invalid_tool_arguments: "The tool arguments were invalid. The tool did not run.",
    unsupported_tool_call: "The model requested a tool that is disabled. Page2Models blocked the call.",
    unpaired_tool_calls: "Some tool calls could not be matched to their results. This turn stopped.",
    invalid_provider_transcript: "The provider’s tool history is incompatible. This turn stopped.",
    unsupported_provider_output: "The provider returned an unsupported response type. This turn stopped.",
    page_permission_required: "Allow access to the current page, then send again. Your draft is safe.",
    page_permission_denied: "The browser denied page access. Your draft is safe. You can try again.",
    page_permission_revoked: "Page access was revoked. Your draft is safe. You can try again.",
    page_document_changed: "The page changed or reloaded. Check it and send again. Your draft is safe.",
    page_capture_gesture_required: "Click the Page2Models toolbar icon on the page, then choose Capture area from the + menu.",
    page_capture_view_changed: "The page scrolled, zoomed or resized. Select the area again.",
    page_capture_too_large: "The screenshot is too large. Select a smaller area.",
    page_loading: "Wait for the page to finish loading and try again. Your draft is safe.",
    page_unavailable: "The source tab is closed or inaccessible. Your draft and saved excerpts are still available.",
    selection_lost: "The selection is gone. Select the text again on the original page. Your draft is unchanged.",
    selection_changed: "The selection changed. Select the text again to add an accurate quote.",
    selection_unsupported: "Could not capture this selection reliably. Select text in the body or a code block.",
    page_selection_changed: "The original selection changed. Select the text again on the page.",
    page_selection_queue_full: "Too many quotes are waiting. Finish your current draft before adding more.",
    page_budget_exceeded: "The content exceeds the reading limit. Nothing was sent. Try a shorter document.",
    page_node_budget_exceeded: "The page is too complex to read safely. Nothing was sent. Try a simpler document.",
    material_scope_incomplete: "Part of the selected material is missing. Nothing was sent. Select a smaller section and try again.",
    material_document_mismatch: "The material belongs to a different document. Sending was blocked. Your draft is safe.",
    material_not_found: "This turn needs materials that are missing from history. The request stopped.",
    page_changed: "The page changed. Check the current document and try again. Your draft is safe.",
    document_changed: "The document changed. Confirm it again before sending. Your draft is safe.",
    page_unsupported: "Open a standard HTML document to share its text. Your draft is safe.",
    page_incomplete: "Some sections are unavailable. Expand them or wait for them to load, then try again.",
    page_too_large: "The page exceeds the reading limit for this turn. Nothing was sent. Try a shorter document.",
    page_empty: "No readable text was found. Nothing was sent. Your draft is safe.",
    page_read_failed: "Could not read the page. Check the page and browser permissions. Your draft is safe.",
    page_bridge_unavailable: "The page reader is unavailable. Reopen the extension. Your draft is safe.",
    material_incomplete: "Part of the selected material is missing. Nothing was sent. Select a smaller section and try again.",
    material_storage_budget_exceeded: "These quotes exceed the local storage limit for one update. Remove some quotes. Your question is safe.",
    session_binding_mismatch: "This chat uses a different connection or model. Check the original connection or start a new chat.",
    execution_owner_lost: "The background service is unavailable. Check the connection in Settings.",
    stream_ended_without_response_completed: "The stream ended before the provider confirmed completion. This turn is incomplete.",
    auth_required: "The provider rejected this connection’s credentials.",
    usage_limited: "You reached a usage or rate limit. Check your usage with the provider and try again.",
    provider_unavailable: "The provider or network is unavailable. Try again later.",
    provider_rejected: "The provider rejected the request. Check API key permissions and model capabilities.",
    stream_incomplete: "This reply is incomplete. Older records do not include the cause.",
    responses_unexpected_content_type: "The provider returned an unexpected stream format. Check API compatibility.",
    invalid_sse_json: "The response stream contained invalid JSON. This turn is incomplete.",
    invalid_sse_encoding: "The response stream contained invalid UTF-8. This turn is incomplete.",
    missing_response_stream: "The provider returned no readable response body. This turn is incomplete.",
    response_failed: "The provider reported that generation failed.",
    response_error: "The provider returned an error. This turn is incomplete.",
    response_incomplete: "The provider marked this response as incomplete.",
    responses_stream_interrupted: "The connection broke while receiving the answer. This turn is incomplete.",
    response_event_budget_exceeded: "A response event exceeded the local processing limit. Reading stopped.",
    response_output_budget_exceeded: "The answer reached the local text limit. Streaming stopped.",
    output_budget_exceeded: "The answer reached the local history limit. Streaming stopped.",
    input_budget_exceeded: "Your question, materials and history exceed 100,000 characters. Nothing was sent. Shorten the question, remove quotes, choose a shorter document or start a new chat. Your history is safe.",
    model_unavailable: "This chat’s model is unavailable. Check the original connection or start a new chat.",
    request_timeout: "The request timed out. The partial answer was saved. Restore your question to send it again.",
    execution_context_lost: "The background service stopped. The partial answer was saved.",
    turn_not_retryable: "This turn changed. Check your chat history.",
    draft_in_use: "Finish or clear your current draft first.",
    history_unavailable: "Could not open local history. Check your browser’s storage permissions.",
    history_write_failed: "Could not save your history. This turn stopped. Check extension storage.",
  };
  return messages[code] ?? `Could not complete the action (${code}).`;
}
function liveSelectionHint(code: string): string {
  const hints: Record<string, string> = {
    selection_unsupported: "This selection may cross a restricted area. Select the text again or paste it into your message.",
    selection_changed: "The selection is still changing. Select the text again to quote it.",
    page_budget_exceeded: "The selection is too long to attach. Select a shorter passage.",
    page_node_budget_exceeded: "The page is too complex to read the selection safely.",
  };
  return hints[code] ?? "Could not read the selection. Select the text again or paste it into your message.";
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
  const [focusConnection, setFocusConnection] = useState<{ id: string; request: number; create?: boolean }>();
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
  const { text: draft, materials: draftMaterials, mode: draftMode = "fast", reasoningEffort } = draftState;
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
  const fastOnly = !!apiConnection && apiConnection.protocol !== "responses";
  const mode = fastOnly ? "fast" : draftMode;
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
  const connectionHint = !inExtension ? "Preview only. Open the extension to start a chat."
    : !ready ? (notice ? "Could not start. Check Settings." : "Restoring chat…")
    : readOnlyConnection ? message("legacy_connection_read_only")
    : !active ? "The background service is unavailable. Check the connection in Settings."
    : !apiConnection ? (session ? message("connection_unavailable") : "Connect your model with an API key.")
    : !connectionReady ? "Restore the original API key in Settings."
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
    }).catch(() => setNotice("Could not load history. Check extension storage."));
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
    }).catch(() => setNotice("Could not restore your draft. Check extension storage."));
    return () => { cancelled = true; };
  }, [ready, sessionId, panelVisible]);

  function rememberOpenSession(id: string) {
    if (inExtension) return chrome.storage.local.set({ activeSessionId: id })
      .catch(() => setNotice("Could not save your recent chat. Check extension storage."));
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
    void persistDraft(updated).catch(() => setNotice("Could not save your draft. Check extension storage."));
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
      setNotice("Selection added to your draft. Nothing sent.");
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
      setNotice("Page access granted. Your question stays in your draft until you send it.");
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
    if (selectedPages.length >= 100) { setNotice("Select up to 100 tabs at a time."); return; }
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
    if (pages.length >= 100) { setNotice("Select up to 100 tabs at a time."); return; }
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
      detail: live ? hasSendConsent(live.sendConsents ?? [], live, recipient, mode, resolved.length === 1) ? "Allowed · Read on send" :
        live.autoRead ? "Ready · Confirm before sending" : "Confirm on send" :
        snapshot ? "Snapshot · " + new Date(snapshot.capturedAt).toLocaleString("en-US") : "No snapshot",
      onRemove: editing ? () => removeSharedPage(page) : undefined,
      refreshLabel: live ? "Allow page access" : undefined,
      onRefresh: !editing ? undefined : !live ? () => void refreshSource(page) :
        !live.browserPermission || live.permission === "required" ? () => void authorizePage(live) : undefined,
    })),
    ...draftMaterials.map((material): ComposerItem => ({
      id: material.id, kind: material.kind, title: material.source.title || material.source.url, url: material.source.url, text: material.text,
      identity: material.source, iconUrl: tabs.find(tab => sameDocument(tab.identity, material.source))?.cachedIconUrl,
      detail: material.kind === "page" ? "Local page snapshot" : "Pinned",
      onRemove: editing ? () => {
        dismissedSelection.current = material.id;
        if (selection?.id === material.id) setSelection(null);
        updateDraft({ materials: draftValue.current.materials.filter(item => item.id !== material.id) });
      } : undefined,
    })),
    ...(liveSelection ? [{ id: liveSelection.id, kind: "selection" as const, title: liveSelection.source.title || liveSelection.source.url,
      identity: liveSelection.source, iconUrl: tabs.find(tab => sameDocument(tab.identity, liveSelection.source))?.cachedIconUrl,
      url: liveSelection.source.url, text: liveSelection.text, detail: "Current selection",
      onPin: editing ? () => { updateDraft({ materials: [...draftValue.current.materials, liveSelection] }); setSelection(null); } : undefined,
      onRemove: editing ? () => { dismissedSelection.current = liveSelection.id; setSelection(null); } : undefined }] : []),
    ...attachments.map(ref => ({ ...attachmentItem(ref), onRemove: editing ? () => void removeAttachment(ref.id) : undefined })),
    ...(screenPreview ? [{ id: "screen-preview", kind: "image" as const, title: "Screenshot preview", detail: "Adjust the area or click the message box to finish",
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
    const frozenMode = mode;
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
    if (missing) { setNotice(`No snapshot for “${missing.page.title}”. Reopen and refresh the page or remove it from this message.`); return; }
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
        setNotice("The selection changed. Check it and send again.");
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
                detail: "Local page snapshot · " + new Date(snapshot!.capturedAt).toLocaleString("en-US") };
              if (openedPage && needsConsent(live)) return { name: live.title, url: live.identity.url, detail: "Visible text on the current page" };
              const scope = live.permission === "site" ? "this site" : "this document";
              return { name: live.title, url: live.identity.url,
                detail: needsConsent(live) ? `Visible text · Allow ${scope} for this browser session` : "Visible text · Already approved" };
            }),
            ...draftSources.map(item => ({ name: item.source.title, url: item.source.url,
              detail: item.kind === "page" ? "Local page snapshot" : "Quote · " + item.text.slice(0, 120) })),
            ...files.map(item => ({ name: item.name, url: item.source?.url, detail: "Attachment · " + item.mimeType })),
          ],
          confirm() {
            setSendRequest(undefined);
            if (!intentIsCurrent(target)) { setNotice("The chat or draft changed. Review it and send again."); return; }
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
        if (skipped.length) setNotice(`Skipped page text over the limit (${skipped.join(", ")}). Sent only the quotes, other selected materials and relevant history.`);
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
  const thinkSearchHint = fastOnly ? "Think requires a Responses connection." : "Web search runs on your provider’s servers";
  const preparing = !running && (checkingSession === sessionId || pendingStage === "inference");
  const restoring = !notice && (!ready || historySession !== sessionId || draftSession !== sessionId);
  const composerHint = running ? "Answering. Press Esc to stop." : preparing ? "Preparing to send…" :
    pendingStage === "draft" ? "Adding attachments…" : pageBusy ? "Updating pages…" : mode === "think" ? thinkSearchHint : "";
  const pageHint = pageError;
  const promptDescription = [pageHint && "composer-page", composerHint && "composer-hint"].filter(Boolean).join(" ");
  const hasQuote = draftItems.some(item => item.kind === "selection");
  const hasPage = draftItems.some(item => item.kind === "page");
  const promptPlaceholder = hasQuote ? "Ask about the selection…" : turns.length ? "Ask a follow-up…" :
    attachments.length ? "Ask about the attachments…" : hasPage ? "Ask about this page…" : "What would you like to ask?";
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
  function openConnection() {
    setFocusConnection(current => ({ id: selectedConnectionId, request: (current?.request ?? 0) + 1,
      create: !session && !connections.some(item => !item.deleted) }));
    openSettings("connections", false);
  }
  /** Route recovery to the relevant settings page and the original session-bound connection. */
  function openRecovery(page: Exclude<SettingsPage, "home">) {
    if (page === "connections") openConnection(); else openSettings(page);
  }
  /** Persist a connection choice for future sessions without changing existing bindings. */
  function selectDefaultConnection(id: string) {
    setConnectionId(id);
    if (inExtension) void chrome.storage.local.set({ defaultConnectionId: id }).catch(() => setNotice("Default connection updated for now. The browser could not save it."));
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
    <section className="chat-view" hidden={view !== "chat"} inert={view !== "chat"} aria-label="Chat">
      <header className="app-header">
        <div className="wordmark" title={[chatTitle, buildVersion && `v${buildVersion}`].filter(Boolean).join(" · ")}>
          <img className="sidebar-brand-icon" src="icons/page-48.png" alt="" />
          <h1 key={chatTitle}>{chatTitle}</h1>
        </div>
        <div className="chat-header-actions">
          <button className="icon-button" aria-label="Chat history" title="Chat history" onClick={() => setView("history")}><Icon name="history" /></button>
          <button className="icon-button" aria-label="New chat" title="New chat" disabled={!canOpenConversation} onClick={() => openSession()}><Icon name="compose" /></button>
          <ChatMenu sessions={conversations} runningSessions={runningSessions} currentId={sessionId} canSwitch={ready && !pending && !pageBusy}
            triggerRef={settingsButton} onSession={openSession} onHistory={() => setView("history")} onMaterials={() => setView("materials")}
            onSettings={() => openSettings()} onHandoff={ready ? () => openHandoff() : undefined} onNewChat={canOpenConversation ? () => openSession() : undefined} />
        </div>
      </header>
      {!setup && !restoring && (connectionHint || banner) && <div className="connection-notice" role="status">
        <span className="status-dot" aria-hidden="true" /><span>{banner || connectionHint}</span>
        {banner && noticeTarget ? <button className="text-button" onClick={() => openRecovery(noticeTarget)}>Open settings</button> : banner ? <button className="text-button" onClick={() => setNotice("")}>Close</button> : ready && active && !connectionReady && <button className="text-button" onClick={() => openConnection()}>Set up connection</button>}
      </div>}
      <div className="message-stage">
        <div className="messages-scroll" ref={scroll.viewport} tabIndex={0} aria-label="Messages">
          <div className="messages-content" key={sessionId}>
            {!turns.length && <Welcome loading={restoring ? (session ? "Restoring chat…" : "Starting chat…") : undefined}>
              {setup && <div className="connection-notice setup-notice" role="status">
                <span>{connectionHint}</span>
                <button onClick={() => openConnection()}><Icon name="models" />Set up connection<Icon name="next" /></button>
              </div>}
            </Welcome>}
            {turns.map(turn => {
              const streaming = turn.status === "running" || turn.status === "queued";
              return <article className="turn" key={turn.id} aria-label="Question and answer" data-streaming={streaming}>
              <Question text={turn.prompt} editing={editing} hasDraft={!!draft.trim()} onReuse={fillPrompt} />
              <div className="assistant-message" data-status={turn.status}>
                <div className="assistant-label">
                  <PageMark busy={streaming} />
                  <span className="assistant-name">{streaming && !turn.output ?
                    turn.status === "queued" ? "Queued" : turn.mode === "think" ? "Thinking" : "Waiting for reply" : "Page2Models"}</span>
                  <span className="mode-badge">{turn.mode === "think" ? "Think" : "Fast"}{turn.reasoningEffort && ` · Reasoning effort ${effortLabels[turn.reasoningEffort]}`}</span>
                </div>
                <AnswerBody turn={turn} states={agentStates} materials={savedMaterials} describe={attachmentItem} />
                <div className="answer-actions">
                  <span className={`turn-status ${turn.status}${streaming && !turn.output ? " sr-only" : ""}`} role="status">{streaming && <i aria-hidden="true" />}{turnText[turn.status]}</span>
                  {!!turn.output && <CopyButton text={turn.output} label="Copy answer" />}
                  {turn.status === "completed" && <button className="handoff-button" onClick={() => openHandoff(turn.id)}><Icon name="handoff" />Hand off to agent</button>}
                </div>
                {turn.errorCode && <p className="turn-error" role="status">{message(turn.errorCode)} {!readOnlyConnection && settingsForError(turn.errorCode) && <button className="text-button" onClick={() => openRecovery(settingsForError(turn.errorCode!)!)}>Open settings</button>}</p>}
                {["failed", "interrupted", "cancelled"].includes(turn.status) && <button className="text-button restore-prompt"
                  disabled={!editing || hasDraft}
                  title={draft.trim() ? "Finish or clear your current draft first." : "Restore this question to your draft to edit or send again"}
                  onClick={() => void restorePrompt(turn)}>Restore question</button>}
              </div>
            </article>;
            })}
          </div>
        </div>
        {scroll.showLatest && <button className="jump-latest" onClick={scroll.jump} aria-label="Jump to latest" title="Jump to latest"><Icon name="down" /></button>}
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
            <span>Allow access to {pendingSelection.title || pendingSelection.origin} to quote this selection.</span>
            <div className="row"><button type="button" className="text-button" disabled={pageBusy || pending || running || !active} onClick={() => authorizePage(pendingSelection)}>Allow and add quote</button>
              <button type="button" className="text-button" disabled={pageBusy} onClick={() => void discardPendingSelection().then(() => setPendingSelection(null)).catch(error => reportError(safeError(error)))}>Deny</button></div>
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
              <label className="sr-only" htmlFor="prompt">Message</label>
              <textarea ref={promptInput} id="prompt" rows={1} value={draft} maxLength={50_000} onFocus={() => sidebar.current?.finishScreenshot()}
                disabled={!canEditDraft || pending} onChange={event => updateDraft({ text: event.target.value })}
                placeholder={promptPlaceholder} aria-describedby={promptDescription || undefined} onKeyDown={event => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    event.preventDefault(); if (canSend && draft.trim()) void send();
                  }
                }} />
            </div>
            <div className="composer-options">
              <div className="mode-selector" role="group" aria-label="Answer mode">
                {(["fast", "think"] as const).map(value => <button key={value} type="button" aria-pressed={mode === value}
                  disabled={!canEditDraft || pending || running || (fastOnly && value === "think")}
                  title={value === "fast" ? "Answer directly using your question, quotes and selected materials" : thinkSearchHint}
                  onClick={() => updateDraft({ mode: value })}>{value === "fast" ? "Fast" : "Think"}</button>)}
              </div>
              <ReasoningPicker key={sessionId} value={reasoningEffort}
                disabled={view !== "chat" || !canEditDraft || pending || running}
                onChange={value => updateDraft({ reasoningEffort: value })} />
            </div>
            {running ? <button ref={stopButton} className="send-button stop-button" type="button" aria-label="Stop generating" title="Stop generating (Esc)" aria-keyshortcuts="Escape" onClick={stopTurn}>
              <svg key="stop" viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2" fill="currentColor" /></svg>
            </button> : <button className="send-button" type="submit" aria-label="Send message" title="Send message (Enter)" aria-busy={preparing} disabled={!canSend || preparing || !draft.trim()}>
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
    <section className="settings-view" data-page={settingsPage} hidden={view !== "settings"} inert={view !== "settings"} aria-label="Settings">
      <header className="app-header settings-header">
        <button className="back-button" onClick={() => settingsPage === "home" ? setView("chat") : openSettings()}><Icon name="back" /> {settingsPage === "home" ? "Back to chat" : "All settings"}</button>
        {settingsPage !== "home" && <button className="text-button" onClick={() => setView("chat")}>Back to chat</button>}
      </header>
      <div className="settings-scroll" ref={settingsScroll}>
        <div className="settings-content">
          <h1 key={settingsPage} ref={settingsTitle} tabIndex={-1}>{settingsPages[settingsPage].title}</h1>
          <p className="settings-intro">{settingsPages[settingsPage].description}</p>
          {anyRunning && <div className="notice running-notice" role="status"><PageMark busy /><span>{running ? "Your answer is still in progress. Return to chat to view it." : "Another chat is still generating an answer."}</span>{running && <button className="text-button" onClick={stopTurn}>Stop generating</button>}</div>}
          {notice && <div className="notice" role="status"><span>{notice}</span><button className="text-button" aria-label="Dismiss notification" onClick={() => setNotice("")}>Close</button></div>}
          {!inExtension && <p className="notice">Preview only. Load the extension to use Page2Models.</p>}
          {inExtension && !active && ready && <div className="notice"><p>The background service is unavailable.</p><button onClick={() => void connectWorker()}>Check connection</button></div>}
          <div hidden={settingsPage !== "home"}>
            <nav className="settings-categories" aria-label="Settings categories">
              <button className="settings-category" onClick={() => openSettings("connections")}><span className="category-icon"><Icon name="models" /></span><span><strong>Connections and models</strong><small>API keys, endpoints and default model</small></span><Icon name="next" /></button>
              <button className="settings-category" onClick={() => openSettings("permissions")}><span className="category-icon"><Icon name="shield" /></span><span><strong>Page access</strong><small>{autoReadOnOpen ? "Read the current page when I open the extension" : "Grant access and manage saved sites"}</small></span><Icon name="next" /></button>
              <button className="settings-category" onClick={() => openSettings("help")}><span className="category-icon"><Icon name="help" /></span><span><strong>Help and advanced</strong><small>Tips, shortcuts and troubleshooting</small></span><Icon name="next" /></button>
            </nav>
            <p className="settings-footnote">Chats and drafts stay on this device. Connection changes apply to new chats.</p>
            {buildVersion && <p className="build-version">Page2Models v{buildVersion}</p>}
          </div>
          <div hidden={settingsPage !== "connections"}>
            <ConnectionsSettings connections={connections} selected={connectionId} currentConnectionId={session ? selectedConnectionId : undefined} focusConnection={focusConnection}
              busy={view !== "settings" || settingsPage !== "connections" || pending || running || !active || !ready} onSelect={selectDefaultConnection} onNotice={setNotice}
              onSaved={async () => { setConnections(await connectionStore.list()); notify(); }} />
            <CredentialSettings rememberDevice={rememberDevice} busy={pending || running || !active || !ready}
              onChange={value => action("storage", async () => {
                await credentialVault.setRememberDevice(value); setRememberDevice(value);
                if (!value) setNotice("Saved credentials removed from this device. You can still use them for this browser session.");
              })} />
          </div>
          <div hidden={settingsPage !== "permissions"}>
          {hasPageBridge && <section className="settings-card" aria-labelledby="page-permissions-title">
            <h2 id="page-permissions-title">Page reading permissions</h2>
            <label className="check-label settings-switch"><input type="checkbox" checked={autoReadOnOpen} disabled={pending || running || pageBusy || !active}
              aria-describedby="auto-read-hint" onChange={event => {
                setPageBusy(true);
                void setAutoReadOnOpen(event.target.checked).then(refreshPage).catch(error => reportError(safeError(error))).finally(() => setPageBusy(false));
              }} />Read the current page when I open the extension</label>
            <p className="hint" id="auto-read-hint">Use the toolbar icon, a shortcut or the context menu to grant access. Opening the sidebar sends nothing. After you confirm once, you can share just the current page with the same provider on other sites where you open the extension during this browser session. Turn this off to confirm each page.</p>
            <p className="hint">Temporary access ends when you reload, close or leave the page. Choose “Remember this site” to allow pages on the same origin without clicking the icon again.</p>
            {currentPage && <div className="site-permission">
              <p>{currentPage.title || currentPage.origin}<br /><small>{currentPage.origin}</small></p>
              <div className="row">
                {(currentPage.permission === "required" || !currentPage.browserPermission) && <button className="primary" disabled={pending || running || pageBusy || !active} onClick={() => authorizePage(currentPage)}>Allow this document</button>}
                <button disabled={pending || running || pageBusy || !active} onClick={() => authorizePage(currentPage, true)}>Remember this site</button>
                {currentPage.permission === "document" && <button disabled={pending || running || pageBusy || !active} onClick={() => void revokeDocument(currentPage.identity).then(refreshPage).catch(error => reportError(safeError(error)))}>Revoke document access</button>}</div>
            </div>}
            <h2 className="permissions-list-title">Remembered sites</h2>
            {!sites.length && <p className="hint">No sites saved yet.</p>}
            {sites.length > 0 && <ul className="site-list">{sites.map(origin => <li key={origin}><span>{origin}</span><button className="text-button" disabled={pageBusy || !active} onClick={() => {
              setPageBusy(true); void revokeSite(origin).then(async () => { setSites(await listSites()); await refreshPage(); }).catch(error => reportError(safeError(error))).finally(() => setPageBusy(false));
            }}>Revoke</button></li>)}</ul>}
            <p className="hint">Access applies only to the listed origins until revoked. Page2Models does not read pages in the background. Revoking access keeps saved excerpts.</p>
          </section>}

            {!hasPageBridge && <p className="hint">Open the extension to manage page access.</p>}
          </div>
          <div hidden={settingsPage !== "help"}>
            <section className="settings-card help-card">
              <h2>Ask about a page</h2><p>The current page gives your question context. Select text or code to focus on a passage.</p>
              <div className="shortcut-row"><span>Open sidebar and focus message box</span><kbd>Alt / ⌥ + Shift + E</kbd></div>
              <div className="shortcut-row"><span>Quote selection</span><kbd>Alt / ⌥ + Shift + Q</kbd></div>
              <p className="hint">You can also right-click and choose “Quote in Page2Models”. Add your question, then send it. Change shortcuts in your browser’s extension settings.</p>
              <div className="shortcut-row"><span>Send question</span><kbd>Enter</kbd></div>
              <div className="shortcut-row"><span>New line</span><kbd>Shift + Enter</kbd></div>
              <div className="shortcut-row"><span>Go back or stop generating</span><kbd>Esc</kbd></div>
            </section>
            <section className="settings-card help-card"><h2>Fast and Think</h2><p>Fast answers from your pages and chat materials. Think also lets the provider search the web on its servers. It requires Responses web search support.</p></section>
            <section className="settings-card">
              <a href={privacyPolicyUrl} target="_blank" rel="noopener noreferrer">Privacy policy</a>
              {" · "}<a href={feedbackUrl} target="_blank" rel="noopener noreferrer">Send feedback</a>
              {" · "}<a href="./privacy.html" target="_blank" rel="noopener noreferrer">Offline privacy policy</a>
            </section>
            <section className="settings-card sidebar-mode-card" aria-labelledby="sidebar-mode-title">
              <h2 id="sidebar-mode-title">Switching tabs</h2>
              {([
                ["per-page", "Per page (default)", "The sidebar starts closed on new tabs. Open it to restore the page’s chat or start a new one with the option to continue a recent chat."],
                ["global", "Keep chat across tabs", "Keep the sidebar open and stay in the same chat when switching tabs."],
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
            <summary>Advanced diagnostics</summary>
            <div className="advanced-content">
              <h2 className="diagnostics-title">Activity log</h2>
              <pre className="log" tabIndex={0}>{records.map(record => `${record.at} ${record.stage} ${record.result} ${record.code ?? ""}`).join("\n") || "No entries yet"}</pre>
              <button onClick={exportDiagnostics}>Export redacted log</button>
              <p className="hint">Logs contain only stages, times and error categories. Answers can continue after you close the sidebar. An interruption preserves any content already saved.</p>
              {buildVersion && <p className="build-info">Page2Models v{buildVersion}</p>}
            </div>
          </details>
          </div>
        </div>
      </div>
    </section>
    <section className="library-view" hidden={view !== "history" && view !== "materials"} inert={view !== "history" && view !== "materials"}
      aria-label={view === "materials" ? "Chat materials" : "Chat history"}>
      <header className="app-header settings-header">
        <button className="back-button" onClick={() => setView("chat")}><Icon name="back" />Back to chat</button>
        {view === "history" && <button className="compact-button new-chat" disabled={!canOpenConversation} onClick={() => openSession()}><Icon name="compose" />New chat</button>}
      </header>
      <div className="settings-scroll" ref={libraryScroll}><div className="settings-content">
        <h1 ref={auxiliaryTitle} tabIndex={-1}>{view === "materials" ? "Chat materials" : "Chat history"}</h1>
        {view === "history" && <History items={conversations} selected={sessionId} running={runningSessions}
          disabled={!ready || pending || pageBusy} onOpen={openSession} />}
        <div hidden={view !== "materials"}>
          <p className="settings-intro">Review pages, selections and attachments used in this chat.</p>
          {view === "materials" && turns.some(turn => turn.attachments?.length) && <ContextTray items={[...new Map(turns.flatMap(turn => turn.attachments ?? []).map(ref => [ref.id, ref])).values()].map(ref => attachmentItem(ref))} />}
          {savedMaterials.length ? <div className="materials-library">{savedMaterials.map(material => <MaterialCard key={material.id} material={material} />)}</div> : !turns.some(turn => turn.attachments?.length) && <div className="library-empty"><Icon name="pages" /><h2>No saved materials yet</h2><p>Pages and quotes appear here after you send a question.</p></div>}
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
