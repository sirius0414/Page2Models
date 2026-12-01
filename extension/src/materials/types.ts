/** Material schemas, validation, and deterministic identities for captured source text. */
import type { AttachmentRef, SharedPage } from "./attachments";
import type { ReasoningEffort } from "../providers/reasoning";
import { ExecutionError } from "../execution/failure-codes";
import type { ExtractScope, OmittedRegions } from "../pages/extract";
export type { ExtractScope, OmittedRegions } from "../pages/extract";

/** Browser identity is distinct from both a URL and a captured content version. */
export interface DocumentIdentity {
  url: string;
  tabId: number;
  frameId: 0;
  documentId: string;
  navigationEpoch: number;
  documentKey: string;
}

/** Exact quote plus neighboring text and offsets used to relocate a captured selection. */
export interface TextAnchor {
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
  end: number;
}

/** Immutable source version with exact text, capture scope, and browser-document provenance. */
export interface MaterialSnapshot {
  id: string;
  materialId: string;
  kind: "page" | "selection";
  source: DocumentIdentity & { title: string };
  capturedAt: number;
  contentHash: string;
  text: string;
  scope: ExtractScope;
  anchor?: TextAnchor;
}

/** Unsent composer state; draft attachments are not yet part of sent conversation history. */
export interface DraftState {
  text: string;
  materials: MaterialSnapshot[];
  attachments?: AttachmentRef[];
  sharedPages?: SharedPage[];
  mode?: "fast" | "think";
  reasoningEffort?: ReasoningEffort;
}
/** Session-scoped storage wrapper around an immutable material version. */
export interface StoredMaterial extends MaterialSnapshot { sessionId: string }
/** Source metadata retained alongside material text for provenance and citation lookup. */
export interface SourceRecord {
  id: string;
  sessionId: string;
  materialVersionId: string;
  source: MaterialSnapshot["source"];
  capturedAt: number;
  contentHash: string;
  scope: MaterialSnapshot["scope"];
}
/** These are application-recorded read sources, never links invented by a model. */
export interface CitationRecord {
  id: string;
  sessionId: string;
  turnId: string;
  materialVersionId: string;
  sourceId: string;
  label: string;
  excerpt: string;
  anchor?: TextAnchor;
}

/** Stable validation code suitable for caller handling without echoing source content. */
export class MaterialError extends Error {
  constructor(public readonly code: string) { super(code); this.name = "MaterialError"; }
}

const validString = (value: unknown, max: number, empty = false): value is string =>
  typeof value === "string" && (empty || value.length > 0) && value.length <= max;
const natural = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

