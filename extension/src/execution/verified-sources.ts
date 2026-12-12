import { snapshotCitation, type ProviderTranscript } from "../providers/adapter";
import type { AgentState } from "./agent-state";
import type { ExternalSource } from "../tools/types";

/** Resolve only the immutable evidence included in a completed request, including historical reads. */
export function usedExternalSources(state: AgentState | undefined, states: AgentState[]): ExternalSource[] {
  if (!state) return [];
  const owners = new Map(states.filter(item => item.sessionId === state.sessionId).map(item => [item.turnId, item]));
  const resolved = new Set<ExternalSource>();
  for (const request of state.requests) {
    if (request.status !== "completed") continue;
    for (const entry of request.sources) {
      const source = owners.get(entry.turnId)?.sources.find(item =>
        item.turnId === entry.turnId && item.id === entry.sourceId && item.label === entry.label &&
        item.kind === entry.kind && item.contentHash === entry.contentHash &&
        item.range.start === entry.range.start && item.range.end === entry.range.end && item.range.total === entry.range.total);
      if (source) resolved.add(source);
    }
  }
  return [...resolved];
}

export interface CitationLink { end: number; url: string; title: string }

/** Responses offsets belong to one output_text part. A turn may contain several parts and requests. */
export function webCitations(transcript: ProviderTranscript | undefined, answer: string): CitationLink[] {
  if (!transcript || transcript.protocol === "chat-completions") return [];
  const links: CitationLink[] = [];
  let cursor = 0;
  for (const item of transcript.items) {
    if (item.type !== "message") continue;
    for (const part of item.content) {
      const text = part.type === "output_text" ? part.text : part.refusal;
      const start = answer.indexOf(text, cursor);
      if (start >= 0) cursor = start + text.length;
      if (part.type !== "output_text" || !part.annotations.length) continue;
      // Convert character indexes to the UTF-16 offsets used by the Markdown parser.
      let chars = 0, units = 0;
      for (const citation of part.annotations.map(snapshotCitation).filter(item => item !== undefined).sort((a, b) => a.end_index - b.end_index)) {
        while (chars < citation.end_index && units < text.length) {
          units += text.codePointAt(units)! > 0xffff ? 2 : 1;
          chars++;
        }
        // If the delivered text differs, keep the reference accessible after the answer.
        const end = start >= 0 && chars === citation.end_index ? start + units : Infinity;
        links.push({ end, url: citation.url, title: citation.title });
      }
    }
  }
  return links.sort((a, b) => a.end - b.end);
}
