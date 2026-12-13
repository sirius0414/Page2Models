/** Typed UI boundary for page metadata, explicit access grants, and captured materials. */
import { ExecutionError } from "../execution/types";
import type { DocumentIdentity, MaterialSnapshot } from "../materials/types";
import type { CaptureDisclosure } from "./send-consent";
import { permissionPattern, type PageInfo } from "./policy";
import type { SidebarMode, TrackedPageRef } from "./page-binding";
export type { PageInfo } from "./policy";
/** Captured deliveries stay queued until the UI has saved them to its draft. */
export interface SelectionInbox {
  items: { deliveryId: string; material: MaterialSnapshot }[];
  pending?: PageInfo;
  error?: string;
}
/** A lookup may open the saved URL without finding a trustworthy highlight target. */
export interface SourceLocationResult { status: "located" | "changed" | "ambiguous" | "not_found" | "unsupported" | "opened" | "permission_required"; message: string }

/** Send a versioned worker request and expose only its stable error category. */
export async function pageRequest<T>(type: string, data: Record<string, unknown> = {}): Promise<T> {
  if (typeof chrome === "undefined" || !chrome.runtime?.id) throw new ExecutionError("page_bridge_unavailable");
  const response = await chrome.runtime.sendMessage({ channel: "page2models.pages", version: 1, type, ...data });
  if (!response || response.ok !== true) throw new ExecutionError(response?.error ?? "page_bridge_unavailable");
  return response.value as T;
}
/** Read metadata for the active browser tab without capturing its contents. */
export function getCurrentPage(): Promise<PageInfo | null> { return pageRequest("current"); }

export interface PanelState {
  sidebarMode: SidebarMode;
  autoReadOnOpen: boolean;
  tabBindings: Record<string, string>;
  lastMeaningfulSessionId?: string;
  previousPage?: TrackedPageRef;
  explicitOpen: boolean;
}
/** Consume the browser gesture for this tab once, even across worker suspension. */
export function getPanelState(tabId?: number, url?: string): Promise<PanelState> {
  return pageRequest("get_panel_state", { tabId, url });
}
export function setAutoReadOnOpen(enabled: boolean): Promise<void> {
  return pageRequest("set_auto_read_on_open", { enabled });
}
export interface PageBindingOptions { meaningful?: boolean; temporary?: boolean }
export function bindPageSession(pages: Pick<TrackedPageRef, "tabId" | "url">[], sessionId: string, options: PageBindingOptions = {}): Promise<void> {
  return pageRequest("bind_page_session", { pages, sessionId, meaningful: options.meaningful, temporary: options.temporary });
}
export function unbindPage(tabId: number, url: string, sharedSessionId?: string): Promise<void> {
  return pageRequest("unbind_page", { tabId, url, sharedSessionId });
}
export function setMeaningfulSession(sessionId: string): Promise<void> {
  return pageRequest("set_meaningful_session", { sessionId });
}
export function recordActivePage(page: TrackedPageRef): Promise<{ previousPage?: TrackedPageRef }> {
  return pageRequest("record_active_page", { ...page });
}
export function setSidebarMode(mode: SidebarMode, activeTabId: number | undefined, windowId: number | undefined, sessionId: string): Promise<{ sidebarMode: SidebarMode }> {
  return pageRequest("set_sidebar_mode", { mode, activeTabId, windowId, sessionId });
}
/** Refresh metadata only if the supplied document identity is still current. */
export function getPage(identity: DocumentIdentity): Promise<PageInfo> { return pageRequest("page", { identity }); }
/** Capture visible page text and its reading scope after the worker verifies its access grant. */
export function capturePage(identity: DocumentIdentity, disclosure?: CaptureDisclosure): Promise<MaterialSnapshot> { return pageRequest("capture", { identity, disclosure }); }

