/** Trusted service-worker coordinator for document grants, capture, and selection delivery. */
import { createMaterialSnapshot, snapshotDocumentIdentity, snapshotMaterial, type DocumentIdentity, type MaterialSnapshot } from "../materials/types";
import { readOrigins, writeOrigins } from "../storage/local-value";
import { createSidebarWorker } from "./sidebar-worker";
import { createExecutionWorker, executionErrorCode } from "../execution/worker-engine";
import { normalizePageUrl, pageBindingKey, removePageBinding, setPageBinding, type PageBindings, type SidebarMode, type TrackedPageRef } from "./page-binding";
import { pageDocumentAction } from "./extract";
import { cachedFavicon, documentKey, isKnownPublicDocument, isSiwcCallbackUrl, isTrustedPageSender, pageUrl, permissionPattern, permissionPatternCovers, sameDocument, type PageInfo } from "./policy";
import { clearConsentForDocument, clearConsentForPermissions, clearConsentForSite, consentsForPage, hasSendConsent, isOpenedPage, recordSendConsent, type CaptureDisclosure, type SendConsentState } from "./send-consent";
import type { SelectionInbox, SourceLocationResult } from "./bridge";

// Bind asynchronous cleanup to the browser instance that issued the original grant.
const chrome = globalThis.chrome;
const SESSION_KEY = "pageAccessSessionV1";
const SITE_KEY = "pageRememberedOriginsV1";
const TEMP_HOST_KEY = "pageTemporaryHostOriginsV1";
const MENU = "page2models-add-selection";
/** Epochs distinguish repeated visits even when Chrome reuses a document ID for a route. */
interface Navigation { url: string; documentId: string; epoch: number }
/** Session state survives worker suspension, but document grants expire at browser restart. */
interface PageState extends PageBindings {
  navigation: Record<string, Navigation>;
  grants: Record<string, DocumentIdentity>;
  gestures: Record<string, DocumentIdentity>;
  temporaryOrigins: string[];
  selections: SelectionInbox["items"];
  sendConsents: SendConsentState;
  lastMeaningfulSessionId?: string;
  previousPage?: TrackedPageRef;
  currentTrackedPage?: TrackedPageRef;
  explicitOpenTabs: Record<string, number>;
  // Tab-specific panels outlive the one-shot open gesture and override the global panel.
  panelTabs: Record<string, true>;
}
const emptyState = (): PageState => ({
  navigation: {}, grants: {}, gestures: {}, temporaryOrigins: [], selections: [], sendConsents: [],
  tabBindings: {}, previousBindings: {}, explicitOpenTabs: {}, panelTabs: {},
});
let state = emptyState();
let sites: string[] = [];
let sidebarMode: SidebarMode = "per-page";
let autoReadOnOpen = true;
// Keep pre-approval selection hints in memory; only captured, authorized material is persisted.
let pendingSelection: { identity: DocumentIdentity; text?: string } | undefined;
let selectionError: string | undefined;
const gestureNavigations = new Map<number, { readers: number; revision: number }>();
let writes = Promise.resolve();
// Overlapping failed writes may temporarily replace each other's document grants.
const failedGrantWrites = new WeakMap<DocumentIdentity, DocumentIdentity | undefined>();
let initialized = false;
// A revoke/regrant cycle must still invalidate captures started under the earlier permission.
const permissionRevisions = new Map<string, number>();
const bumpPermission = (origin: string) => {
  permissionRevisions.set(origin, (permissionRevisions.get(origin) ?? 0) + 1);
  sidebar.invalidateOrigins(value => value === origin);
};
const sidebar = createSidebarWorker(chrome, {
  info, readable, selection: identity => capture(identity, "selection"),
  captureGesture: identity => !!state.gestures[String(identity.tabId)] && sameDocument(identity, state.gestures[String(identity.tabId)]),
});

