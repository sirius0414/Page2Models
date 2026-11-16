import { ExecutionError } from "../execution/types";
import type { DocumentIdentity, MaterialSnapshot } from "../materials/types";
import { permissionPattern, type PageInfo } from "./policy";
export type { PageInfo } from "./policy";
export interface SelectionInbox {
  items: { deliveryId: string; material: MaterialSnapshot }[];
  pending?: PageInfo;
  error?: string;
}
export interface SourceLocationResult { status: "located" | "changed" | "ambiguous" | "not_found" | "unsupported" | "opened" | "permission_required"; message: string }

async function request<T>(type: string, data: Record<string, unknown> = {}): Promise<T> {
  if (typeof chrome === "undefined" || !chrome.runtime?.id) throw new ExecutionError("page_bridge_unavailable");
  const response = await chrome.runtime.sendMessage({ channel: "page2models.pages", version: 1, type, ...data });
  if (!response || response.ok !== true) throw new ExecutionError(response?.error ?? "page_bridge_unavailable");
  return response.value as T;
}
export function getCurrentPage(): Promise<PageInfo | null> { return request("current"); }
export function getPage(identity: DocumentIdentity): Promise<PageInfo> { return request("page", { identity }); }
export function capturePage(identity: DocumentIdentity): Promise<MaterialSnapshot> { return request("capture", { identity }); }

function requestBrowserPermission(page: PageInfo): Promise<boolean> {
  // This invocation stays in the original button's user gesture, before any awaits.
  return page.browserPermission ? Promise.resolve(true) : chrome.permissions.request({ origins: [permissionPattern(page.origin)] });
}
export async function grantCurrentDocument(page: PageInfo): Promise<PageInfo> {
  const granted = await requestBrowserPermission(page);
  if (!granted) { await discardPendingSelection(); throw new ExecutionError("page_permission_denied"); }
  return request("grant", { identity: page.identity, addedBrowserPermission: !page.browserPermission });
}
export async function rememberSite(page: PageInfo): Promise<PageInfo> {
  // Always request the durable host permission; activeTab is not a lasting site grant.
  const granted = await chrome.permissions.request({ origins: [permissionPattern(page.origin)] });
  if (!granted) throw new ExecutionError("page_permission_denied");
  return request("remember", { identity: page.identity });
}
export function listSites(): Promise<string[]> { return request("sites"); }
export function revokeSite(origin: string): Promise<void> { return request("revoke", { origin }); }
export function revokeDocument(identity: DocumentIdentity): Promise<void> { return request("revoke_document", { identity }); }
export function peekSelections(): Promise<SelectionInbox> { return request("selections"); }
/** Non-destructive until the UI acknowledges its durable draft write. */
export const drainSelections = peekSelections;
export function acknowledgeSelections(ids: string[]): Promise<void> { return request("ack_selections", { ids }); }
export function discardPendingSelection(): Promise<void> { return request("discard_selection"); }
export function returnToSource(material: MaterialSnapshot): Promise<SourceLocationResult> { return request("locate", { material }); }
export function subscribePageChanges(callback: () => void): () => void {
  const listener = (message: unknown, sender: chrome.runtime.MessageSender) => {
    if (sender.id === chrome.runtime.id && !sender.tab && message && typeof message === "object" &&
        (message as { channel?: unknown }).channel === "page2models.pages.changed") callback();
  };
  chrome.runtime.onMessage.addListener(listener);
  return () => chrome.runtime.onMessage.removeListener(listener);
}
