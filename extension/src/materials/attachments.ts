import { MaterialError, snapshotDocumentIdentity, type DocumentIdentity } from "./types";

export interface SharedPage {
  identity: DocumentIdentity;
  title: string;
  snapshotId?: string;
  /** Include this page as context while preserving its own conversation binding. */
  referenceOnly?: true;
}

export interface AttachmentRef {
  id: string;
  name: string;
  mimeType: string;
  kind: "image" | "pdf" | "text";
  size: number;
  contentHash: string;
  capturedAt: number;
  source?: DocumentIdentity & { title: string };
}

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_REQUEST_ATTACHMENT_BYTES = 16 * 1024 * 1024;
const imageTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
};
const textExtensions = [
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "xml", "yaml", "yml", "toml", "ini", "log",
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "css", "scss", "less", "html", "htm", "vue", "svelte",
  "py", "rb", "php", "sh", "bash", "zsh", "go", "rs", "java", "kt", "kts", "swift", "c", "h",
  "cpp", "hpp", "cc", "cs", "scala", "sql", "r", "lua", "dart", "diff", "patch",
];
const textMime: Record<string, string> = { csv: "text/csv", tsv: "text/tab-separated-values", md: "text/markdown", markdown: "text/markdown" };
export const ATTACHMENT_ACCEPT = [...Object.keys(imageTypes), "pdf", ...textExtensions].map(extension => "." + extension).join(",");

export function snapshotSharedPages(pages: SharedPage[]): SharedPage[] {
  if (!Array.isArray(pages) || pages.length > 100) throw new MaterialError("invalid_shared_pages");
  return pages.map(page => {
    if (!page || typeof page.title !== "string" || page.title.length > 2000 ||
        page.snapshotId !== undefined && (typeof page.snapshotId !== "string" || !page.snapshotId || page.snapshotId.length > 200)) {
      throw new MaterialError("invalid_shared_pages");
    }
    return { identity: snapshotDocumentIdentity(page.identity), title: page.title, ...(page.referenceOnly === true ? { referenceOnly: true } : {}), ...(page.snapshotId ? { snapshotId: page.snapshotId } : {}) };
  });
}

function fileFormat(name: string): Pick<AttachmentRef, "kind" | "mimeType"> {
  const extension = name.toLowerCase().split(".").at(-1) ?? "";
  if (Object.hasOwn(imageTypes, extension)) return { kind: "image", mimeType: imageTypes[extension] };
  if (extension === "pdf") return { kind: "pdf", mimeType: "application/pdf" };
  if (textExtensions.includes(extension)) return { kind: "text", mimeType: textMime[extension] ?? "text/plain" };
  throw new MaterialError("attachment_type_unsupported");
}

export function snapshotAttachment(ref: AttachmentRef): AttachmentRef {
  if (!ref || typeof ref.id !== "string" || !ref.id || ref.id.length > 200 ||
      typeof ref.name !== "string" || !ref.name.trim() || ref.name.length > 255 || /[\x00-\x1f\/\\]/.test(ref.name) ||
      !/^[a-f0-9]{64}$/.test(ref.contentHash) || !Number.isFinite(ref.capturedAt) || ref.capturedAt < 0 || !Number.isSafeInteger(ref.size) || ref.size <= 0 || ref.size > MAX_ATTACHMENT_BYTES) {
    throw new MaterialError("invalid_attachment");
  }
  const format = fileFormat(ref.name);
  if (format.kind !== ref.kind || format.mimeType !== ref.mimeType) throw new MaterialError("invalid_attachment");
  let source: AttachmentRef["source"];
  if (ref.source) {
    const [page] = snapshotSharedPages([{ identity: ref.source, title: ref.source.title }]);
    source = { ...page.identity, title: page.title };
  }
  return { id: ref.id, name: ref.name, ...format, size: ref.size, contentHash: ref.contentHash, capturedAt: ref.capturedAt, ...(source ? { source } : {}) };
}

export function snapshotAttachments(items: AttachmentRef[] = []): AttachmentRef[] {
  if (!Array.isArray(items) || items.length > 100) throw new MaterialError("invalid_attachment");
  const refs = items.map(snapshotAttachment);
  if (new Set(refs.map(item => item.id)).size !== refs.length) throw new MaterialError("invalid_attachment");
  if (refs.reduce((sum, item) => sum + item.size, 0) > MAX_REQUEST_ATTACHMENT_BYTES) throw new MaterialError("attachment_budget_exceeded");
  return refs;
}

function encodeBytes(bytes: Uint8Array): string {
  let value = "";
  for (let index = 0; index < bytes.length; index += 8192) {
    value += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return btoa(value);
}

export function attachmentText(dataUrl: string): string {
  const binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < bytes.length; index++) bytes[index] = binary.charCodeAt(index);
  return decodeText(bytes);
}

function decodeText(bytes: Uint8Array<ArrayBuffer>): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.includes("\0")) return text;
  } catch { /* Report invalid input without echoing its contents. */ }
  throw new MaterialError("attachment_text_encoding");
}

function matchesSignature(mimeType: string, bytes: Uint8Array): boolean {
  const start = String.fromCharCode(...bytes.subarray(0, 12));
  switch (mimeType) {
    case "image/png": return start.startsWith("\x89PNG\r\n\x1a\n");
    case "image/jpeg": return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    case "image/gif": return start.startsWith("GIF87a") || start.startsWith("GIF89a");
    case "image/webp": return start.startsWith("RIFF") && start.slice(8) === "WEBP";
    case "application/pdf": return start.startsWith("%PDF-");
    default: return false;
  }
}

/** Only the file chooser or a local capture supplies bytes. Provider calls use the immutable, sealed copy. */
export async function readAttachmentFile(file: File, page?: SharedPage): Promise<{ ref: AttachmentRef; dataUrl: string }> {
  if (!file || typeof file.name !== "string" || !file.name.trim()) throw new MaterialError("invalid_attachment");
  const format = fileFormat(file.name);
  if (!file.size || file.size > MAX_ATTACHMENT_BYTES) throw new MaterialError("attachment_size_invalid");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== file.size) throw new MaterialError("invalid_attachment");
  if (format.kind === "text") decodeText(bytes);
  else if (!matchesSignature(format.mimeType, bytes)) throw new MaterialError("attachment_type_unsupported");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const contentHash = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  const ref = snapshotAttachment({ id: crypto.randomUUID(), name: file.name, ...format, size: bytes.length, contentHash, capturedAt: Date.now(),
    ...(page ? { source: { ...page.identity, title: page.title } } : {}) });
  return { ref, dataUrl: "data:" + ref.mimeType + ";base64," + encodeBytes(bytes) };
}
