import type { SourceVersion } from "./types";

/** Report narrow version evidence; requested product metadata does not prove a match. */
export function detectSourceVersion(url: string, text: string): SourceVersion {
  // Dates, "latest" and arbitrary digits are deliberately not version evidence.
  const explicit = /\b(?:version|release)\s*[:=]?\s*v?(\d+(?:\.\d+){0,3}(?:[-+][\w.-]+)?)/i.exec(text.slice(0, 8000));
  const path = /\/(?:versions?\/)?v(\d+(?:\.\d+){0,3})(?:\/|$)/i.exec(new URL(url).pathname) ?? /\/(\d+\.\d+(?:\.\d+)?)(?:\/|$)/.exec(new URL(url).pathname);
  const detected = explicit?.[1] ?? path?.[1] ?? null;
  return { product: null, requested: null, detected, evidence: (explicit?.[0] ?? path?.[0] ?? "").slice(0, 300), confidence: explicit ? "explicit" : path ? "url" : "unknown", match: "unknown" };
}
