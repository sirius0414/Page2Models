// Isolated UI fixture only. No Chrome permissions, tabs, DOM or network are read.
import { ExecutionError } from "../../src/execution/types";
import { createMaterialSnapshot, sameDocument, snapshotMaterial, type DocumentIdentity, type MaterialSnapshot } from "../../src/materials/types";
import { clearConsentForDocument, clearConsentForPermissions, consentsForPage, hasSendConsent, recordSendConsent, type CaptureDisclosure, type SendConsentState } from "../../src/pages/send-consent";
import { pageBindingKey, removePageBinding, setPageBinding, type PageBindings, type SidebarMode, type TrackedPageRef } from "../../src/pages/page-binding";
import type { PageBindingOptions, PanelState } from "../../src/pages/bridge";
import type { PageInfo } from "../../src/pages/policy";
import type { SidebarContext } from "../../src/pages/sidebar-bridge";
import type { SelectionInbox, SourceLocationResult } from "../../src/pages/bridge";
export type { PageInfo } from "../../src/pages/policy";
export type { SelectionInbox, SourceLocationResult } from "../../src/pages/bridge";

/** Three synthetic pages provide public/private and multi-document UI scenarios. */
type PageKey = "A" | "B" | "C";
type SyntheticPage = { identity: DocumentIdentity; title: string; content: string; public: boolean; browserPermission: boolean; closed: boolean };
type NavigateOptions = { public?: boolean; tabId?: number };
const listeners = new Set<() => void>();
const sites = new Set<string>();
let sendConsents: SendConsentState = [];
const grants = new Map<number, DocumentIdentity>();
const invoked = new Set<DocumentIdentity>();
let selections: SelectionInbox["items"] = [];
let pending: { identity: DocumentIdentity; text: string } | undefined;
let inboxError: string | undefined;
let active: PageKey = "A";
let epoch = 1;
/** Each synthetic navigation receives a new document identity and a monotonically growing epoch. */
const newIdentity = (url: string, tabId: number): DocumentIdentity => ({
  url, tabId, frameId: 0, documentId: `synthetic-${crypto.randomUUID()}`, navigationEpoch: epoch++, documentKey: url,
});
const pages: Record<PageKey, SyntheticPage> = {
  A: { identity: newIdentity("https://docs.fixture.test/a", 101), title: "Sample A · Functions", content: "SYNTHETIC_DOCUMENT_A\n\nfunction greet(name) {\n    return `Hello ${name}`;\n}\n\nFunctions accept arguments and return values.", public: true, browserPermission: true, closed: false },
  B: { identity: newIdentity("https://private.fixture.test/b", 102), title: "Private sample B · Permissions", content: "SYNTHETIC_PRIVATE_DOCUMENT_B\n\nPrivate fixture content is readable only after document consent.", public: false, browserPermission: true, closed: false },
  C: { identity: newIdentity("https://docs.fixture.test/c", 103), title: "Sample C · Types", content: "SYNTHETIC_DOCUMENT_C\n\ntype Name = string;\nfunction describe(name: Name): string {\n    return name;\n}\n\nA type annotates an argument.", public: true, browserPermission: true, closed: false },
};
const emit = () => { for (const listener of listeners) listener(); };
/** Reject stale identities even when a synthetic tab still exists. */
function find(identity: DocumentIdentity): SyntheticPage {
  const page = Object.values(pages).find(item => item.identity.tabId === identity.tabId && !item.closed);
  if (!page || !sameDocument(page.identity, identity)) throw new ExecutionError("page_document_changed");
  return page;
}
/** Mirror the production distinction between product consent and browser permission. */
function info(page: SyntheticPage): PageInfo {
  const origin = new URL(page.identity.url).origin;
  const grant = grants.get(page.identity.tabId);
  const autoRead = panelState.autoReadOnOpen && invoked.has(page.identity);
  const metadata: PageInfo = { identity: structuredClone(page.identity), title: page.title, origin, browserPermission: page.browserPermission,
    autoRead, tabActive: page === pages[active],
    permission: sites.has(origin) && page.browserPermission ? "site" : autoRead || grant && sameDocument(grant, page.identity) ? "document" : page.public ? "public" : "required" };
  return { ...metadata, sendConsents: consentsForPage(sendConsents, metadata) };
}
/** Apply both permission layers before exposing synthetic page contents. */
function readable(identity: DocumentIdentity): SyntheticPage {
  const page = find(identity); const value = info(page);
  if (value.permission === "required") throw new ExecutionError("page_permission_required");
  if (!value.browserPermission) throw new ExecutionError("page_permission_revoked");
  return page;
}
function requireActive(identity: DocumentIdentity): void {
  if (!sameDocument(pages[active].identity, identity) || pages[active].closed) throw new ExecutionError("page_document_changed");
}
/** Record compact scenario evidence for browser automation without invoking the real bridge. */
function event(type: string, page?: SyntheticPage, status?: string) {
  fixture.events.push({ type, ...(page ? { url: page.identity.url } : {}), ...(status ? { status } : {}) });
}
/** Build real material snapshots from synthetic content, including exact selection anchors. */
async function capture(identity: DocumentIdentity, kind: "page" | "selection", selection?: string, activeOnly = true): Promise<MaterialSnapshot> {
  if (kind === "page" && activeOnly) requireActive(identity);
  const page = readable(identity);
  if (fixture.nextCaptureError) {
    const code = fixture.nextCaptureError; fixture.nextCaptureError = undefined;
    event("capture", page, code); throw new ExecutionError(code);
  }
  const text = kind === "selection" ? selection ?? "" : page.content;
  if (!text) throw new ExecutionError("page_content_empty");
  if (text.length > 100_000) throw new ExecutionError("page_content_too_large");
  const start = page.content.indexOf(text);
  if (kind === "selection" && start === -1) throw new ExecutionError("page_selection_changed");
  const snapshot = await createMaterialSnapshot({
    kind, source: { ...structuredClone(identity), title: page.title }, text, capturedAt: Date.now(),
    scope: { kind: kind === "selection" ? "selection" : "main", complete: true, description: kind === "selection" ? "Selection on the sample page" : "Visible main content on the offline sample page" },
    ...(kind === "selection" ? { anchor: { exact: text, prefix: page.content.slice(Math.max(0, start - 64), start), suffix: page.content.slice(start + text.length, start + text.length + 64), start, end: start + text.length } } : {}),
  });
  // Snapshot hashing is asynchronous, so navigation or revoked consent must be checked again.
  readable(identity);
  if (kind === "page" && activeOnly) requireActive(identity);
  fixture.captures.push({ kind, url: identity.url, documentId: identity.documentId, text });
  event("capture", page, kind);
  return snapshot;
}
/** Keep a captured selection available until the UI acknowledges its saved draft. */
async function enqueue(identity: DocumentIdentity, text: string) {
  const material = await capture(identity, "selection", text);
  selections.push({ deliveryId: crypto.randomUUID(), material });
  emit();
}
/** Complete deferred consent only for the document that supplied the selection. */
async function resolvePending(identity: DocumentIdentity) {
  if (!pending || !sameDocument(pending.identity, identity)) return;
  const value = pending; pending = undefined;
  await enqueue(identity, value.text);
}

