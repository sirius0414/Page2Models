import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentState } from "../execution/agent-state";
import { ExecutionError, type TurnRecord } from "../execution/types";
import { buildHandoffBundle, handoffTextFiles, type HandoffFormat } from "../handoff/bundle";
import { attachmentText, type AttachmentRef } from "../materials/attachments";
import { sameDocument, type MaterialSnapshot } from "../materials/types";
import { capturePage, grantCurrentDocument, type PageInfo } from "../pages/bridge";
import { Icon } from "./icon";
import { CopyButton } from "./markdown";

interface PanelProps {
  sessionId: string;
  currentPage: PageInfo | null;
  draft: string;
  draftMaterials: MaterialSnapshot[];
  draftAttachments?: AttachmentRef[];
  loadAttachmentDataUrl?: (ref: AttachmentRef) => Promise<string>;
  savedMaterials: MaterialSnapshot[];
  turns: TurnRecord[];
  agentStates?: AgentState[];
  focusTurnId?: string;
  onBack: () => void;
}

export function HandoffPanel({ sessionId, currentPage, draft, draftMaterials, draftAttachments, loadAttachmentDataUrl, savedMaterials, turns, agentStates, focusTurnId, onBack }: PanelProps) {
  const title = useRef<HTMLHeadingElement>(null);
  const [editedTask, setEditedTask] = useState<string>();
  const task = editedTask ?? (focusTurnId === undefined ? draft : turns.find(turn =>
    turn.id === focusTurnId && turn.sessionId === sessionId && turn.status === "completed")?.prompt ?? "");
  const [format, setFormat] = useState<HandoffFormat>("markdown");
  const [includeDraftQuotes, setQuotes] = useState(true);
  const [includePageBody, setBody] = useState(true);
  const [includeHistory, setHistory] = useState(focusTurnId !== undefined);
  const [exportedAt] = useState(Date.now);
  const [capturedPage, setCapturedPage] = useState<MaterialSnapshot | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [captureError, setCaptureError] = useState("");
  const attempt = useRef(0);
  const identity = currentPage?.identity;

  useEffect(() => { title.current?.focus(); }, []);
  // Permission refreshes can return a fresh object for the same document. Only navigation invalidates the read.
  useLayoutEffect(() => {
    setCapturedPage(null); setCapturing(false); setCaptureError("");
    return () => { attempt.current++; };
  }, [sessionId, identity?.tabId, identity?.frameId, identity?.documentId, identity?.documentKey, identity?.url, identity?.navigationEpoch]);

  async function capture() {
    if (!currentPage || capturing) return;
    const request = ++attempt.current;
    setCaptureError(""); setCapturing(true);
    try {
      if (currentPage.permission === "required" || !currentPage.browserPermission) await grantCurrentDocument(currentPage);
      if (attempt.current !== request) return;
      const snapshot = await capturePage(currentPage.identity);
      if (!sameDocument(snapshot.source, currentPage.identity)) throw new ExecutionError("page_document_changed");
      if (attempt.current === request) setCapturedPage(snapshot);
    } catch (error) {
      if (attempt.current === request) {
        setCaptureError(error instanceof ExecutionError && error.code === "page_permission_denied" ? "Page access was denied. Try again and allow access."
          : "Could not capture the page. Check it and try again.");
      }
    } finally {
      if (attempt.current === request) setCapturing(false);
    }
  }

  const files = useMemo(() => handoffTextFiles({ sessionId, turns, agentStates, draftAttachments, includeHistory, focusTurnId }),
    [sessionId, turns, agentStates, draftAttachments, includeHistory, focusTurnId]);
  const [loaded, setLoaded] = useState<{ files: AttachmentRef[]; texts: Map<string, string> }>();
  useEffect(() => {
    if (!loadAttachmentDataUrl || !files.length) return;
    let active = true;
    const texts = new Map<string, string>();
    void Promise.all(files.map(async file => {
      try { texts.set(file.id, attachmentText(await loadAttachmentDataUrl(file))); }
      catch { /* Keep metadata for an unavailable attachment. */ }
    })).then(() => { if (active) setLoaded({ files, texts }); });
    return () => { active = false; };
  }, [files, loadAttachmentDataUrl]);
  const attachmentTexts = loaded?.files === files && loadAttachmentDataUrl ? loaded.texts : undefined;
  const loading = !!loadAttachmentDataUrl && files.length > 0 && !attachmentTexts;
  const bundle = useMemo(() => buildHandoffBundle({
    sessionId, currentPage: currentPage && { url: currentPage.identity.url, title: currentPage.title },
    capturedPage, draftMaterials, draftAttachments, attachmentTexts, savedMaterials, turns, agentStates, now: exportedAt,
    options: { task, format, includeDraftQuotes, includePageBody, includeHistory, focusTurnId },
  }), [sessionId, currentPage, capturedPage, draftMaterials, draftAttachments, attachmentTexts, savedMaterials, turns, agentStates, exportedAt,
    task, format, includeDraftQuotes, includePageBody, includeHistory, focusTurnId]);

  function download() {
    const blob = new Blob([bundle.content], { type: format === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement("a");
      link.href = url; link.download = bundle.filename; link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  return <section className="handoff-panel" aria-labelledby="handoff-title" onKeyDown={event => {
    if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); onBack(); }
  }}>
    <header className="app-header settings-header">
      <button type="button" className="back-button" onClick={onBack}><Icon name="back" />Back to chat</button>
      <h1 id="handoff-title" ref={title} tabIndex={-1}>Hand off to agent</h1>
    </header>
    <div className="handoff-scroll"><div className="handoff-content">
      <label className="handoff-label" htmlFor="handoff-task">Task for the agent</label>
      <textarea id="handoff-task" rows={3} value={task} placeholder="What should the agent do next?"
        onChange={event => setEditedTask(event.currentTarget.value)} />
      <fieldset className="handoff-materials">
        <legend>Include in handoff</legend>
        <label><input type="checkbox" checked={includeDraftQuotes} onChange={event => setQuotes(event.currentTarget.checked)} />Selected quotes</label>
        <label><input type="checkbox" checked={includePageBody} onChange={event => setBody(event.currentTarget.checked)} />Full page text</label>
        <label><input type="checkbox" checked={includeHistory} onChange={event => setHistory(event.currentTarget.checked)} />Completed questions and answers</label>
        {currentPage && <div className="handoff-capture">
          <strong>{currentPage.title || currentPage.origin}</strong><small>{currentPage.identity.url}</small>
          <button type="button" className="compact-button" aria-busy={capturing} disabled={capturing} onClick={() => void capture()}>
            {capturing ? "Capturing…" : "Add current page to handoff"}</button>
          <span role="status">{captureError || (capturedPage ? "Captured" : "")}</span>
        </div>}
      </fieldset>
      <div className="handoff-preview-heading"><h2 id="handoff-preview">Handoff preview</h2>
        <div className="mode-selector" role="group" aria-label="Handoff format">
          {(["markdown", "json"] as const).map(value =>
            <button key={value} type="button" aria-pressed={value === format} onClick={() => setFormat(value)}>{value === "json" ? "JSON" : "Markdown"}</button>)}
        </div>
      </div>
      <p className="handoff-stats">{bundle.quoteCount} {bundle.quoteCount === 1 ? "quote" : "quotes"} · {bundle.pageCount} {bundle.pageCount === 1 ? "page" : "pages"} · {bundle.charCount.toLocaleString("en-US")} characters{loading ? " · Reading text attachments…" : files.length > 0 && ` · Text attachments included ${attachmentTexts?.size ?? 0}/${files.length}`}</p>
      <pre tabIndex={0} aria-labelledby="handoff-preview">{bundle.content}</pre>
    </div></div>
    <footer className="handoff-footer">
      {loading ? <button disabled>Copy handoff</button> : <CopyButton text={bundle.content} label="Copy handoff" />}
      <button type="button" className="compact-button" disabled={loading} onClick={download}>Export file</button>
    </footer>
  </section>;
}