const validSessionId = (id: unknown): id is string => typeof id === "string" && id.trim().length > 0 && id.length <= 200;
const validTabId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id >= 0;
function trackedPage(tabId: unknown, url: unknown, title: unknown): TrackedPageRef | undefined {
  const normalized = typeof url === "string" && normalizePageUrl(url);
  if (validTabId(tabId) && normalized) return { tabId, url: normalized, title: typeof title === "string" ? title.slice(0, 2000) : "" };
}
function applySidebarModeOptions() {
  const options = sidebarMode === "global" ? { path: "index.html", enabled: true } : { enabled: false };
  return chrome.sidePanel?.setOptions?.(options)?.catch?.(() => {});
}
function enablePanelTab(tabId: number) {
  state.panelTabs[tabId] = true;
  return chrome.sidePanel?.setOptions?.({ tabId, path: "index.html", enabled: true })?.catch?.(() => {});
}
// Restore trusted state before handling events or exposing page metadata.
const ready = (async () => {
  await chrome.storage.session?.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
  const [session, remembered, temporary, previous] = await Promise.all([
    chrome.storage.session?.get(SESSION_KEY) ?? {}, readOrigins(SITE_KEY, chrome.storage.local), readOrigins(TEMP_HOST_KEY, chrome.storage.local),
    chrome.storage.local.get(["externalReadingEnabled", "sidebarMode", "autoReadOnOpen"]),
  ]);
  sidebarMode = previous.sidebarMode === "global" ? "global" : "per-page";
  autoReadOnOpen = previous.autoReadOnOpen !== false;
  await applySidebarModeOptions();
  // Previous versions explicitly requested this single blanket grant for external search.
  // Chrome may report individual origins as contained by a wildcard, so inspect the exact grant.
  if (typeof previous.externalReadingEnabled === "boolean") {
    const permissions = await chrome.permissions.getAll();
    const cleared = !permissions.origins?.includes("https://*/*") ||
      await chrome.permissions.remove({ origins: ["https://*/*"] }).catch(() => false);
    if (cleared) await chrome.storage.local.remove("externalReadingEnabled");
  }
  const saved = session[SESSION_KEY] as Partial<PageState> | undefined;
  let scrubbedCallback = false;
  if (saved?.navigation && saved.grants && saved.gestures && Array.isArray(saved.temporaryOrigins) && Array.isArray(saved.selections)) {
    const tabBindings: PageState["tabBindings"] = {};
    const previousBindings: PageState["previousBindings"] = {};
    for (const [key, id] of Object.entries(saved.tabBindings ?? {})) {
      const match = /^(\d+):(.+)$/s.exec(key);
      const normalized = match && pageBindingKey(Number(match[1]), match[2]);
      if (normalized && validSessionId(id)) {
        tabBindings[normalized] = id;
        const previous = saved.previousBindings?.[key];
        if (Array.isArray(previous) && previous.length && previous.every((value, i) => validSessionId(value) || i === 0 && value === null)) {
          previousBindings[normalized] = previous;
        }
      }
    }
    const explicitOpenTabs: PageState["explicitOpenTabs"] = {};
    for (const [key, at] of Object.entries(saved.explicitOpenTabs ?? {})) {
      if (/^\d+$/.test(key) && validTabId(Number(key)) && Number.isFinite(at) && at >= 0) explicitOpenTabs[Number(key)] = at;
    }
    const panelTabs: PageState["panelTabs"] = {};
    for (const [key, enabled] of Object.entries(saved.panelTabs ?? {})) {
      if (/^\d+$/.test(key) && validTabId(Number(key)) && enabled === true) panelTabs[Number(key)] = true;
    }
    const previousPage = trackedPage(saved.previousPage?.tabId, saved.previousPage?.url, saved.previousPage?.title);
    const currentTrackedPage = trackedPage(saved.currentTrackedPage?.tabId, saved.currentTrackedPage?.url, saved.currentTrackedPage?.title);
    state = { ...state, ...saved, navigation: saved.navigation, grants: saved.grants, gestures: saved.gestures,
      temporaryOrigins: saved.temporaryOrigins, selections: saved.selections, sendConsents: Array.isArray(saved.sendConsents) ? saved.sendConsents : [],
      tabBindings, previousBindings, previousPage, currentTrackedPage, lastMeaningfulSessionId: validSessionId(saved.lastMeaningfulSessionId) ? saved.lastMeaningfulSessionId : undefined,
      explicitOpenTabs: { ...explicitOpenTabs, ...state.explicitOpenTabs }, panelTabs: { ...panelTabs, ...state.panelTabs } };
    scrubbedCallback = JSON.stringify(tabBindings) !== JSON.stringify(saved.tabBindings ?? {}) ||
      JSON.stringify(previousBindings) !== JSON.stringify(saved.previousBindings ?? {}) ||
      JSON.stringify(previousPage) !== JSON.stringify(saved.previousPage) || JSON.stringify(currentTrackedPage) !== JSON.stringify(saved.currentTrackedPage);
  }
  // Older development builds treated the OAuth redirect as a document. Remove
  // that route's metadata before exposing or rewriting restored page state.
  for (const [key, navigation] of Object.entries(state.navigation)) if (isSiwcCallbackUrl(navigation.url)) {
    state.navigation[key] = { url: "", documentId: "", epoch: Math.max(Date.now(), navigation.epoch + 1) };
    scrubbedCallback = true;
  }
  for (const bucket of [state.grants, state.gestures]) for (const [key, identity] of Object.entries(bucket)) if (isSiwcCallbackUrl(identity.url)) {
    delete bucket[key]; scrubbedCallback = true;
  }
  const retainedSelections = state.selections.filter(item => !isSiwcCallbackUrl(item.material?.source?.url));
  if (retainedSelections.length !== state.selections.length) { state.selections = retainedSelections; scrubbedCallback = true; }
  if (scrubbedCallback) await chrome.storage.session?.set({ [SESSION_KEY]: structuredClone(state) });
  sites = remembered.filter(value => pageUrl(value)?.origin === value);
  // storage.session is cleared by a browser restart. Remove host permissions
  // this temporary flow added; the durable cleanup list contains origins only.
  if (!saved && temporary.length) {
    for (const origin of temporary) {
      if (typeof origin === "string" && pageUrl(origin)?.origin === origin && !sites.some(site => permissionPattern(site) === permissionPattern(origin))) {
        await chrome.permissions.remove({ origins: [permissionPattern(origin)] }).catch(() => false);
      }
    }
    await writeOrigins(TEMP_HOST_KEY, [], chrome.storage.local);
  }
  initialized = true;
})();
/** Queue immutable snapshots so slower storage writes cannot overwrite newer state. */
function save(): Promise<void> {
  // A click can wake a suspended worker before restoration finishes.
  if (!initialized) return ready.then(save);
  const snapshot = structuredClone(state);
  writes = writes.catch(() => {}).then(async () => {
    await writeOrigins(TEMP_HOST_KEY, snapshot.temporaryOrigins, chrome.storage.local);
    await chrome.storage.session?.set({ [SESSION_KEY]: snapshot });
  });
  return writes;
}
/** Notify any mounted extension UI; no receiver is a normal background-worker state. */
function changed(): void {
  void chrome.runtime.sendMessage({ channel: "page2models.pages.changed" }).catch(() => {});
}
function fail(code: string): never { throw new Error(code); }
const safeCodes = new Set([
  "api_permission_required", "page_unavailable", "page_loading", "page_unsupported", "page_document_changed", "page_permission_required", "page_permission_denied",
  "page_permission_revoked", "page_read_failed", "page_selection_empty", "page_selection_changed", "page_selection_queue_full",
  "page_content_too_large", "page_content_empty", "page_read_incomplete", "page_bridge_unavailable", "page_invalid_message",
  "document_changed", "unsupported_page", "empty_content", "input_budget_exceeded", "selection_empty", "selection_unavailable",
  "content_budget_exceeded", "unsupported_document", "invalid_material", "invalid_document_identity",
  "selection_lost", "selection_unsupported", "selection_changed", "page_budget_exceeded", "page_node_budget_exceeded",
  "page_incomplete", "page_empty", "page_changed",
]);
/** Hide arbitrary exception details behind the fixed page error vocabulary. */
function errorCode(error: unknown): string { return error instanceof Error && safeCodes.has(error.message) ? error.message : "page_read_failed"; }

