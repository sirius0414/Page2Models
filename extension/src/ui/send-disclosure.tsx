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
    <h2 id="disclosure-title">确认本次发送</h2>
    <p>向 <strong>{request.recipient}</strong> 发送问题和相关对话历史，包括已完成轮次提交的网页与引用。网页材料会附带标题和完整网址。</p>
    {request.sources.length > 0 && <div className="disclosure-sources" aria-label="本轮分享内容">
      {request.sources.map((source, index) => <div className="disclosure-page" key={index}>
        <strong>{source.name}</strong><small>{source.detail}</small>{source.url && <small>{source.url}</small>}
      </div>)}
    </div>}
    {request.mayFallBackToQuotes && <p>若所选网页正文超过读取预算，将跳过该页正文，保留列出的引用和其他可用材料。</p>}
    {request.historyAttachments.length > 0 && <details>
      <summary>历史上下文还包含 {request.historyAttachments.length} 个已发送的附件</summary>
      <ul>{request.historyAttachments.map((name, index) => <li key={index}>{name}</li>)}</ul>
    </details>}
    {request.mode === "think" && <p>Think 允许模型服务搜索网页并返回来源，服务商可能收取搜索费用。</p>}
    {request.rememberOpenedPages && <p>本次浏览器会话内，你在其他网站主动打开插件后，只分享当前页的 {request.mode === "think" ? "Fast 或 Think" : "Fast"} 提问也会直接发送给此服务。可在「设置 → 网页权限」关闭。</p>}
    <p>材料和对话保存在此浏览器。<a href={privacyPolicyUrl} target="_blank" rel="noopener noreferrer">隐私政策</a></p>
    {!valid && <p role="alert">上下文或连接已变化，请取消并重新核对。</p>}
    <div className="disclosure-actions"><button ref={cancelButton} type="button" autoFocus={!valid} onClick={onCancel}>取消</button>
      <button ref={primaryButton} className="primary" type="button" autoFocus={valid} disabled={!valid} onClick={() => { if (valid) request.confirm(); }}>同意并发送</button></div>
  </dialog>;
}
