// Isolated UI fixture only. No Chrome permissions, tabs, DOM or network are read.
import { ExecutionError } from "../../src/execution/types";
import { createMaterialSnapshot, sameDocument, snapshotMaterial, type DocumentIdentity, type MaterialSnapshot } from "../../src/materials/types";
import type { PageInfo } from "../../src/pages/policy";
import type { SelectionInbox, SourceLocationResult } from "../../src/pages/bridge";
export type { PageInfo } from "../../src/pages/policy";
export type { SelectionInbox, SourceLocationResult } from "../../src/pages/bridge";

type PageKey = "A" | "B" | "C";
type SyntheticPage = { identity: DocumentIdentity; title: string; content: string; public: boolean; browserPermission: boolean; closed: boolean };
type NavigateOptions = { public?: boolean; tabId?: number };
const listeners = new Set<() => void>();
const sites = new Set<string>();
const grants = new Map<number, DocumentIdentity>();
let selections: SelectionInbox["items"] = [];
let pending: { identity: DocumentIdentity; text: string } | undefined;
let inboxError: string | undefined;
let active: PageKey = "A";
let epoch = 1;
const newIdentity = (url: string, tabId: number): DocumentIdentity => ({
  url, tabId, frameId: 0, documentId: `synthetic-${crypto.randomUUID()}`, navigationEpoch: epoch++, documentKey: url,
});
const pages: Record<PageKey, SyntheticPage> = {
  A: { identity: newIdentity("https://docs.fixture.test/a", 101), title: "合成文档 A · 函数", content: "SYNTHETIC_DOCUMENT_A\n\nfunction greet(name) {\n    return `Hello ${name}`;\n}\n\nFunctions accept arguments and return values.", public: true, browserPermission: true, closed: false },
  B: { identity: newIdentity("https://private.fixture.test/b", 102), title: "合成私有文档 B · 授权", content: "SYNTHETIC_PRIVATE_DOCUMENT_B\n\nPrivate fixture content is readable only after document consent.", public: false, browserPermission: true, closed: false },
  C: { identity: newIdentity("https://docs.fixture.test/c", 103), title: "合成文档 C · 类型", content: "SYNTHETIC_DOCUMENT_C\n\ntype Name = string;\nfunction describe(name: Name): string {\n    return name;\n}\n\nA type annotates an argument.", public: true, browserPermission: true, closed: false },
};
const emit = () => { for (const listener of listeners) listener(); };
function find(identity: DocumentIdentity): SyntheticPage {
  const page = Object.values(pages).find(item => item.identity.tabId === identity.tabId && !item.closed);
  if (!page || !sameDocument(page.identity, identity)) throw new ExecutionError("page_document_changed");
  return page;
}
function info(page: SyntheticPage): PageInfo {
  const origin = new URL(page.identity.url).origin;
  const grant = grants.get(page.identity.tabId);
  return { identity: structuredClone(page.identity), title: page.title, origin, browserPermission: page.browserPermission,
    permission: sites.has(origin) && page.browserPermission ? "site" : grant && sameDocument(grant, page.identity) ? "document" : page.public ? "public" : "required" };
}
function readable(identity: DocumentIdentity): SyntheticPage {
  const page = find(identity); const value = info(page);
  if (value.permission === "required") throw new ExecutionError("page_permission_required");
  if (!value.browserPermission) throw new ExecutionError("page_permission_revoked");
  return page;
}
function event(type: string, page?: SyntheticPage, status?: string) {
  fixture.events.push({ type, ...(page ? { url: page.identity.url } : {}), ...(status ? { status } : {}) });
}
async function capture(identity: DocumentIdentity, kind: "page" | "selection", selection?: string): Promise<MaterialSnapshot> {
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
    scope: { kind: kind === "selection" ? "selection" : "main", complete: true, description: kind === "selection" ? "合成页面中的选区" : "合成页面的可见主内容（离线 fixture）" },
    ...(kind === "selection" ? { anchor: { exact: text, prefix: page.content.slice(Math.max(0, start - 64), start), suffix: page.content.slice(start + text.length, start + text.length + 64), start, end: start + text.length } } : {}),
  });
  readable(identity);
  fixture.captures.push({ kind, url: identity.url, documentId: identity.documentId, text });
  event("capture", page, kind);
  return snapshot;
}
async function enqueue(identity: DocumentIdentity, text: string) {
  const material = await capture(identity, "selection", text);
  selections.push({ deliveryId: crypto.randomUUID(), material });
  emit();
}
async function resolvePending(identity: DocumentIdentity) {
  if (!pending || !sameDocument(pending.identity, identity)) return;
  const value = pending; pending = undefined;
  await enqueue(identity, value.text);
}