/** Expose scenario controls and observations to the browser harness through a dedicated global. */
let previewSelection: ((value: MaterialSnapshot | null) => void) | undefined;
const fixture = {
  async highlight(text: string) { previewSelection?.(await capture(pages[active].identity, "selection", text)); },
  markedTabs: [] as number[],
  evidence: "offline_synthetic_pages_not_real_extension_permissions_or_document_capture" as const,
  nextPermission: "allow" as "allow" | "deny" | Promise<"allow" | "deny">,
  nextCaptureError: undefined as string | undefined,
  nextLocateStatus: undefined as SourceLocationResult["status"] | undefined,
  events: [] as { type: string; url?: string; status?: string }[],
  captures: [] as { kind: "page" | "selection"; url: string; documentId: string; text: string }[],
  locations: [] as { url: string; status: SourceLocationResult["status"] }[],
  get currentPage() { return pages[active].closed ? null : info(pages[active]); },
  get pages() { return structuredClone(pages); },
  get pendingSelection() { return pending ? { identity: structuredClone(pending.identity) } : null; },
  usePage(key: PageKey) { active = key; event("activate", pages[key]); emit(); },
  openPlugin(key: PageKey = active) {
    active = key;
    pages[key].browserPermission = true;
    invoked.add(pages[key].identity);
    emit();
  },
  /** Simulate navigation by clearing document consent and replacing the active page identity. */
  navigate(url: string, title: string, content: string, options: NavigateOptions = {}) {
    const page = pages[active];
    grants.delete(page.identity.tabId);
    if (pending && pending.identity.tabId === page.identity.tabId) { pending = undefined; inboxError = "page_document_changed"; }
    page.identity = newIdentity(url, options.tabId ?? page.identity.tabId);
    page.title = title; page.content = content; page.public = options.public ?? false;
    page.browserPermission = sites.has(new URL(url).origin); page.closed = false;
    event("navigate", page); emit();
  },
  /** Model a user gesture that either queues a selection or waits for document consent. */
  async requestSelection(text: string, key: PageKey = active) {
    const page = pages[key]; if (page.closed) throw new ExecutionError("page_unavailable");
    fixture.openPlugin(key);
    if (info(page).permission === "required") {
      pending = { identity: structuredClone(page.identity), text }; inboxError = undefined;
      event("selection_pending", page); emit(); return;
    }
    await enqueue(structuredClone(page.identity), text);
  },
  /** Queue another selection using existing consent without simulating a fresh gesture. */
  async appendAuthorizedSelection(text: string, key: PageKey = active) { await enqueue(structuredClone(pages[key].identity), text); },
  /** Change text in place so source-relocation tests can distinguish edits from navigation. */
  setContent(text: string, key: PageKey = active) { pages[key].content = text; event("edit", pages[key]); emit(); },
  /** Remove the synthetic tab from lookup and clear its document-specific state. */
  closePage(key: PageKey = active) {
    const page = pages[key]; page.closed = true; grants.delete(page.identity.tabId);
    if (pending?.identity.tabId === page.identity.tabId) pending = undefined;
    event("close", page); emit();
  },
  /** Simulate a browser-level revocation across every synthetic page on the same origin. */
  revokeBrowserPermission(origin = new URL(pages[active].identity.url).origin) {
    sendConsents = clearConsentForPermissions(sendConsents, [origin + "/*"]);
    sites.delete(origin);
    for (const page of Object.values(pages)) if (new URL(page.identity.url).origin === origin) { page.browserPermission = false; grants.delete(page.identity.tabId); invoked.delete(page.identity); }
    if (pending && new URL(pending.identity.url).origin === origin) pending = undefined;
    event("browser_permission_revoked", undefined, origin); emit();
  },
};
declare global { interface Window { __page2modelsPagesFixture: typeof fixture } }
window.__page2modelsPagesFixture = fixture;

