/** Validate and normalize public source URLs when loading evidence saved by older versions. */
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