/** Release only temporary host access that no surviving document or site still needs. */
async function releaseUnusedOrigin(origin: string): Promise<void> {
  if (!state.temporaryOrigins.some(item => permissionPattern(item) === permissionPattern(origin)) || sites.some(site => permissionPattern(site) === permissionPattern(origin))) return;
  if (Object.values(state.grants).some(item => permissionPattern(pageUrl(item.url)!.origin) === permissionPattern(origin))) return;
  state.temporaryOrigins = state.temporaryOrigins.filter(item => permissionPattern(item) !== permissionPattern(origin));
  // Only remove a permission this document flow added, never pre-existing host grants.
  await chrome.permissions.remove({ origins: [permissionPattern(origin)] }).catch(() => false);
}
/** Advance identity and clear document-scoped authorization after navigation. */
function invalidate(tabId: number, url?: string, documentId?: string): void {
  sidebar.invalidateTab(tabId);
  const key = String(tabId);
  const previous = state.navigation[key];
  if (previous?.url) state.sendConsents = clearConsentForDocument(state.sendConsents, {
    tabId, frameId: 0, documentId: previous.documentId, navigationEpoch: previous.epoch, url: previous.url, documentKey: documentKey(previous.url),
  });
  const nextUrl = url ?? previous?.url ?? "";
  const callback = isSiwcCallbackUrl(nextUrl);
  // Keep a content-free epoch tombstone so A→callback→A cannot reuse an old
  // identity, but never persist the callback URL/query or its document metadata.
  state.navigation[key] = { url: callback ? "" : nextUrl, documentId: callback ? "" : documentId ?? previous?.documentId ?? "", epoch: previous ? Math.max(Date.now(), previous.epoch + 1) : 0 };
  const origin = pageUrl(state.grants[key]?.url)?.origin;
  delete state.grants[key]; delete state.gestures[key];
  if (pendingSelection?.identity.tabId === tabId) { pendingSelection = undefined; selectionError = "page_document_changed"; }
  void save().then(async () => { if (origin) await releaseUnusedOrigin(origin); }).then(() => save()).catch(() => {});
  changed();
}

