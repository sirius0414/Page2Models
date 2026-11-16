/** Browser identity is distinct from both a URL and a captured content version. */
export interface DocumentIdentity {
  url: string;
  tabId: number;
  frameId: 0;
  documentId: string;
  navigationEpoch: number;
  documentKey: string;
}

export interface TextAnchor {
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
  end: number;
}

export interface MaterialSnapshot {
  id: string;
  materialId: string;
  kind: "page" | "selection";
  source: DocumentIdentity & { title: string };
  capturedAt: number;
  contentHash: string;
  text: string;
  scope: { kind: "main" | "body" | "selection"; complete: boolean; description: string };
  anchor?: TextAnchor;
}

export interface DraftState { text: string; materials: MaterialSnapshot[]; mode?: "fast" | "think" }
export interface StoredMaterial extends MaterialSnapshot { sessionId: string }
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

export class MaterialError extends Error {
  constructor(public readonly code: string) { super(code); this.name = "MaterialError"; }
}

const validString = (value: unknown, max: number, empty = false): value is string =>
  typeof value === "string" && (empty || value.length > 0) && value.length <= max;
const natural = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

export function safeSourceUrl(value: unknown): string {
  if (!validString(value, 16_384)) throw new MaterialError("invalid_source_url");
  let url: URL;
  try { url = new URL(value); } catch { throw new MaterialError("invalid_source_url"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new MaterialError("invalid_source_url");
  return url.href;
}

export function snapshotDocumentIdentity(input: DocumentIdentity): DocumentIdentity {
  if (!input || !natural(input.tabId) || input.frameId !== 0 || !natural(input.navigationEpoch) ||
      !validString(input.documentId, 200) || !validString(input.documentKey, 16_384)) throw new MaterialError("invalid_document_identity");
  return { url: safeSourceUrl(input.url), tabId: input.tabId, frameId: 0,
    documentId: input.documentId, navigationEpoch: input.navigationEpoch, documentKey: input.documentKey };
}

export function sameDocument(a: DocumentIdentity, b: DocumentIdentity): boolean {
  return a.url === b.url && a.tabId === b.tabId && a.frameId === b.frameId &&
    a.documentId === b.documentId && a.navigationEpoch === b.navigationEpoch && a.documentKey === b.documentKey;
}

export function snapshotMaterial(input: MaterialSnapshot): MaterialSnapshot {
  if (!input || !validString(input.id, 200) || !validString(input.materialId, 200) ||
      !["page", "selection"].includes(input.kind) || !validString(input.source?.title, 2000, true) ||
      !Number.isFinite(input.capturedAt) || input.capturedAt < 0 || !/^[a-f0-9]{64}$/.test(input.contentHash) ||
      !validString(input.text, 100_000) || !input.scope || !["main", "body", "selection"].includes(input.scope.kind) ||
      typeof input.scope.complete !== "boolean" || !validString(input.scope.description, 2000) ||
      (input.kind === "selection") !== (input.scope.kind === "selection")) throw new MaterialError("invalid_material");
  const snapshot: MaterialSnapshot = {
    id: input.id, materialId: input.materialId, kind: input.kind,
    source: { ...snapshotDocumentIdentity(input.source), title: input.source.title },
    capturedAt: input.capturedAt, contentHash: input.contentHash, text: input.text,
    scope: { kind: input.scope.kind, complete: input.scope.complete, description: input.scope.description },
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

export function snapshotMaterials(input: MaterialSnapshot[] = []): MaterialSnapshot[] {
  if (!Array.isArray(input) || input.length > 100) throw new MaterialError("invalid_materials");
  const values = input.map(snapshotMaterial);
  if (values.reduce((sum, item) => sum + item.text.length, 0) > 1_000_000) throw new MaterialError("material_storage_budget_exceeded");
  if (new Set(values.map(value => value.id)).size !== values.length) throw new MaterialError("duplicate_material_version");
  return values;
}

export async function hashText(text: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), value => value.toString(16).padStart(2, "0")).join("");
}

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

export function sameMaterialVersion(a: MaterialSnapshot, b: MaterialSnapshot): boolean {
  const { capturedAt: _a, ...first } = snapshotMaterial(a);
  const { capturedAt: _b, ...second } = snapshotMaterial(b);
  return JSON.stringify(first) === JSON.stringify(second);
}