const fixture = {
  evidence: "offline_synthetic_pages_not_real_extension_permissions_or_document_capture" as const,
  nextPermission: "allow" as "allow" | "deny",
  nextCaptureError: undefined as string | undefined,
  nextLocateStatus: undefined as SourceLocationResult["status"] | undefined,
  events: [] as { type: string; url?: string; status?: string }[],
  captures: [] as { kind: "page" | "selection"; url: string; documentId: string; text: string }[],
  locations: [] as { url: string; status: SourceLocationResult["status"] }[],
  get currentPage() { return pages[active].closed ? null : info(pages[active]); },
  get pages() { return structuredClone(pages); },
  get pendingSelection() { return pending ? { identity: structuredClone(pending.identity) } : null; },
  usePage(key: PageKey) { active = key; event("activate", pages[key]); emit(); },
  navigate(url: string, title: string, content: string, options: NavigateOptions = {}) {
    const page = pages[active];
    grants.delete(page.identity.tabId);
    if (pending && pending.identity.tabId === page.identity.tabId) { pending = undefined; inboxError = "page_document_changed"; }
    page.identity = newIdentity(url, options.tabId ?? page.identity.tabId);
    page.title = title; page.content = content; page.public = options.public ?? false;
    page.browserPermission = sites.has(new URL(url).origin); page.closed = false;
    event("navigate", page); emit();
  },
  async requestSelection(text: string, key: PageKey = active) {
    const page = pages[key]; if (page.closed) throw new ExecutionError("page_unavailable");
    // A synthetic gesture grants browser access, exactly as a test input, never a
    // real browser permission. Unknown/private documents still need product consent.
    page.browserPermission = true;
    if (info(page).permission === "required") {
      pending = { identity: structuredClone(page.identity), text }; inboxError = undefined;
      event("selection_pending", page); emit(); return;
    }
    await enqueue(structuredClone(page.identity), text);
  },
  async appendAuthorizedSelection(text: string, key: PageKey = active) { await enqueue(structuredClone(pages[key].identity), text); },
  setContent(text: string, key: PageKey = active) { pages[key].content = text; event("edit", pages[key]); emit(); },
  closePage(key: PageKey = active) {
    const page = pages[key]; page.closed = true; grants.delete(page.identity.tabId);
    if (pending?.identity.tabId === page.identity.tabId) pending = undefined;
    event("close", page); emit();
  },
  revokeBrowserPermission(origin = new URL(pages[active].identity.url).origin) {
    sites.delete(origin);
    for (const page of Object.values(pages)) if (new URL(page.identity.url).origin === origin) { page.browserPermission = false; grants.delete(page.identity.tabId); }
    if (pending && new URL(pending.identity.url).origin === origin) pending = undefined;
    event("browser_permission_revoked", undefined, origin); emit();
  },
};
declare global { interface Window { __page2modelsPagesFixture: typeof fixture } }
window.__page2modelsPagesFixture = fixture;

export async function getCurrentPage(): Promise<PageInfo | null> { return fixture.currentPage; }
export async function getPage(identity: DocumentIdentity): Promise<PageInfo> { return info(find(identity)); }
export async function capturePage(identity: DocumentIdentity): Promise<MaterialSnapshot> { return capture(identity, "page"); }
export async function grantCurrentDocument(page: PageInfo): Promise<PageInfo> {
  const current = find(page.identity);
  const decision = fixture.nextPermission; fixture.nextPermission = "allow";
  if (decision === "deny") { pending = undefined; event("consent", current, "denied"); emit(); throw new ExecutionError("page_permission_denied"); }
  current.browserPermission = true; grants.set(page.identity.tabId, structuredClone(page.identity));
  await resolvePending(page.identity); event("consent", current, "document"); emit(); return info(current);
}
export async function rememberSite(page: PageInfo): Promise<PageInfo> {
  const result = await grantCurrentDocument(page);
  sites.add(result.origin); event("consent", find(page.identity), "site"); emit(); return info(find(page.identity));
}
export async function listSites(): Promise<string[]> { return [...sites]; }
export async function revokeSite(origin: string): Promise<void> { fixture.revokeBrowserPermission(origin); }
export async function revokeDocument(identity: DocumentIdentity): Promise<void> {
  const page = find(identity); grants.delete(identity.tabId); page.browserPermission = sites.has(new URL(identity.url).origin);
  if (pending && sameDocument(pending.identity, identity)) pending = undefined;
  event("document_permission_revoked", page); emit();
}
export async function peekSelections(): Promise<SelectionInbox> {
  return { items: structuredClone(selections), ...(pending ? { pending: info(find(pending.identity)) } : {}), ...(inboxError ? { error: inboxError } : {}) };
}
export const drainSelections = peekSelections;
export async function acknowledgeSelections(ids: string[]): Promise<void> { selections = selections.filter(item => !ids.includes(item.deliveryId)); }
export async function discardPendingSelection(): Promise<void> { pending = undefined; inboxError = undefined; event("selection_discarded"); emit(); }
export function subscribePageChanges(callback: () => void): () => void { listeners.add(callback); return () => { listeners.delete(callback); }; }

export async function returnToSource(raw: MaterialSnapshot): Promise<SourceLocationResult> {
  const material = snapshotMaterial(raw);
  const page = Object.values(pages).find(value => value.identity.tabId === material.source.tabId && !value.closed);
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
    located: "离线模拟：已返回来源并唯一匹配原文。", changed: "原文已变化，未高亮。请查看保存摘录。",
    ambiguous: "原文有多个匹配位置，未猜测高亮。请查看保存摘录。", not_found: "未找到原文，未猜测高亮。请查看保存摘录。",
    opened: "离线模拟：原标签已关闭，仅打开保存链接，尚未定位。", unsupported: "该页面不支持定位。请查看保存摘录。",
    permission_required: "来源授权已失效，请重新授权；保存摘录仍可查看。",
  };
  return { status, message: messages[status] };
}