function tracked(tabId: number): boolean {
  return !!(state.navigation[tabId] || state.grants[tabId] || state.gestures[tabId] || pendingSelection?.identity.tabId === tabId);
}
/** Reconcile tracked documents while keeping unselected picker candidates ephemeral. */
async function identityFor(tabId: number, candidate = false): Promise<DocumentIdentity> {
  await ready;
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => undefined);
  if (!frame?.documentId || !pageUrl(frame.url) || frame.documentLifecycle !== "active") fail("page_unsupported");
  const prior = state.navigation[String(tabId)];
  if ((!candidate || tracked(tabId)) && (!prior || prior.documentId !== frame.documentId || prior.url !== frame.url)) {
    invalidate(tabId, frame.url, frame.documentId);
  }
  const current = state.navigation[String(tabId)];
  return { url: frame.url, tabId, frameId: 0, documentId: frame.documentId, navigationEpoch: current?.epoch ?? 0, documentKey: documentKey(frame.url) };
}
/** Re-read browser identity rather than trusting a document reference from the UI. */
async function assertIdentity(expected: DocumentIdentity): Promise<DocumentIdentity> {
  const current = await identityFor(expected.tabId);
  if (!sameDocument(expected, current)) fail("page_document_changed");
  return current;
}
/** Combine product consent with current browser permission without touching the DOM. */
async function info(identity: DocumentIdentity): Promise<PageInfo> {
  return describePage(await assertIdentity(identity));
}
async function describePage(identity: DocumentIdentity): Promise<PageInfo> {
  const tab = await chrome.tabs.get(identity.tabId).catch(() => undefined);
  if (!tab) fail("page_unavailable");
  const origin = pageUrl(identity.url)!.origin;
  const durable = await chrome.permissions.contains({ origins: [permissionPattern(origin)] });
  const gesture = state.gestures[String(identity.tabId)];
  // Having host access (e.g. for the API) or listing a tab is never an invocation.
  const invoked = !!gesture && sameDocument(gesture, identity);
  const browserPermission = durable || invoked;
  const autoRead = autoReadOnOpen && invoked;
  const grant = state.grants[String(identity.tabId)];
  const permission = sites.includes(origin) && durable ? "site" : autoRead || grant && sameDocument(grant, identity) ? "document" : isKnownPublicDocument(identity.url) ? "public" : "required";
  const page: PageInfo = { identity, title: (tab.title ?? origin).slice(0, 2000), origin, permission, browserPermission, autoRead,
    cachedIconUrl: cachedFavicon(chrome.runtime, identity.url), tabActive: tab.active };
  return { ...page, sendConsents: consentsForPage(state.sendConsents, page) };
}
/** Ignore browser-internal tabs and unsupported URLs in the active window. */
async function currentPage(): Promise<PageInfo | null> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id === undefined || !pageUrl(tab.url)) return null;
  return info(await identityFor(tab.id));
}
/** A send may authorize and read only the document in the focused window's active tab. */
async function assertActiveDocument(expected: DocumentIdentity): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const navigation = state.navigation[String(expected.tabId)];
  if (tab?.id !== expected.tabId || tab.url !== expected.url || navigation?.epoch !== expected.navigationEpoch) fail("page_document_changed");
}
/** Require both consent layers and a loaded tab before or after an asynchronous read. */
async function readable(expected: DocumentIdentity, activeOnly = false): Promise<PageInfo> {
  const page = await info(expected);
  if (page.permission === "required") fail("page_permission_required");
  if (!page.browserPermission) fail("page_permission_revoked");
  const tab = await chrome.tabs.get(expected.tabId);
  if (tab.status === "loading") fail("page_loading");
  if (activeOnly) await assertActiveDocument(expected);
  return page;
}
/** Bind the injection result to one document and permission revision across every await. */
async function capture(expected: DocumentIdentity, kind: "page" | "selection", expectedText?: string, disclosure?: CaptureDisclosure, activeOnly = kind === "page"): Promise<MaterialSnapshot> {
  const origin = pageUrl(expected.url)!.origin;
  const watched = disclosure ? [origin, disclosure.recipient] : [origin];
  const revisions = watched.map(value => {
    const revision = permissionRevisions.get(value) ?? 0;
    if (value === disclosure?.recipient) permissionRevisions.set(value, revision); // Track host removals during this capture.
    return revision;
  });
  function assertPermissionRevision() {
    if (watched.some((value, index) => (permissionRevisions.get(value) ?? 0) !== revisions[index])) fail("page_permission_revoked");
  }
  async function checkAccess(confirming = false) {
    const page = await readable(expected, activeOnly || disclosure?.openedPage);
    if (disclosure?.openedPage && !isOpenedPage(page)) fail("page_permission_revoked");
    if (disclosure && !await chrome.permissions.contains({ origins: [permissionPattern(disclosure.recipient)] })) fail("api_permission_required");
    assertPermissionRevision();
    if (disclosure && !confirming && !hasSendConsent(state.sendConsents, page, disclosure.recipient, disclosure.mode, disclosure.openedPage)) fail("page_permission_revoked");
    return page;
  }
  const page = await checkAccess(disclosure?.confirmed);
  if (disclosure?.confirmed) {
    assertPermissionRevision();
    // A later site grant cannot broaden an earlier document-only disclosure.
    const scope = page.permission === "site" && !disclosure.rememberSite ? { ...page, permission: "document" as const } : page;
    const previous = state.sendConsents;
    const granted = recordSendConsent(previous, scope, disclosure.recipient, disclosure.mode, disclosure.openedPage);
    state.sendConsents = granted;
    try { await save(); }
    catch (error) {
      // Drop only approvals created by this write, including the optional cross-page approval.
      state.sendConsents = state.sendConsents.filter(entry => !granted.includes(entry) || previous.includes(entry));
      throw error;
    }
    changed();
    await checkAccess();
  }
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: expected.tabId, documentIds: [expected.documentId] }, world: "ISOLATED",
      func: pageDocumentAction, args: [{ action: "capture", mode: kind, expectedUrl: expected.url, maxChars: 100_000, ...(expectedText !== undefined ? { expectedSelection: expectedText } : {}) }],
    });
  } catch { fail("page_read_failed"); }
  await checkAccess();
  const result = results[0];
  if (results.length !== 1 || result.frameId !== 0 || result.documentId !== expected.documentId) fail("page_document_changed");
  const data = result.result;
  if (!data || !data.ok) fail(data && "error" in data ? data.error : "page_read_failed");
  if (!("text" in data) || data.url !== expected.url) fail("page_document_changed");
  // Browser menu text is only a whitespace-normalized consistency hint; the
  // injected Range supplies the original excerpt and its exact source anchor.
  if (kind === "selection" && expectedText !== undefined) {
    const norm = (value: string) => value.replace(/\s+/gu, " ").trim();
    const expectedHint = norm(expectedText);
    if (norm(data.text) !== expectedHint && (!data.selectionText || norm(data.selectionText) !== expectedHint)) fail("page_selection_changed");
  }
  const material = await createMaterialSnapshot({
    kind, source: { ...expected, title: data.title }, capturedAt: Date.now(), text: data.text,
    scope: data.scope, ...(data.anchor ? { anchor: data.anchor } : {}),
  });
  await checkAccess();
  return material;
}
/** Persist a bounded inbox entry before notifying the UI that a delivery is ready. */
async function enqueueSelection(expected: DocumentIdentity, text?: string): Promise<void> {
  const material = await capture(expected, "selection", text);
  if (state.selections.length >= 20 || state.selections.reduce((size, item) => size + item.material.text.length, 0) + material.text.length > 200_000) fail("page_selection_queue_full");
  state.selections.push({ deliveryId: crypto.randomUUID(), material });
  selectionError = undefined;
  await save(); changed();
}
/** Complete a deferred selection only when its exact document has been authorized. */
async function finishPending(expected: DocumentIdentity): Promise<void> {
  const pending = pendingSelection;
  if (!pending || !sameDocument(pending.identity, expected)) return;
  pendingSelection = undefined;
  try { await enqueueSelection(expected, pending.text); }
  catch (error) { selectionError = errorCode(error); changed(); }
}
/** Bind a browser gesture to its event URL and reject navigation during the frame lookup. */
async function recordGesture(tabId: number, expectedUrl: string): Promise<DocumentIdentity> {
  const observation = gestureNavigations.get(tabId) ?? { readers: 0, revision: 0 };
  observation.readers += 1; gestureNavigations.set(tabId, observation);
  const entryRevision = observation.revision;
  try {
    const identity = await identityFor(tabId);
    if (identity.url !== expectedUrl || observation.revision !== entryRevision) fail("page_document_changed");
    state.gestures[String(tabId)] = identity; await save();
    return identity;
  } finally { if (--observation.readers === 0) gestureNavigations.delete(tabId); }
}
/** Translate a browser gesture into a selection capture or an in-memory consent prompt. */
async function selectionEntry(tab: chrome.tabs.Tab | undefined, text?: string, frameId = 0, eventPageUrl?: string): Promise<void> {
  // Freeze browser-event provenance before the first await. The tab may navigate
  // while getFrame is pending; a later document must never inherit this gesture.
  const tabUrl = pageUrl(tab?.url);
  const eventUrl = eventPageUrl === undefined ? tabUrl : pageUrl(eventPageUrl);
  if (tab?.id === undefined || frameId !== 0 || !tabUrl || !eventUrl) { selectionError = "page_unsupported"; changed(); return; }
  if (tabUrl.href !== eventUrl.href) { selectionError = "page_document_changed"; changed(); return; }
  const expectedUrl = eventUrl.href;
  try {
    const identity = await recordGesture(tab.id, expectedUrl);
    const page = await info(identity);
    if (page.permission === "required") { pendingSelection = { identity, text }; selectionError = undefined; changed(); return; }
    await enqueueSelection(identity, text);
  } catch (error) { selectionError = errorCode(error); changed(); }
}

