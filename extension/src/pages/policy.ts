/** Shared URL, document identity, and sender rules for browser page access. */
import type { SendConsentState } from "./send-consent";
import type { DocumentIdentity } from "../materials/types";

/** Product authorization is separate from Chrome's host or activeTab permission. */
export type PagePermission = "public" | "document" | "site" | "required";
/** Metadata safe to inspect before any page body is read. */
export interface PageInfo {
  identity: DocumentIdentity;
  title: string;
  origin: string;
  permission: PagePermission;
  browserPermission: boolean;
  /** The user invoked the extension on this exact document with automatic reading enabled. */
  autoRead?: boolean;
  cachedIconUrl?: string;
  tabActive?: boolean;
  sendConsents?: SendConsentState;
}

/** Only our fixed SIWC redirect route, not arbitrary loopback documents. */
export function isSiwcCallbackUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.pathname === "/auth/callback";
  } catch { return false; }
}

/** Accept ordinary HTTP(S) documents, excluding credentials and the OAuth callback. */
export function pageUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 8192 || isSiwcCallbackUrl(value)) return null;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

/** Product authorization uses the complete route, including query and fragment. */
export function documentKey(url: string): string { return pageUrl(url)?.href ?? ""; }
/** Include the navigation epoch so leaving and returning to one URL invalidates access. */
export function sameDocument(a: DocumentIdentity, b: DocumentIdentity): boolean {
  return a.tabId === b.tabId && a.frameId === b.frameId && a.documentId === b.documentId &&
    a.navigationEpoch === b.navigationEpoch && a.documentKey === b.documentKey && a.url === b.url;
}
/** Convert an exact product origin into Chrome's broader host match pattern. */
export function permissionPattern(origin: string): string {
  const url = pageUrl(origin);
  if (!url || url.origin !== origin) throw new Error("invalid_page_origin");
  // Chrome match patterns do not constrain ports. Product policy still compares exact origin.
  return `${url.protocol}//${url.hostname}/*`;
}

/** Deliberately small, path-specific public documentation catalog, never inferred from DOM. */
export function isKnownPublicDocument(value: string): boolean {
  const url = pageUrl(value);
  if (!url || url.protocol !== "https:" || url.search || url.port) return false;
  const paths: Record<string, RegExp> = {
    "developer.mozilla.org": /^\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?docs\//,
    "developer.chrome.com": /^\/docs\//,
    "www.typescriptlang.org": /^\/docs\//,
    "react.dev": /^\/(?:learn|reference)(?:\/|$)/,
    "docs.python.org": /^\/\d+(?:\.\d+)?\//,
  };
  return paths[url.hostname]?.test(url.pathname) ?? false;
}

/** No page or content script can invoke trusted extension capabilities. */
export function isTrustedPageSender(sender: chrome.runtime.MessageSender, extensionId: string, uiUrl: string): boolean {
  return sender.id === extensionId && sender.url === uiUrl && (!sender.tab || sender.tab.url === uiUrl) &&
    (sender.frameId === undefined || sender.frameId === 0) &&
    (sender.origin === undefined || sender.origin === `chrome-extension://${extensionId}`);
}

/** Match only the browser permission patterns reported by permissions.onRemoved. */
export function permissionPatternCovers(pattern: string, origin: string): boolean {
  const url = pageUrl(origin);
  if (!url) return false;
  if (pattern === "<all_urls>") return true;
  const match = /^(\*|https?|file):\/\/([^/]+)\//.exec(pattern);
  if (!match || (match[1] !== "*" && `${match[1]}:` !== url.protocol)) return false;
  const host = match[2];
  return host === "*" || host === url.hostname || (host.startsWith("*.") && (url.hostname === host.slice(2) || url.hostname.endsWith(host.slice(1))));
}

/** Extension-local Chrome cache. No request is sent to the website or an icon service. */
export function cachedFavicon(api: typeof chrome.runtime, page: string): string {
  const resource = new URL(api.getURL("_favicon/"));
  resource.searchParams.set("pageUrl",page);
  resource.searchParams.set("size","32");
  return resource.href;
}