/** Return detached metadata for the selected synthetic page, or null after it closes. */
export async function getCurrentPage(): Promise<PageInfo | null> { return fixture.currentPage; }
/** Resolve metadata only when the caller still references the current document. */
export async function getPage(identity: DocumentIdentity): Promise<PageInfo> { return info(find(identity)); }
/** Use the same capture path as fixture selections, with whole-page content. */
export async function capturePage(identity: DocumentIdentity, disclosure?: CaptureDisclosure): Promise<MaterialSnapshot> {
  return captureForSend(identity, disclosure, true);
}

async function captureForSend(identity: DocumentIdentity, disclosure: CaptureDisclosure | undefined, activeOnly: boolean) {
  const page = await getPage(identity);
  if (activeOnly || disclosure?.openedPage) requireActive(identity);
  readable(identity);
  if (disclosure && !disclosure.confirmed && !hasSendConsent(sendConsents, page, disclosure.recipient, disclosure.mode, disclosure.openedPage)) throw new ExecutionError("page_permission_revoked");
  if (disclosure?.confirmed) {
    const scope = page.permission === "site" && !disclosure.rememberSite ? { ...page, permission: "document" as const } : page;
    sendConsents = recordSendConsent(sendConsents, scope, disclosure.recipient, disclosure.mode, disclosure.openedPage);
    emit();
  }
  const result = await capture(identity, "page", undefined, activeOnly || disclosure?.openedPage);
  if (disclosure && !hasSendConsent(sendConsents, await getPage(identity), disclosure.recipient, disclosure.mode, disclosure.openedPage)) throw new ExecutionError("page_permission_revoked");
  return result;
}
/** A Send gesture concerns only the displayed page, independently of pending quotes. */
export async function authorizePageForSend(page: PageInfo, apiOrigin?: string, activeOnly = true): Promise<void> {
  if (activeOnly) requireActive(page.identity);
  if (apiOrigin && !await chrome.permissions.request({ origins: [apiOrigin] })) throw new ExecutionError("api_permission_required");
  if (page.browserPermission && page.permission !== "required") return;
  const current = find(page.identity);
  if (!page.browserPermission) {
    const decision = fixture.nextPermission; fixture.nextPermission = "allow";
    event("browser_permission_requested", current);
    if (await decision === "deny") { event("consent", current, "denied"); throw new ExecutionError("page_permission_denied"); }
    find(page.identity);
    if (activeOnly) requireActive(page.identity);
    current.browserPermission = true;
  }
  grants.set(page.identity.tabId, structuredClone(page.identity));
  event("consent", current, "document"); emit();
}
/** Consume the next consent decision once and finish any matching pending selection. */
export async function grantCurrentDocument(page: PageInfo): Promise<PageInfo> {
  const current = find(page.identity);
  const decision = fixture.nextPermission; fixture.nextPermission = "allow";
  if (await decision === "deny") { pending = undefined; event("consent", current, "denied"); emit(); throw new ExecutionError("page_permission_denied"); }
  find(page.identity);
  current.browserPermission = true; grants.set(page.identity.tabId, structuredClone(page.identity));
  await resolvePending(page.identity); event("consent", current, "document"); emit(); return info(current);
}
/** Promote synthetic document consent into a remembered exact-origin grant. */
export async function rememberSite(page: PageInfo): Promise<PageInfo> {
  const result = await grantCurrentDocument(page);
  sites.add(result.origin); event("consent", find(page.identity), "site"); emit(); return info(find(page.identity));
}
/** Return a copy so callers cannot mutate the remembered-origin set. */
export async function listSites(): Promise<string[]> { return [...sites]; }
/** Reuse the synthetic browser-revocation path to remove all consent for the origin. */
export async function revokeSite(origin: string): Promise<void> { fixture.revokeBrowserPermission(origin); }
/** Drop document consent while preserving access supplied by a remembered site. */
export async function revokeDocument(identity: DocumentIdentity): Promise<void> {
  sendConsents = clearConsentForDocument(sendConsents, identity);
  const page = find(identity); grants.delete(identity.tabId); invoked.delete(page.identity); page.browserPermission = sites.has(new URL(identity.url).origin);
  if (pending && sameDocument(pending.identity, identity)) pending = undefined;
  event("document_permission_revoked", page); emit();
}
/** Read detached inbox deliveries without consuming them. */
export async function peekSelections(): Promise<SelectionInbox> {
  return { items: structuredClone(selections), ...(pending ? { pending: info(find(pending.identity)) } : {}), ...(inboxError ? { error: inboxError } : {}) };
}
/** Keep the production compatibility alias non-destructive until explicit acknowledgment. */
export const drainSelections = peekSelections;
/** Remove only delivery IDs whose draft persistence has been acknowledged by the UI. */
export async function acknowledgeSelections(ids: string[]): Promise<void> { selections = selections.filter(item => !ids.includes(item.deliveryId)); }
/** Dismiss the waiting selection while retaining already captured inbox deliveries. */
export async function discardPendingSelection(): Promise<void> { pending = undefined; inboxError = undefined; event("selection_discarded"); emit(); }
/** Match the bridge subscription contract, including listener cleanup on unmount. */
export function subscribePageChanges(callback: () => void): () => void { listeners.add(callback); return () => { listeners.delete(callback); }; }