/** Reuse a saved source only when identity still matches; never guess a new highlight. */
async function locate(raw: MaterialSnapshot): Promise<SourceLocationResult> {
  const material = snapshotMaterial(raw);
  const fallback = (status: SourceLocationResult["status"], message: string): SourceLocationResult => ({ status, message });
  let tab = await chrome.tabs.get(material.source.tabId).catch(() => undefined);
  if (tab?.url !== material.source.url) tab = (await chrome.tabs.query({})).find(item => item.url === material.source.url);
  if (tab?.id === undefined) {
    await chrome.tabs.create({ url: material.source.url });
    return fallback("opened", "Opened the saved link because the original tab was closed. Check the page against the saved excerpt.");
  }
  await chrome.tabs.update(tab.id, { active: true });
  if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
  const current = await identityFor(tab.id);
  if (!sameDocument(material.source, current)) return fallback("changed", "The source changed or reloaded. Opened the link without highlighting. Check the saved excerpt.");
  try { await readable(current); }
  catch { return fallback("permission_required", "Access to the source expired. Grant access on the source page or check the saved excerpt."); }
  const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, documentIds: [current.documentId] }, world: "ISOLATED", func: pageDocumentAction,
    args: [{ action: "locate", expectedUrl: current.url, text: material.text, scope: material.scope, ...(material.anchor ? { anchor: material.anchor } : {}) }],
  });
  await readable(current);
  const value = results[0];
  if (results.length !== 1 || value.documentId !== current.documentId || !value.result?.ok || !("status" in value.result)) return fallback("not_found", "Could not locate the passage reliably. Check the saved excerpt.");
  const status = value.result.status;
  const messages = { located: "Highlighted the original passage on the source page.", changed: "The text changed. Check the saved excerpt.", ambiguous: "Several passages match. Check the saved excerpt.", not_found: "Could not find the passage. Check the saved excerpt.", unsupported: "This page does not support highlighting. Check the saved excerpt." };
  return fallback(status, messages[status]);
}

