import type { SharedPage } from "../materials/attachments";
import { pageUrl, sameDocument, type PageInfo } from "./policy";

export type SidebarMode = "per-page" | "global";
export interface TrackedPageRef {
  tabId: number;
  url: string;
  title: string;
}

/** Session routing ignores fragments. Reading permissions still use the full document identity. */
export function normalizePageUrl(url: string): string | null {
  const parsed = pageUrl(url);
  if (!parsed) return null;
  parsed.hash = "";
  return parsed.href;
}

export function pageBindingKey(tabId: number, url: string): string | null {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return null;
  const normalized = normalizePageUrl(url);
  return normalized ? `${tabId}:${normalized}` : null;
}

export interface PageBindings {
  tabBindings: Record<string, string>;
  // The first entry is the home chat (null if unbound), followed by older temporary shares.
  previousBindings: Record<string, (string | null)[]>;
}

export function setPageBinding(state: PageBindings, key: string, sessionId: string, temporary: boolean) {
  const current = state.tabBindings[key];
  if (current === sessionId) return;
  if (temporary) {
    const previous = state.previousBindings[key] ?? [];
    state.previousBindings[key] = [...previous.filter((id, i) => i === 0 || id !== sessionId), current ?? null];
  } else delete state.previousBindings[key];
  state.tabBindings[key] = sessionId;
}

/** A picker removal releases just that share. Starting a new chat clears the entire binding. */
export function removePageBinding(state: PageBindings, key: string, sharedSessionId?: string): boolean {
  if (!Object.hasOwn(state.tabBindings, key)) return false;
  if (sharedSessionId === undefined) {
    delete state.tabBindings[key];
    delete state.previousBindings[key];
    return true;
  }
  const previous = state.previousBindings[key];
  if (!previous) return false;
  if (state.tabBindings[key] !== sharedSessionId) {
    // A different chat is sharing this tab now. Never remove the original home chat.
    const index = previous.indexOf(sharedSessionId, 1);
    if (index < 0) return false;
    previous.splice(index, 1);
    return true;
  }
  const restored = previous.pop();
  if (restored) state.tabBindings[key] = restored;
  else delete state.tabBindings[key];
  if (previous.length === 0) delete state.previousBindings[key];
  return true;
}

/** Continuing on a referenced page promotes it to a shared page without duplicating it. */
export function continuationPages(pages: readonly SharedPage[] = [], current?: SharedPage): SharedPage[] {
  if (!current) return [...pages];
  const key = pageBindingKey(current.identity.tabId, current.identity.url);
  const index = pages.findIndex(page => pageBindingKey(page.identity.tabId, page.identity.url) === key);
  if (index < 0) return [...pages, current];
  return pages.map((page, i) => {
    if (i !== index || !page.referenceOnly) return page;
    const { referenceOnly, ...shared } = page;
    return shared;
  });
}

export interface PageSessionTransitionInput {
  sidebarMode: SidebarMode;
  sendRequestOpen: boolean;
  currentPage: PageInfo | null;
  lastSyncedKey?: string | null;
  currentSharedPages: readonly SharedPage[];
  currentSessionId?: string | null;
  tabBindings: Readonly<Record<string, string>>;
  hasMeaningfulHistoryOrPrevPage: boolean;
}

export type PageSessionTransition =
  | { action: "stay"; reason: "global_mode" | "send_confirmation_open" | "unsupported_page" | "same_page" }
  | { action: "stay"; reason: "already_shared"; bindKey: string }
  | { action: "stay"; reason: "already_bound"; hideContinuation: true }
  | { action: "switch"; sessionId: string; hideContinuation: true }
  | { action: "new_chat"; bindKey: string; showContinuation: boolean };

/** Decide the panel transition without changing a draft, a page grant or the binding table. */
export function resolvePageSessionTransition(input: PageSessionTransitionInput): PageSessionTransition {
  if (input.sidebarMode === "global") return { action: "stay", reason: "global_mode" };
  if (input.sendRequestOpen) return { action: "stay", reason: "send_confirmation_open" };
  const identity = input.currentPage?.identity;
  const key = identity && pageBindingKey(identity.tabId, identity.url);
  if (!identity || !key) return { action: "stay", reason: "unsupported_page" };
  if (key === input.lastSyncedKey) return { action: "stay", reason: "same_page" };
  if (input.currentSharedPages.some(page => sameDocument(page.identity, identity) || pageBindingKey(page.identity.tabId, page.identity.url) === key)) {
    return { action: "stay", reason: "already_shared", bindKey: key };
  }
  const bound = input.tabBindings[key];
  if (!bound) return { action: "new_chat", bindKey: key, showContinuation: input.hasMeaningfulHistoryOrPrevPage };
  if (bound === input.currentSessionId) return { action: "stay", reason: "already_bound", hideContinuation: true };
  return { action: "switch", sessionId: bound, hideContinuation: true };
}
