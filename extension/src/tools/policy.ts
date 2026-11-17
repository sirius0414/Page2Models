/** Screen public-search inputs and source URLs before they leave the extension. */
import { ToolError } from "./errors";

const sensitive = /(?:bearer\s+\S+|\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_][\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|(?:password|passwd|secret|token|api[_-]?key|authorization|signature|credential|session[_-]?id)\s*[:=]\s*\S+|-----BEGIN [\w ]*PRIVATE KEY-----)/i;

/** Normalize common obfuscation while bounding percent-decoding work. */
function screeningText(value: string): string {
  let result = value.normalize("NFKC").replace(/[\u200b-\u200d\ufeff]/g, "");
  for (let index = 0; index < 2; index++) {
    try { const decoded = decodeURIComponent(result); if (decoded === result) break; result = decoded; }
    catch { break; }
  }
  return result;
}

/** URL checks are defense in depth, not DNS/IP pinning. Redirects remain disabled. */
export function publicSourceUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 8192) throw new ToolError("source_url_restricted");
  let url: URL;
  try { url = new URL(value); } catch { throw new ToolError("source_url_restricted"); }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443" ||
      !host.includes(".") || host.split(".").some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label)) || /^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[") ||
      /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|test|invalid|example|onion)$/.test(host) ||
      /(?:^|\.)(?:localhost|localdomain)$/.test(host) || /\.(?:arpa)$/.test(host)) throw new ToolError("source_url_restricted");
  let decoded: string;
  try { decoded = decodeURIComponent(url.pathname + url.search + url.hash); }
  catch { throw new ToolError("source_url_restricted"); }
  decoded = screeningText(decoded);
  if (sensitive.test(decoded) || /(?:^|[?&#/])(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|key|api[_-]?key|sig|signature|auth|authorization|password|secret|credential|code|session|jwt|x-amz-[^=&#/]+|x-goog-[^=&#/]+)(?:=|\/)/i.test(decoded) ||
      /(?:^|\/)(?:eyJ[\w-]+\.[\w-]+\.[\w-]+|[a-f\d]{40,})(?:\/|$)/i.test(decoded)) throw new ToolError("source_url_restricted");
  // Fragments are browser-local anchors and do not belong in fetch identities.
  url.hash = "";
  return url.href;
}

/** Allow concise public topics while rejecting recognizable secrets and copied private text. */
export function publicSearchQuery(value: unknown, materialTexts: readonly string[] = []): string {
  if (typeof value !== "string") throw new ToolError("invalid_tool_arguments");
  const query = value.trim();
  const screened = screeningText(query);
  if (!query || query.length > 240 || query.split(/\s+/).length > 35 || /[\r\n\u0000-\u001f]/.test(query) ||
      sensitive.test(screened) || /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(screened) ||
      /(?:https?:\/\/|file:\/\/|[A-Za-z]:\\|\/Users\/|\/home\/)/i.test(screened) ||
      /\b(?:account|customer|tenant|employee|user)[_-]?(?:id|number)\s*[:=]\s*\S+/i.test(screened) ||
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(screened) ||
      /\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(screened) || /\b[A-Za-z0-9_+/=-]{32,}\b/.test(screened)) throw new ToolError("search_query_restricted");
  // Copying a paragraph out to the search provider is not needed for public topic search.
  const compact = screened.replace(/\s+/g, " ").toLowerCase();
  if (compact.length >= 80 && materialTexts.some(text => screeningText(text).replace(/\s+/g, " ").toLowerCase().includes(compact))) throw new ToolError("search_query_restricted");
  return query;
}