/** Open or reuse an explicitly requested historical URL without disturbing the active tab. */
const reopening = new Map<string, Promise<PageInfo>>();
async function reopenPage(identity: DocumentIdentity, windowId: number): Promise<PageInfo> {
  if (!pageUrl(identity.url) || !Number.isInteger(windowId) || windowId < 0) fail("page_invalid_message");
  const key = JSON.stringify([windowId, identity.url]);
  const inFlight = reopening.get(key);
  if (inFlight) return inFlight;
  const open = (async () => {
    const tabs = await chrome.tabs.query({ windowId });
    const matches = tabs.filter(tab => (tab.pendingUrl ?? tab.url) === identity.url);
    const tab = matches.find(tab => tab.id === identity.tabId) ?? matches[0] ??
      await chrome.tabs.create({ windowId, url: identity.url, active: false });
    if (tab.id === undefined) fail("page_unavailable");
    const deadline = Date.now() + 12_000;
    do {
      const current = await chrome.tabs.get(tab.id).catch(() => undefined);
      if (!current) fail("page_unavailable");
      if (current.pendingUrl && current.pendingUrl !== identity.url) fail("page_document_changed");
      if (current.status !== "loading" && current.url === identity.url) {
        const live = await identityFor(tab.id);
        if (live.url !== identity.url) fail("page_document_changed");
        return info(live);
      }
      if (current.status === "complete" && current.url && current.url !== identity.url) fail("page_document_changed");
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    return fail("page_loading");
  })();
  reopening.set(key,open);
  try { return await open; } finally { reopening.delete(key); }
}
/** Dispatch requests after initialization, projecting identities at the trust boundary. */
async function handle(message: Record<string, unknown>): Promise<unknown> {
  // Chrome requires sidePanel.open to run in the original settings click, before even a
  // resolved await. The side panel has already requested its state before enabling settings.
  if (!initialized) await ready;
  const expected = () => snapshotDocumentIdentity(message.identity as DocumentIdentity);
  switch (message.type) {
    case "get_panel_state": {
      const explicitOpen = validTabId(message.tabId) && Object.hasOwn(state.explicitOpenTabs, String(message.tabId));
      if (explicitOpen) { delete state.explicitOpenTabs[String(message.tabId)]; await save(); }
      return { sidebarMode, autoReadOnOpen, tabBindings: { ...state.tabBindings }, lastMeaningfulSessionId: state.lastMeaningfulSessionId,
        previousPage: state.previousPage && { ...state.previousPage }, explicitOpen };
    }
    case "set_auto_read_on_open": {
      if (typeof message.enabled !== "boolean") fail("page_invalid_message");
      await chrome.storage.local.set({ autoReadOnOpen: message.enabled });
      autoReadOnOpen = message.enabled;
      if (!autoReadOnOpen) {
        state.sendConsents = state.sendConsents.filter(entry => !entry.openedPages);
        for (const origin of new Set(Object.values(state.gestures).map(item => new URL(item.url).origin))) bumpPermission(origin);
        await save();
      }
      changed(); return;
    }
    case "bind_page_session": {
      if (!validSessionId(message.sessionId) || !Array.isArray(message.pages) || message.pages.length > 100) fail("page_invalid_message");
      for (const page of message.pages) {
        const key = page && pageBindingKey(page.tabId, page.url);
        if (key) setPageBinding(state, key, message.sessionId, message.temporary === true);
      }
      if (message.meaningful === true) state.lastMeaningfulSessionId = message.sessionId;
      await save(); changed(); return;
    }
    case "unbind_page": {
      if (typeof message.tabId !== "number" || typeof message.url !== "string") fail("page_invalid_message");
      const key = pageBindingKey(message.tabId, message.url);
      const owner = message.sharedSessionId;
      if (owner !== undefined && !validSessionId(owner)) fail("page_invalid_message");
      if (!key || !removePageBinding(state, key, owner)) return;
      await save(); changed();
      return;
    }
    case "set_meaningful_session": {
      if (!validSessionId(message.sessionId)) fail("page_invalid_message");
      state.lastMeaningfulSessionId = message.sessionId;
      await save(); return;
    }
    case "record_active_page": {
      if (typeof message.tabId !== "number" || typeof message.url !== "string" || (message.title !== undefined && typeof message.title !== "string")) fail("page_invalid_message");
      const page = trackedPage(message.tabId, message.url, message.title);
      if (page) {
        const current = state.currentTrackedPage;
        if (current && (page.tabId !== current.tabId || page.url !== current.url)) state.previousPage = current;
        state.currentTrackedPage = page;
        await save();
      }
      return { previousPage: state.previousPage && { ...state.previousPage } };
    }
    case "set_sidebar_mode": {
      const mode = message.mode;
      if (mode !== "global" && mode !== "per-page") fail("page_invalid_message");
      sidebarMode = mode;
      const updates = [chrome.storage.local.set({ sidebarMode: mode,
        ...(mode === "global" && validSessionId(message.sessionId) ? { activeSessionId: message.sessionId } : {}) })];
      if (mode === "global") {
        // Retiring a tab override can destroy the requesting document. Queue the
        // window open in this worker before yielding or waiting for its reply.
        for (const key of Object.keys(state.panelTabs)) {
          updates.push(chrome.sidePanel.setOptions({ tabId: Number(key), enabled: false }).catch(() => {}));
        }
        state.panelTabs = {};
        state.explicitOpenTabs = {};
        updates.push(applySidebarModeOptions());
        if (validTabId(message.windowId)) updates.push(chrome.sidePanel.open({ windowId: message.windowId }));
      } else {
        const tabId = message.activeTabId;
        if (validTabId(tabId)) {
          state.explicitOpenTabs[tabId] = Date.now();
          updates.push(enablePanelTab(tabId));
        }
        updates.push(applySidebarModeOptions());
        if (validTabId(tabId)) updates.push(chrome.sidePanel.open({ tabId }));
      }
      await Promise.all([...updates, save()]);
      changed(); return { sidebarMode };
    }
    case "current": return currentPage();
    case "list_tabs": {
      const windowId = Number(message.windowId);
      if (!Number.isInteger(windowId) || windowId < 0) fail("page_invalid_message");
      const tabs = await chrome.tabs.query({ windowId });
      tabs.sort((a,b) => Number(!!b.active)-Number(!!a.active) || (b.lastAccessed ?? 0)-(a.lastAccessed ?? 0));
      const pages = await Promise.all(tabs.filter(tab => tab.id !== undefined && pageUrl(tab.url)).map(async tab => {
        try { return await describePage(await identityFor(tab.id!, true)); } catch { return null; }
      }));
      return pages.filter(page => page !== null);
    }
    case "reopen_page": return reopenPage(expected(), Number(message.windowId));
    case "page": return info(expected());
    case "capture_selected":
    case "capture": {
      const disclosure = message.disclosure as CaptureDisclosure | undefined;
      if (message.type === "capture_selected" && !disclosure) fail("page_invalid_message");
      if (disclosure !== undefined && (!disclosure || typeof disclosure.recipient !== "string" || pageUrl(disclosure.recipient)?.origin !== disclosure.recipient ||
          !["fast", "think"].includes(disclosure.mode) || typeof disclosure.confirmed !== "boolean" ||
          typeof disclosure.rememberSite !== "boolean" ||
          (disclosure.openedPage !== undefined && typeof disclosure.openedPage !== "boolean"))) fail("page_invalid_message");
      return capture(expected(), "page", undefined, disclosure, message.type === "capture");
    }
    // Roll back newly added host access if navigation or validation defeats the grant.
    case "grant":
    case "grant_selected":
    case "grant_for_send": {
      const identity = expected();
      const key = String(identity.tabId);
      const origin = pageUrl(identity.url)?.origin;
      if (!origin) fail("page_unsupported");
      const addedHost = message.addedBrowserPermission === true;
      if (addedHost && !sites.includes(origin) && !state.temporaryOrigins.includes(origin)) state.temporaryOrigins.push(origin);
      let previousGrant: DocumentIdentity | undefined;
      let writing = false;
      try {
        const page = await info(identity);
        if (!page.browserPermission) fail("page_permission_denied");
        if (message.type === "grant_for_send") await assertActiveDocument(identity);
        previousGrant = state.grants[key];
        state.grants[key] = identity;
        writing = true;
        await save();
        writing = false;
        if (message.type === "grant") await finishPending(identity);
        changed(); return info(identity);
      } catch (error) {
        if (writing) {
          while (previousGrant && failedGrantWrites.has(previousGrant)) previousGrant = failedGrantWrites.get(previousGrant);
          failedGrantWrites.set(identity, previousGrant);
          // A navigation, revoke or newer grant may have already replaced this exact write.
          if (state.grants[key] === identity) {
            if (previousGrant) state.grants[key] = previousGrant;
            else delete state.grants[key];
          }
        }
        if (addedHost || writing) {
          await releaseUnusedOrigin(origin);
          await save().catch(() => {});
        }
        throw error;
      }
    }
    case "remember": {
      const identity = expected(); await assertIdentity(identity);
      const origin = pageUrl(identity.url)!.origin;
      if (!await chrome.permissions.contains({ origins: [permissionPattern(origin)] })) fail("page_permission_denied");
      if (!sites.includes(origin)) { sites.push(origin); await writeOrigins(SITE_KEY, sites, chrome.storage.local); }
      state.temporaryOrigins = state.temporaryOrigins.filter(item => item !== origin);
      await save(); await finishPending(identity); changed(); return info(identity);
    }
    case "sites": return [...sites];
    case "revoke": {
      const origin = message.origin;
      if (typeof origin !== "string" || pageUrl(origin)?.origin !== origin) fail("page_invalid_message");
      state.sendConsents = clearConsentForSite(state.sendConsents, origin);
      sites = sites.filter(item => item !== origin);
      bumpPermission(origin);
      for (const [key, grant] of Object.entries(state.grants)) if (pageUrl(grant.url)?.origin === origin) delete state.grants[key];
      for (const [key, gesture] of Object.entries(state.gestures)) if (pageUrl(gesture.url)?.origin === origin) delete state.gestures[key];
      if (pendingSelection && pageUrl(pendingSelection.identity.url)?.origin === origin) pendingSelection = undefined;
      state.temporaryOrigins = state.temporaryOrigins.filter(item => item !== origin);
      await writeOrigins(SITE_KEY, sites, chrome.storage.local); await save();
      if (!sites.some(item => permissionPattern(item) === permissionPattern(origin)) && !Object.values(state.grants).some(item => permissionPattern(pageUrl(item.url)!.origin) === permissionPattern(origin))) await chrome.permissions.remove({ origins: [permissionPattern(origin)] });
      changed(); return;
    }
    case "revoke_document": {
      const identity = expected(); await assertIdentity(identity);
      state.sendConsents = clearConsentForDocument(state.sendConsents, identity);
      bumpPermission(pageUrl(identity.url)!.origin);
      delete state.grants[String(identity.tabId)]; delete state.gestures[String(identity.tabId)];
      if (pendingSelection && sameDocument(pendingSelection.identity, identity)) pendingSelection = undefined;
      await save(); await releaseUnusedOrigin(pageUrl(identity.url)!.origin); changed(); return;
    }
    case "selections": {
      let pending: PageInfo | undefined;
      if (pendingSelection) {
        try { pending = await info(pendingSelection.identity); }
        catch { pendingSelection = undefined; selectionError = "page_document_changed"; }
      }
      return { items: structuredClone(state.selections), ...(pending ? { pending } : {}), ...(selectionError ? { error: selectionError } : {}) } satisfies SelectionInbox;
    }
    // Acknowledgment follows the UI's durable draft write, making retries non-destructive.
    case "ack_selections": {
      if (!Array.isArray(message.ids) || message.ids.length > 20 || message.ids.some(id => typeof id !== "string")) fail("page_invalid_message");
      state.selections = state.selections.filter(item => !(message.ids as string[]).includes(item.deliveryId)); await save(); return;
    }
    case "discard_selection": pendingSelection = undefined; selectionError = undefined; changed(); return;
    case "locate": return locate(message.material as MaterialSnapshot);
    default: fail("page_invalid_message");
  }
}

/** Install the trusted message boundary and browser events that keep grants current. */
export function installPageWorker(): void {
  const executionWorker = createExecutionWorker(chrome);
  chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
    if (!message || typeof message !== "object") return;
    const request = message as Record<string, unknown>;
    const execution = request.channel === "page2models.execution";
    if (!execution && request.channel !== "page2models.pages") return;
    if (!isTrustedPageSender(sender, chrome.runtime.id, chrome.runtime.getURL("index.html")) || request.version !== 1) {
      respond({ ok: false, error: "page_invalid_message" }); return;
    }
    const result = execution ? executionWorker.handle(request) : handle(request);
    void result.then(value => respond({ ok: true, value }), error => respond({ ok: false, error: execution ? executionErrorCode(error) : errorCode(error) }));
    // Keep the runtime response channel open while the asynchronous handler completes.
    return true;
  });
  sidebar.install();
  const navigation = (event: { tabId: number; frameId: number; url: string; documentId?: string }) => {
    if (event.frameId !== 0) return;
    // Catch A→B→A while the entry's first getFrame call is pending, even on a
    // newly awakened Worker. Only in-flight entry counters are tracked here.
    const entry = gestureNavigations.get(event.tabId);
    if (entry) entry.revision += 1;
    void ready.then(() => {
      if (tracked(event.tabId)) invalidate(event.tabId, event.url, event.documentId);
      else if (state.currentTrackedPage?.tabId === event.tabId) changed();
    });
  };
  chrome.webNavigation.onBeforeNavigate.addListener(navigation);
  chrome.webNavigation.onCommitted.addListener(navigation);
  chrome.webNavigation.onHistoryStateUpdated.addListener(navigation);
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(navigation);
  chrome.tabs.onRemoved.addListener(tabId => { void ready.then(async () => {
    const bindings = Object.keys(state.tabBindings).filter(key => key.startsWith(`${tabId}:`));
    if (!state.navigation[tabId] && !bindings.length && !state.panelTabs[tabId] && !Object.hasOwn(state.explicitOpenTabs, String(tabId)) &&
        state.currentTrackedPage?.tabId !== tabId && state.previousPage?.tabId !== tabId) return;
    if (state.navigation[tabId]) { invalidate(tabId); delete state.navigation[tabId]; }
    for (const key of bindings) { delete state.tabBindings[key]; delete state.previousBindings[key]; }
    delete state.explicitOpenTabs[tabId];
    delete state.panelTabs[tabId];
    if (state.currentTrackedPage?.tabId === tabId) delete state.currentTrackedPage;
    if (state.previousPage?.tabId === tabId) delete state.previousPage;
    await save(); changed();
  }).catch(() => {}); });
  chrome.tabs.onActivated.addListener(event => { sidebar.activation(event?.windowId, event?.tabId); changed(); });
  chrome.windows.onFocusChanged.addListener(() => { sidebar.activation(); changed(); });
  chrome.tabs.onUpdated.addListener((_id, change) => { if (change.status === "complete" || change.title) changed(); });
  function openPanel(tabId: number, windowId: number) {
    state.explicitOpenTabs[tabId] = Date.now();
    const open = (mode: SidebarMode) => {
      if (mode === "per-page") void enablePanelTab(tabId);
      void save().catch(() => {});
      return chrome.sidePanel.open(mode === "per-page" ? { tabId } : { windowId });
    };
    if (initialized) return open(sidebarMode);
    // A gesture can wake the worker before it knows the mode. Chrome propagates the
    // gesture into its storage callback, but not through an awaited initialization.
    return new Promise<void>((resolve, reject) => {
      chrome.storage.local.get("sidebarMode", settings => {
        if (chrome.runtime.lastError) { reject(new Error("page_bridge_unavailable")); return; }
        resolve(open(settings.sidebarMode === "global" ? "global" : "per-page"));
      });
    });
  }
  chrome.action.onClicked.addListener(tab => {
    if (tab.id === undefined) return;
    void openPanel(tab.id, tab.windowId).catch(() => {});
    const url = pageUrl(tab.url);
    if (url) void recordGesture(tab.id, url.href).then(changed).catch(() => {});
  });
  // Open the panel inside the browser gesture, before selection handling reaches an await.
  chrome.contextMenus.onClicked.addListener((event, tab) => {
    if (event.menuItemId !== MENU) return;
    if (tab?.id !== undefined) {
      void openPanel(tab.id, tab.windowId).then(() => chrome.runtime.sendMessage({ channel: "page2models.pages.focus" })).catch(() => {});
    }
    return selectionEntry(tab, event.selectionText, event.frameId ?? 0, event.pageUrl);
  });
  chrome.commands.onCommand.addListener((command, tab) => {
    if ((command !== "add-selection" && command !== "focus-composer") || tab?.id === undefined) return;
    const opened = openPanel(tab.id, tab.windowId);
    if (command === "focus-composer") {
      const url = pageUrl(tab.url);
      if (url) void recordGesture(tab.id, url.href).then(changed).catch(() => {});
      void opened.then(() => chrome.runtime.sendMessage({ channel: "page2models.pages.focus" })).catch(() => {});
    } else {
      void opened.then(() => chrome.runtime.sendMessage({ channel: "page2models.pages.focus" })).catch(() => {});
      void selectionEntry(tab);
    }
  });
  chrome.permissions.onRemoved.addListener(removed => {
    const revoke = () => {
      // A removed blanket grant does not revoke separately granted origins. Keep their
      // saved preferences; info() still verifies browser access before every capture.
      const explicitlyRemoved = (origin: string) => (removed.origins ?? []).some(pattern => pattern !== "https://*/*" && permissionPatternCovers(pattern, origin));
      const affected = (origin: string) => (removed.origins ?? []).some(pattern => permissionPatternCovers(pattern, origin));
      state.sendConsents = clearConsentForPermissions(state.sendConsents, removed.origins ?? []);
      const candidates = new Set([...permissionRevisions.keys(), ...sites, ...state.temporaryOrigins, ...Object.values(state.navigation).map(item => pageUrl(item.url)?.origin).filter((value): value is string => !!value), ...Object.values(state.grants).map(item => pageUrl(item.url)!.origin), ...Object.values(state.gestures).map(item => pageUrl(item.url)!.origin)]);
      // Invalidate synchronously before any storage/permissions awaits. A read
      // already in flight must fail even if a later click grants access again.
      for (const origin of candidates) if (affected(origin)) bumpPermission(origin);
      for (const [key, identity] of Object.entries(state.grants)) if (affected(pageUrl(identity.url)!.origin)) delete state.grants[key];
      for (const [key, identity] of Object.entries(state.gestures)) if (affected(pageUrl(identity.url)!.origin)) delete state.gestures[key];
      if (pendingSelection && affected(pageUrl(pendingSelection.identity.url)!.origin)) pendingSelection = undefined;
      sites = sites.filter(origin => !explicitlyRemoved(origin));
      state.temporaryOrigins = state.temporaryOrigins.filter(origin => !explicitlyRemoved(origin));
      void writeOrigins(SITE_KEY, sites, chrome.storage.local).then(() => save()).catch(() => {}); changed();
    };
    if (initialized) revoke(); else void ready.then(revoke).catch(() => {});
  });
  const createMenu = () => chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create({ id: MENU, title: "Quote in Page2Models", contexts: ["selection"], documentUrlPatterns: ["https://*/*", "http://*/*"] }, () => { void chrome.runtime.lastError; });
  });
  chrome.runtime.onInstalled.addListener(() => { createMenu(); void ready.then(applySidebarModeOptions).catch(() => {}); });
  // Startup resets document consent while retaining explicitly remembered sites.
  chrome.runtime.onStartup.addListener(() => { void ready.then(async () => {
    await applySidebarModeOptions();
    const temporary = [...state.temporaryOrigins];
    state = emptyState(); pendingSelection = undefined;
    for (const origin of temporary) if (!sites.some(site => permissionPattern(site) === permissionPattern(origin))) await chrome.permissions.remove({ origins: [permissionPattern(origin)] }).catch(() => false);
    await save(); createMenu();
  }).catch(() => {}); });
}
