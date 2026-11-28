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
