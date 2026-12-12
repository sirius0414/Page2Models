import type { AgentState } from "../execution/agent-state";
import type { TurnRecord } from "../execution/types";
import { usedExternalSources, webCitations } from "../execution/verified-sources";
import type { AttachmentRef } from "../materials/attachments";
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
  includeCurrentPage?: boolean;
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
  draftAttachments?: AttachmentRef[];
  attachmentTexts?: ReadonlyMap<string, string>;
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
    scope: { kind: scope.kind, complete: scope.complete, description: scope.description,
      ...(scope.omitted && Object.keys(scope.omitted).length ? { omitted: { ...scope.omitted } } : {}) },
    ...(includeText ? { text: material.text } : {}),
  };
}

type Capture = ReturnType<typeof projectMaterial>;

/** Resolve source labels against their owning turn. Only a completed request verifies replayed evidence. */
function turnReferences(turn: TurnRecord, state: AgentState | undefined, earlierTurns: Map<string, TurnRecord>,
  saved: Map<string, MaterialSnapshot>) {
  const references = new Map(turn.materialIds.map((id, index) => [`S${index + 1}`, id]));
  for (const request of state?.requests ?? []) {
    if (request.status !== "completed") continue;
    for (const entry of request.sources) {
      if (entry.kind !== "selection" && entry.kind !== "page") continue;
      const owner = earlierTurns.get(entry.turnId);
      const material = saved.get(entry.sourceId);
      if (!owner || !material || material.id !== entry.materialVersionId ||
          material.kind !== entry.kind || material.contentHash !== entry.contentHash) continue;
      const index = owner.materialIds.indexOf(material.id);
      if (index >= 0 && entry.label === `S${index + 1}`) references.set(`${owner.id}:${entry.label}`, material.id);
    }
  }
  return references;
}

function verifiedFiles(turn: TurnRecord, state: AgentState | undefined, earlierTurns: Map<string, TurnRecord>) {
  const attachments = new Map<string, AttachmentRef>();
  for (const request of state?.requests ?? []) {
    if (request.status !== "completed") continue;
    for (const entry of request.sources) {
      if (entry.kind === "image" || entry.kind === "pdf" || entry.kind === "text") {
        const owner = entry.turnId === turn.id ? turn : earlierTurns.get(entry.turnId);
        const index = owner?.attachments?.findIndex(ref => ref.id === entry.sourceId) ?? -1;
        const file = owner?.attachments?.[index];
        if (file && entry.label === `A${index + 1}` && file.kind === entry.kind && file.contentHash === entry.contentHash && file.capturedAt === entry.capturedAt &&
            entry.range.start === 0 && entry.range.end === file.size && entry.range.total === file.size) {
          attachments.set(entry.turnId === turn.id ? entry.label : `${entry.turnId}:${entry.label}`, file);
        }
      }
    }
  }
  return attachments;
}

type AttachmentScope = Pick<HandoffInput, "sessionId" | "turns" | "agentStates" | "draftAttachments"> &
  Pick<HandoffOptions, "focusTurnId" | "includeHistory">;

function handoffFiles(scope: AttachmentScope) {
  const history = new Map<string, Map<string, AttachmentRef>>();
  const earlier = new Map<string, TurnRecord>();
  for (const turn of scope.turns) {
    if (turn.sessionId !== scope.sessionId || turn.status !== "completed") continue;
    if (scope.includeHistory && (scope.focusTurnId === undefined || turn.id === scope.focusTurnId)) {
      const state = scope.agentStates?.find(item => item.sessionId === scope.sessionId && item.turnId === turn.id);
      history.set(turn.id, verifiedFiles(turn, state, earlier));
    }
    earlier.set(turn.id, turn);
  }
  const draft = scope.focusTurnId === undefined ? scope.draftAttachments ?? [] : [];
  return { history, draft };
}

export function handoffTextFiles(scope: AttachmentScope): AttachmentRef[] {
  const { draft, history } = handoffFiles(scope);
  const unique = new Map<string, AttachmentRef>();
  for (const file of [...draft, ...Array.from(history.values()).flatMap(files => [...files.values()])]) {
    if (file.kind === "text") unique.set(file.id, file);
  }
  return [...unique.values()];
}

function uncapturedUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin + parsed.pathname;
  } catch { /* Strip query and fragment from nonstandard addresses too. */ }
  return value.split(/[?#]/, 1)[0];
}

function projectCitations(turns: Pick<TurnRecord, "id" | "output">[], states: AgentState[]) {
  return turns.flatMap(turn => {
    const state = states.find(state => state.turnId === turn.id);
    const evidence = usedExternalSources(state, states).map(source => ({
      turnId: turn.id, sourceTurnId: source.turnId, sourceId: source.id, label: source.label,
      kind: source.kind, url: source.finalUrl, title: source.title,
      capturedAt: source.capturedAt, contentHash: source.contentHash,
      range: { start: source.range.start, end: source.range.end, total: source.range.total },
    }));
    // A hosted citation establishes a link in the answer, without a local body, hash or read range.
    const links = new Map<string, string>();
    if (state?.requests.at(-1)?.status === "completed" && !state.transcript?.pendingCalls.length) {
      for (const { end, url, title } of webCitations(state.transcript, turn.output)) {
        if (Number.isFinite(end) && !links.has(url)) links.set(url, title);
      }
    }
    return [...evidence, ...Array.from(links, ([url, title], i) => ({
      turnId: turn.id, label: `W${i + 1}`, kind: "url_citation" as const, url, title,
    }))];
  });
}

function projectHandoff(input: HandoffInput) {
  const { options, sessionId } = input;
  const completed = input.turns.filter(turn => turn.sessionId === sessionId && turn.status === "completed");
  const completedIds = new Set(completed.map(turn => turn.id));
  const states = (input.agentStates ?? []).filter(state => state.sessionId === sessionId && completedIds.has(state.turnId));
  const files = handoffFiles({ ...input, ...options });
  function projectFile(label: string, file: AttachmentRef) {
    const text = file.kind === "text" ? input.attachmentTexts?.get(file.id) : undefined;
    return { label, name: file.name, mimeType: file.mimeType, size: file.size, contentHash: file.contentHash,
      ...(text !== undefined ? { kind: file.kind, text } : {}) };
  }
  const included = new Map<string, MaterialSnapshot>();
  function include(material: MaterialSnapshot) {
    if (material.kind === "selection" && !options.includeDraftQuotes) return false;
    if (!included.has(material.id)) included.set(material.id, material);
    return true;
  }
  if (options.includeDraftQuotes && options.focusTurnId === undefined) {
    input.draftMaterials.filter(material => material.kind === "selection").forEach(include);
  }
  if (input.capturedPage?.kind === "page") include(input.capturedPage);
  const saved = new Map(input.savedMaterials.map(material => [material.id, material]));
  // The repository supplies turns in conversation order. Only earlier completed owners can supply historical labels.
  const earlierTurns = new Map<string, TurnRecord>();
  const turns = [];
  for (const turn of completed) {
    if (options.focusTurnId === undefined ? options.includeHistory : turn.id === options.focusTurnId) {
      const state = states.find(state => state.turnId === turn.id);
      const materials = [];
      const attachments = Array.from(files.history.get(turn.id) ?? [], ([label, file]) => projectFile(label, file));
      const references = turnReferences(turn, state, earlierTurns, saved);
      for (const [label, id] of references) {
        const material = included.get(id) ?? saved.get(id);
        if (material && include(material)) materials.push({ label, materialVersionId: id });
      }
      if (options.includeHistory) turns.push({ id: turn.id, prompt: turn.prompt, output: turn.output, materials,
        ...(attachments.length ? { attachments } : {}) });
    }
    earlierTurns.set(turn.id, turn);
  }

  const quotes: Capture[] = [];
  const pages: (Capture | PageMetadata)[] = [];
  for (const material of included.values()) {
    if (material.kind === "selection") quotes.push(projectMaterial(material, true));
    else pages.push(projectMaterial(material, options.includePageBody));
  }
  const includeCurrentPage = options.includeCurrentPage ?? (options.focusTurnId === undefined &&
    (options.includeDraftQuotes || options.includePageBody || options.includeHistory));
  const current = input.currentPage;
  if (includeCurrentPage && current && !pages.some(page => page.url === current.url)) {
    const url = uncapturedUrl(current.url);
    // A tab without a document title can display the full address as its title.
    pages.push({ url, title: current.title.replaceAll(current.url, url) });
  }
  return {
    schema: "page2models.handoff.v1", exportedAt: new Date(input.now ?? Date.now()).toISOString(),
    sessionId, task: options.task, quotes, pages, turns,
    ...(files.draft.length ? { draftAttachments: files.draft.map((file, i) => projectFile(`A${i + 1}`, file)) } : {}),
    citations: projectCitations(turns, states),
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
  function attachmentLines(file: NonNullable<typeof data.draftAttachments>[number]) {
    const metadata = `- ${inline(file.label)} · ${inline(file.name)} · ${file.mimeType} · ${file.size} bytes · SHA-256: ${file.contentHash}`;
    return file.text === undefined ? metadata : [metadata, fenced(file.text)].join("\n\n");
  }
  if (data.draftAttachments?.length) blocks.push("## Draft Attachments", ...data.draftAttachments.map(attachmentLines));
  if (includeHistory) {
    blocks.push("## Prior Verified Q&A");
    if (!data.turns.length) blocks.push("No completed turns included.");
    for (const turn of data.turns) {
      blocks.push(`### Turn ${inline(turn.id)}`, "Question", fenced(turn.prompt), "Answer", fenced(turn.output));
      const references = turn.materials.map(item => `- ${inline(item.label)} · ${inline(item.materialVersionId)}`);
      for (const file of turn.attachments ?? []) {
        references.push(attachmentLines(file));
      }
      for (const cite of data.citations.filter(cite => cite.turnId === turn.id)) {
        if (cite.kind === "url_citation") {
          references.push(`- ${cite.label} · ${inline(cite.title)} · <${cite.url}> · Web citation`);
          continue;
        }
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
