import type { AgentState } from "../execution/agent-state";
import type { TurnRecord } from "../execution/types";
import { usedExternalSources } from "../execution/verified-sources";
import type { MaterialSnapshot } from "../materials/types";
import { utf8Bytes } from "../tools/text-budget";

export type HandoffFormat = "markdown" | "json";

export interface HandoffOptions {
  format: HandoffFormat;
  task: string;
  includeDraftQuotes: boolean;
  includePageBody: boolean;
  includeHistory: boolean;
  focusTurnId?: string;
}

export interface HandoffBundle {
  format: HandoffFormat;
  filename: string;
  content: string;
  charCount: number;
  byteCount: number;
  quoteCount: number;
  pageCount: number;
  turnCount: number;
}

interface PageMetadata { url: string; title: string }

interface HandoffInput {
  sessionId: string;
  sessionTitle?: string;
  currentPage?: PageMetadata | null;
  capturedPage?: MaterialSnapshot | null;
  draftMaterials: MaterialSnapshot[];
  savedMaterials: MaterialSnapshot[];
  turns: TurnRecord[];
  agentStates?: AgentState[];
  options: HandoffOptions;
  now?: number;
}

function projectMaterial(material: MaterialSnapshot, includeText: boolean) {
  const { scope } = material;
  return {
    id: material.id, url: material.source.url, title: material.source.title,
    capturedAt: material.capturedAt, contentHash: material.contentHash,
    scope: { kind: scope.kind, complete: scope.complete, description: scope.description },
    ...(includeText ? { text: material.text } : {}),
  };
}

type Capture = ReturnType<typeof projectMaterial>;

/** Preserve the original S-labels even if a user omits some attachments. */
function projectTurn(turn: TurnRecord, included: Map<string, MaterialSnapshot>) {
  return {
    id: turn.id, prompt: turn.prompt, output: turn.output,
    materials: turn.materialIds.flatMap((id, index) =>
      included.has(id) ? [{ label: `S${index + 1}`, materialVersionId: id }] : []),
  };
}

function projectCitations(turns: TurnRecord[], states: AgentState[]) {
  return turns.flatMap(turn => usedExternalSources(states.find(state => state.turnId === turn.id), states).map(source => ({
    turnId: turn.id, sourceTurnId: source.turnId, sourceId: source.id, label: source.label,
    kind: source.kind, url: source.finalUrl, title: source.title,
    capturedAt: source.capturedAt, contentHash: source.contentHash,
    range: { start: source.range.start, end: source.range.end, total: source.range.total },
  })));
}

function projectHandoff(input: HandoffInput) {
  const { options, sessionId } = input;
  const completed = input.turns.filter(turn => turn.sessionId === sessionId && turn.status === "completed");
  const selected = completed.filter(turn =>
    options.focusTurnId === undefined ? options.includeHistory : turn.id === options.focusTurnId);
  const history = options.includeHistory ? selected : [];
  const included = new Map<string, MaterialSnapshot>();
  function include(material: MaterialSnapshot) {
    if (material.kind === "selection" && !options.includeDraftQuotes) return;
    if (!included.has(material.id)) included.set(material.id, material);
  }
  if (options.includeDraftQuotes && options.focusTurnId === undefined) {
    input.draftMaterials.filter(material => material.kind === "selection").forEach(include);
  }
  if (input.capturedPage?.kind === "page") include(input.capturedPage);
  const saved = new Map(input.savedMaterials.map(material => [material.id, material]));
  for (const turn of selected) for (const id of turn.materialIds) {
    const material = saved.get(id);
    if (material) include(material);
  }

  const quotes: Capture[] = [];
  const pages: (Capture | PageMetadata)[] = [];
  for (const material of included.values()) {
    if (material.kind === "selection") quotes.push(projectMaterial(material, true));
    else pages.push(projectMaterial(material, options.includePageBody));
  }
  const current = input.currentPage;
  if (current && !pages.some(page => page.url === current.url)) pages.push({ url: current.url, title: current.title });

  const completedIds = new Set(completed.map(turn => turn.id));
  const states = (input.agentStates ?? []).filter(state => state.sessionId === sessionId && completedIds.has(state.turnId));
  return {
    schema: "page2models.handoff.v1", exportedAt: new Date(input.now ?? Date.now()).toISOString(),
    sessionId, task: options.task, quotes, pages, turns: history.map(turn => projectTurn(turn, included)),
    citations: projectCitations(history, states),
  };
}

/** A literal can contain Markdown of its own, including fences and trailing whitespace. */
function fenced(text: string): string {
  let width = 3;
  for (const run of text.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
  const fence = "`".repeat(width);
  return [fence, text, fence].join("\n");
}

function inline(value: string): string {
  return value.replace(/\s+/g, " ").replace(/[\\`*_\[\]<>|]/g, "\\$&");
}

function markdownSource(page: PageMetadata | Capture): string {
  const lines = [`- Title: ${inline(page.title)}`, `- URL: <${page.url}>`];
  if ("id" in page) {
    lines.push(`- Material: ${inline(page.id)}`, `- Captured: ${new Date(page.capturedAt).toISOString()}`,
      `- SHA-256: ${page.contentHash}`, `- Scope: ${inline(page.scope.description)} (${page.scope.kind}, ${page.scope.complete ? "complete" : "partial"})`);
    if (page.text !== undefined) lines.push("", fenced(page.text));
  }
  return lines.join("\n");
}

function markdown(data: ReturnType<typeof projectHandoff>, includeHistory: boolean): string {
  const blocks = ["# Page2Models Context Handoff", "## Task", fenced(data.task), "## Highlighted Quotes"];
  data.quotes.forEach((quote, i) => blocks.push(`### Quote ${i + 1}`, markdownSource(quote)));
  if (!data.quotes.length) blocks.push("No quotes included.");
  blocks.push("## Page Context");
  data.pages.forEach((page, i) => blocks.push(`### Page ${i + 1}`, markdownSource(page)));
  if (!data.pages.length) blocks.push("No page included.");
  if (includeHistory) {
    blocks.push("## Prior Verified Q&A");
    if (!data.turns.length) blocks.push("No completed turns included.");
    for (const turn of data.turns) {
      blocks.push(`### Turn ${inline(turn.id)}`, "Question", fenced(turn.prompt), "Answer", fenced(turn.output));
      const references = turn.materials.map(item => `- ${item.label} · ${inline(item.materialVersionId)}`);
      for (const cite of data.citations.filter(cite => cite.turnId === turn.id)) {
        const label = cite.sourceTurnId === turn.id ? cite.label : `${cite.sourceTurnId}:${cite.label}`;
        references.push(`- ${inline(label)} · ${inline(cite.title)} · <${cite.url}> · ${cite.kind} · characters ${cite.range.start}–${cite.range.end}/${cite.range.total} · SHA-256: ${cite.contentHash}`);
      }
      if (references.length) blocks.push("Sources", references.join("\n"));
    }
  }
  return blocks.join("\n\n") + "\n";
}

export function buildHandoffBundle(input: HandoffInput): HandoffBundle {
  const data = projectHandoff(input);
  const { format, includeHistory } = input.options;
  const content = format === "json" ? JSON.stringify(data, null, 2) : markdown(data, includeHistory);
  return {
    format, filename: `page2models-handoff-${data.exportedAt.replace(/[:.]/g, "-")}.${format === "json" ? "json" : "md"}`,
    content, charCount: content.length, byteCount: utf8Bytes(content),
    quoteCount: data.quotes.length, pageCount: data.pages.length, turnCount: data.turns.length,
  };
}
