import { privacyPolicyUrl } from "../project-links";
import React, { useLayoutEffect, useRef } from "react";

export interface SendTarget {
  contextKey: string;
  liveSelectionId?: string;
  connectionId: string;
  accountId: string;
  modelId: string;
  sessionId: string;
}
export interface SendDisclosure {
  target: SendTarget;
  sources: { name: string; detail: string; url?: string }[];
  historyAttachments: string[];
  mayFallBackToQuotes?: boolean;
  rememberOpenedPages?: boolean;
  recipient: string;
  mode: "fast" | "think";
  confirm: () => void;
}

export function sameSendTarget(current: SendTarget | undefined, target: SendTarget): boolean {
  return !!current && current.connectionId === target.connectionId && current.accountId === target.accountId &&
    current.modelId === target.modelId && current.sessionId === target.sessionId && current.contextKey === target.contextKey &&
    current.liveSelectionId === target.liveSelectionId;
}

/** Chrome's modal dialog keeps the page and recipient visible before either permission or network work. */
export function SendConfirmation({ request, current, onCancel }: {
  request: SendDisclosure; current?: SendTarget; onCancel: () => void;
}) {
  const { target } = request;
  const valid = sameSendTarget(current, target);
  const dialog = useRef<HTMLDialogElement>(null);
  const primaryButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { dialog.current?.showModal(); }, []);
  useLayoutEffect(() => { (valid ? primaryButton : cancelButton).current?.focus(); }, [valid]);
  return <dialog className="send-disclosure" ref={dialog} aria-labelledby="disclosure-title"
    onCancel={event => { event.preventDefault(); onCancel(); }}
    onKeyDown={event => { if (event.key === "Escape") event.stopPropagation(); }}>
    <h2 id="disclosure-title">Review before sending</h2>
    <p>Send your question and relevant chat history to <strong>{request.recipient}</strong>. This includes pages and quotes from completed turns. Shared pages include their titles and full URLs.</p>
    {request.sources.length > 0 && <div className="disclosure-sources" aria-label="What you’re sharing">
      {request.sources.map((source, index) => <div className="disclosure-page" key={index}>
        <strong>{source.name}</strong><small>{source.detail}</small>{source.url && <small>{source.url}</small>}
      </div>)}
    </div>}
    {request.mayFallBackToQuotes && <p>If a page exceeds the reading limit, its text will be skipped. Quotes and other available materials will still be sent.</p>}
    {request.historyAttachments.length > 0 && <details>
      <summary>Previous attachments included ({request.historyAttachments.length})</summary>
      <ul>{request.historyAttachments.map((name, index) => <li key={index}>{name}</li>)}</ul>
    </details>}
    {request.mode === "think" && <p>Think lets the provider search the web and return sources. Search fees may apply.</p>}
    {request.rememberOpenedPages && <p>For the rest of this browser session, {request.mode === "think" ? "Fast or Think" : "Fast"} questions that share only the current page will go directly to this provider on any site where you open the extension. Turn this off in Settings → Page access.</p>}
    <p>Materials and chats are saved in this browser. <a href={privacyPolicyUrl} target="_blank" rel="noopener noreferrer">Privacy policy</a></p>
    {!valid && <p role="alert">The context or connection changed. Cancel and review it again.</p>}
    <div className="disclosure-actions"><button ref={cancelButton} type="button" autoFocus={!valid} onClick={onCancel}>Cancel</button>
      <button ref={primaryButton} className="primary" type="button" autoFocus={valid} disabled={!valid} onClick={() => { if (valid) request.confirm(); }}>Allow and send</button></div>
  </dialog>;
}