/** Normalize an HTTP(S) source URL while rejecting embedded credentials and other schemes. */
export function safeSourceUrl(value: unknown): string {
  if (!validString(value, 16_384)) throw new MaterialError("invalid_source_url");
  let url: URL;
  try { url = new URL(value); } catch { throw new MaterialError("invalid_source_url"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new MaterialError("invalid_source_url");
  return url.href;
}

/** Validate a top-frame browser identity and discard any incidental caller fields. */
export function snapshotDocumentIdentity(input: DocumentIdentity): DocumentIdentity {
  if (!input || !natural(input.tabId) || input.frameId !== 0 || !natural(input.navigationEpoch) ||
      !validString(input.documentId, 200) || !validString(input.documentKey, 16_384)) throw new MaterialError("invalid_document_identity");
  return { url: safeSourceUrl(input.url), tabId: input.tabId, frameId: 0,
    documentId: input.documentId, navigationEpoch: input.navigationEpoch, documentKey: input.documentKey };
}

/** Match navigation identity as well as URL so a stale capture cannot stand in for a new page. */
export function sameDocument(a: DocumentIdentity, b: DocumentIdentity): boolean {
  return a.url === b.url && a.tabId === b.tabId && a.frameId === b.frameId &&
    a.documentId === b.documentId && a.navigationEpoch === b.navigationEpoch && a.documentKey === b.documentKey;
}

const regionKinds = ["embedded", "collapsed", "virtualized"] as const;
/** An incomplete page is usable only when its capture records bounded omission counts. */
export function isAcceptableMaterialScope({ kind, scope }: MaterialSnapshot): boolean {
  const { omitted } = scope;
  if (omitted === undefined) return scope.complete;
  if (scope.complete || kind !== "page" || !omitted || typeof omitted !== "object" || Array.isArray(omitted)) return false;
  const counts = regionKinds.map(key => omitted[key]).filter(count => count !== undefined);
  return counts.length > 0 && counts.every(count => Number.isSafeInteger(count) && count >= 1 && count <= 100_000);
}

/** Validate and copy the closed material schema, including any selection anchor. */
export function snapshotMaterial(input: MaterialSnapshot): MaterialSnapshot {
  if (!input || !validString(input.id, 200) || !validString(input.materialId, 200) ||
      !["page", "selection"].includes(input.kind) || !validString(input.source?.title, 2000, true) ||
      !Number.isFinite(input.capturedAt) || input.capturedAt < 0 || !/^[a-f0-9]{64}$/.test(input.contentHash) ||
      !validString(input.text, 100_000) || !input.scope || !["main", "body", "selection"].includes(input.scope.kind) ||
      typeof input.scope.complete !== "boolean" || !validString(input.scope.description, 2000) ||
      (input.kind === "selection") !== (input.scope.kind === "selection")) throw new MaterialError("invalid_material");
  if (!isAcceptableMaterialScope(input)) throw new ExecutionError("material_scope_incomplete");
  // Project in fixed order so equal omissions produce the same immutable version ID.
  const omitted: OmittedRegions = {};
  for (const key of regionKinds) {
    const count = input.scope.omitted?.[key];
    if (count !== undefined) omitted[key] = count;
  }
  const snapshot: MaterialSnapshot = {
    id: input.id, materialId: input.materialId, kind: input.kind,
    source: { ...snapshotDocumentIdentity(input.source), title: input.source.title },
    capturedAt: input.capturedAt, contentHash: input.contentHash, text: input.text,
    scope: { kind: input.scope.kind, complete: input.scope.complete, description: input.scope.description,
      ...(input.scope.omitted ? { omitted } : {}) },
  };
  if (input.anchor !== undefined) {
    const anchor = input.anchor;
    if (!anchor || !validString(anchor.exact, 100_000) || !validString(anchor.prefix, 1000, true) ||
        !validString(anchor.suffix, 1000, true) || !natural(anchor.start) || !natural(anchor.end) || anchor.end < anchor.start ||
        !input.text.includes(anchor.exact)) throw new MaterialError("invalid_material_anchor");
    snapshot.anchor = { exact: anchor.exact, prefix: anchor.prefix, suffix: anchor.suffix, start: anchor.start, end: anchor.end };
  }
  return snapshot;
}

/** Bound attachment count and aggregate storage size, and reject duplicate version IDs. */
export function snapshotMaterials(input: MaterialSnapshot[] = []): MaterialSnapshot[] {
  if (!Array.isArray(input) || input.length > 100) throw new MaterialError("invalid_materials");
  const values = input.map(snapshotMaterial);
  if (values.reduce((sum, item) => sum + item.text.length, 0) > 1_000_000) throw new MaterialError("material_storage_budget_exceeded");
  if (new Set(values.map(value => value.id)).size !== values.length) throw new MaterialError("duplicate_material_version");
  return values;
}

/** Hash exact UTF-8 text, preserving whitespace and Unicode differences in source versions. */
export async function hashText(text: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), value => value.toString(16).padStart(2, "0")).join("");
}

/** Derive a stable material identity and a content/metadata version independent of capture time. */
export async function createMaterialSnapshot(input: Omit<MaterialSnapshot, "id" | "materialId" | "contentHash"> & { materialId?: string }): Promise<MaterialSnapshot> {
  const source = { ...snapshotDocumentIdentity(input.source), title: input.source.title };
  const materialId = input.materialId ?? `material:${await hashText(JSON.stringify([source.url, source.documentKey, input.kind]))}`;
  const contentHash = await hashText(input.text);
  // First-capture timestamp is intentionally not version identity. The immutable
  // stored snapshot is reused when the same browser document and content recur.
  const projected = snapshotMaterial({ ...input, source, materialId, contentHash, id: "pending" });
  const { id: _id, capturedAt: _capturedAt, ...version } = projected;
  return { ...projected, id: `version:${await hashText(JSON.stringify(version))}` };
}

/** Compare validated versions while allowing repeated captures to have different timestamps. */
export function sameMaterialVersion(a: MaterialSnapshot, b: MaterialSnapshot): boolean {
  const { capturedAt: _a, ...first } = snapshotMaterial(a);
  const { capturedAt: _b, ...second } = snapshotMaterial(b);
  return JSON.stringify(first) === JSON.stringify(second);
}

/** An explicit page list freezes exactly the selected documents, including an empty selection. */
export function snapshotPageIdentities(pages: DocumentIdentity[]): DocumentIdentity[] {
  if (!Array.isArray(pages) || pages.length > 100) throw new MaterialError("invalid_document_identity");
  const values = pages.map(snapshotDocumentIdentity);
  if (values.some((page, index) => values.slice(0, index).some(other => sameDocument(page, other)))) {
    throw new MaterialError("invalid_document_identity");
  }
  return values;
}

export function matchesPageSelection(materials: MaterialSnapshot[], pageIdentities?: DocumentIdentity[], legacyPage?: DocumentIdentity): boolean {
  const pages = materials.filter(item => item.kind === "page");
  if (!pageIdentities) return !legacyPage || pages.every(page => sameDocument(page.source, legacyPage));
  return pages.length === pageIdentities.length && pageIdentities.every(identity => pages.some(page => sameDocument(identity, page.source)));
}
