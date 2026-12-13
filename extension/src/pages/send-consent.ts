import { sameDocument, snapshotDocumentIdentity, type DocumentIdentity } from "../materials/types";
import type { TurnMode } from "../execution/types";
import { permissionPatternCovers, type PageInfo } from "./policy";

/** The worker keeps these entries alongside its document grants in trusted session storage. */
export type SendConsent = {
  recipient: string;
  thinkConsented: boolean;
} & (
  | { origin: string; document?: DocumentIdentity; openedPages?: never }
  | { openedPages: true; origin?: never; document?: never }
);
export type SendConsentState = readonly SendConsent[];

export function isOpenedPage(page: PageInfo): boolean {
  return !!page.autoRead && !!page.tabActive && page.browserPermission && page.permission !== "required";
}

export function consentsForPage(state: SendConsentState, page: PageInfo) {
  return state.filter(entry => entry.openedPages ? isOpenedPage(page) : entry.origin === page.origin && (entry.document
    ? sameDocument(entry.document, page.identity) : page.permission === "site"));
}

export function hasSendConsent(state: SendConsentState, page: PageInfo, recipient: string, mode: TurnMode, allowOpenedPages = false): boolean {
  return page.browserPermission && page.permission !== "required" && consentsForPage(state, page)
    .some(entry => (!entry.openedPages || allowOpenedPages) && entry.recipient === recipient && (mode === "fast" || entry.thinkConsented));
}

export function recordSendConsent(state: SendConsentState, page: PageInfo, recipient: string, mode: TurnMode, rememberOpenedPages = false): SendConsent[] {
  const document = page.permission === "site" ? undefined : snapshotDocumentIdentity(page.identity);
  const matches = (entry: SendConsent) => entry.origin === page.origin && entry.recipient === recipient &&
    (document ? !!entry.document && sameDocument(entry.document, document) : !entry.document);
  const next: SendConsent[] = [...state.filter(entry => !matches(entry)), {
    origin: page.origin, ...(document && { document }), recipient,
    thinkConsented: mode === "think" || state.some(entry => matches(entry) && entry.thinkConsented),
  }];
  if (!rememberOpenedPages || !isOpenedPage(page)) return next;
  // A previous document or site approval for Think must never extend to other pages.
  const previous = state.find(entry => entry.openedPages && entry.recipient === recipient);
  return [...next.filter(entry => entry !== previous), {
    openedPages: true, recipient, thinkConsented: mode === "think" || !!previous?.thinkConsented,
  }];
}

export function clearConsentForDocument(state: SendConsentState, identity: DocumentIdentity) {
  return state.filter(entry => !entry.document || !sameDocument(entry.document, identity));
}

export function clearConsentForSite(state: SendConsentState, origin: string) {
  return state.filter(entry => entry.origin !== origin);
}

export function clearConsentForPermissions(state: SendConsentState, removed: string[]) {
  return state.filter(entry => !removed.some(pattern =>
    (!entry.openedPages && permissionPatternCovers(pattern, entry.origin)) || permissionPatternCovers(pattern, entry.recipient)));
}

/** Capture checks remembered consent again in the worker before returning page text. */
export interface CaptureDisclosure {
  recipient: string;
  mode: TurnMode;
  confirmed: boolean;
  rememberSite: boolean;
  /** Only a single active document explicitly opened by the user can use this scope. */
  openedPage?: boolean;
}