async function requestBrowserPermission(page: PageInfo, apiHostPattern?: string) {
  if (page.browserPermission && !apiHostPattern) return { granted: true, addedBrowserPermission: false };
  const pageAccess = { origins: [permissionPattern(page.origin)] };
  const origins = new Set(page.browserPermission ? [] : pageAccess.origins);
  if (apiHostPattern) origins.add(apiHostPattern);
  // Check for a grant made since metadata refresh, and request access in the same click.
  const [alreadyGranted, granted] = await Promise.all([
    page.browserPermission || chrome.permissions.contains(pageAccess),
    chrome.permissions.request({ origins: [...origins] }).catch(() => false),
  ]);
  // A host also requested for the model connection must survive document cleanup.
  return { granted, addedBrowserPermission: granted && !alreadyGranted && apiHostPattern !== pageAccess.origins[0] };
}
/** A Send gesture consents to the displayed document and leaves selection approvals untouched. */
export async function authorizePageForSend(page: PageInfo, apiHostPattern?: string): Promise<void> {
  if (page.browserPermission && page.permission !== "required" && !apiHostPattern) return;
  const { granted, addedBrowserPermission } = await requestBrowserPermission(page, apiHostPattern);
  if (!granted) throw new ExecutionError(apiHostPattern ? "api_permission_required" : "page_permission_denied");
  if (page.browserPermission && page.permission !== "required") return;
  await pageRequest("grant_for_send", { identity: page.identity, addedBrowserPermission });
}
/** Pair browser permission with a product grant scoped to this exact document. */
export async function grantCurrentDocument(page: PageInfo): Promise<PageInfo> {
  const { granted, addedBrowserPermission } = await requestBrowserPermission(page);
  if (!granted) { await discardPendingSelection(); throw new ExecutionError("page_permission_denied"); }
  return pageRequest("grant", { identity: page.identity, addedBrowserPermission });
}
/** Persist authorization for this origin across document changes and restarts. */
export async function rememberSite(page: PageInfo): Promise<PageInfo> {
  // Always request the durable host permission; activeTab is not a lasting site grant.
  const granted = await chrome.permissions.request({ origins: [permissionPattern(page.origin)] });
  if (!granted) throw new ExecutionError("page_permission_denied");
  return pageRequest("remember", { identity: page.identity });
}
/** List origins explicitly remembered by the product. */
export function listSites(): Promise<string[]> { return pageRequest("sites"); }
/** Revoke an origin grant and release unused browser permission for it. */
export function revokeSite(origin: string): Promise<void> { return pageRequest("revoke", { origin }); }
/** Remove this document grant and any pending selection associated with it. */
export function revokeDocument(identity: DocumentIdentity): Promise<void> { return pageRequest("revoke_document", { identity }); }
/** Read pending deliveries without consuming them. */
export function peekSelections(): Promise<SelectionInbox> { return pageRequest("selections"); }
/** Non-destructive until the UI acknowledges its durable draft write. */
export const drainSelections = peekSelections;
/** Remove only delivery IDs whose corresponding draft writes have completed. */
export function acknowledgeSelections(ids: string[]): Promise<void> { return pageRequest("ack_selections", { ids }); }
/** Forget an unapproved selection while keeping captured deliveries intact. */
export function discardPendingSelection(): Promise<void> { return pageRequest("discard_selection"); }
/** Revisit the source and request an exact, identity-checked highlight. */
export function returnToSource(material: MaterialSnapshot): Promise<SourceLocationResult> { return pageRequest("locate", { material }); }
/** Subscribe to worker notifications; the returned function removes the listener. */
function subscribe(channel: string, callback: () => void): () => void {
  const listener = (message: unknown, sender: chrome.runtime.MessageSender) => {
    if (sender.id === chrome.runtime.id && !sender.tab && message && typeof message === "object" &&
        (message as { channel?: unknown }).channel === channel) callback();
  };
  chrome.runtime.onMessage.addListener(listener);
  return () => chrome.runtime.onMessage.removeListener(listener);
}
export function subscribePageChanges(callback: () => void) { return subscribe("page2models.pages.changed", callback); }
export function subscribeComposerFocus(callback: () => void) { return subscribe("page2models.pages.focus", callback); }