export function subscribeComposerFocus(callback: () => void) {
  window.addEventListener("page2models.pages.focus", callback);
  return () => window.removeEventListener("page2models.pages.focus", callback);
}

/** Simulate source-location outcomes using identity and quote checks, without DOM highlighting. */
export async function returnToSource(raw: MaterialSnapshot): Promise<SourceLocationResult> {
  const material = snapshotMaterial(raw);
  const page = Object.values(pages).find(value => value.identity.tabId === material.source.tabId && !value.closed);
  // Tests can force a one-shot outcome; otherwise infer it from the current synthetic page.
  let status = fixture.nextLocateStatus;
  fixture.nextLocateStatus = undefined;
  if (!status) {
    if (!page) status = "opened";
    else if (!sameDocument(page.identity, material.source)) status = "changed";
    else if (info(page).permission === "required" || !page.browserPermission) status = "permission_required";
    else if (material.kind === "page" && page.content !== material.text) status = "changed";
    else {
      const quote = material.anchor?.exact ?? material.text;
      const first = page.content.indexOf(quote);
      status = first < 0 ? "not_found" : page.content.indexOf(quote, first + 1) >= 0 ? "ambiguous" : "located";
    }
  }
  if (page) active = (Object.keys(pages) as PageKey[]).find(key => pages[key] === page)!;
  fixture.locations.push({ url: material.source.url, status }); event("locate", page, status); emit();
  const messages: Record<SourceLocationResult["status"], string> = {
    located: "Offline demo. Found a single match on the source page.", changed: "The text changed. Check the saved excerpt.",
    ambiguous: "Several passages match. Check the saved excerpt.", not_found: "Could not find the passage. Check the saved excerpt.",
    opened: "Offline demo. The original tab closed. Opened the saved link without highlighting.", unsupported: "This page does not support highlighting. Check the saved excerpt.",
    permission_required: "Source access expired. Grant access again or check the saved excerpt.",
  };
  return { status, message: messages[status] };
}

export async function listPageTabs(): Promise<PageInfo[]> {
  return Object.values(pages).filter(page => !page.closed).map(page => ({ ...info(page), tabActive: page === pages[active] }));
}
export async function captureSelectedPage(identity: DocumentIdentity, disclosure: CaptureDisclosure) {
  return captureForSend(identity, disclosure, false);
}
export async function authorizeSelectedPages(selected: PageInfo[], apiHost?: string) {
  if (apiHost && !await chrome.permissions.request({ origins: [apiHost] })) throw new ExecutionError("api_permission_required");
  for (const page of selected) {
    await authorizePageForSend(page, undefined, false);
  }
}
export async function reopenSelectedPage(identity: DocumentIdentity) {
  const page = Object.values(pages).find(item => item.identity.url === identity.url);
  if (!page) throw new ExecutionError("page_unavailable");
  if (page.closed) { page.closed = false; page.identity = newIdentity(identity.url, page.identity.tabId); }
  emit(); return info(page);
}
export function watchSidebarContext(_session: string, onSelection: (value: MaterialSnapshot | null) => void): SidebarContext {
  return {
    setPages(identities, current) {
      previewSelection = current ? onSelection : undefined;
      fixture.markedTabs = identities.map(item => item.tabId);
    },
    async captureScreenshot() { throw new ExecutionError("page_bridge_unavailable"); },
    finishScreenshot() {},
    dispose() { previewSelection = undefined; fixture.markedTabs = []; },
  };
}

const panelState: PanelState = { sidebarMode: "per-page", autoReadOnOpen: true, tabBindings: {}, explicitOpen: false };
const bindings: PageBindings = { tabBindings: panelState.tabBindings, previousBindings: {} };
let activeRef: TrackedPageRef | undefined;
export async function getPanelState() { return structuredClone(panelState); }
export async function setAutoReadOnOpen(enabled: boolean) {
  panelState.autoReadOnOpen = enabled;
  if (!enabled) sendConsents = sendConsents.filter(entry => !entry.openedPages);
  emit();
}
export async function bindPageSession(pages: Pick<TrackedPageRef, "tabId" | "url">[], id: string, options: PageBindingOptions = {}) {
  for (const page of pages) {
    const key = pageBindingKey(page.tabId, page.url);
    if (key) setPageBinding(bindings, key, id, options.temporary === true);
  }
  if (options.meaningful) panelState.lastMeaningfulSessionId = id;
  emit();
}
export async function unbindPage(tabId: number, url: string, sharedSessionId?: string) {
  const key = pageBindingKey(tabId, url);
  if (key && removePageBinding(bindings, key, sharedSessionId)) emit();
}
export async function setMeaningfulSession(id: string) { panelState.lastMeaningfulSessionId = id; }
export async function recordActivePage(page: TrackedPageRef) {
  if (activeRef && pageBindingKey(page.tabId, page.url) !== pageBindingKey(activeRef.tabId, activeRef.url)) panelState.previousPage = activeRef;
  activeRef = page;
  return { previousPage: panelState.previousPage };
}
export async function setSidebarMode(sidebarMode: SidebarMode) { panelState.sidebarMode = sidebarMode; emit(); return { sidebarMode }; }
