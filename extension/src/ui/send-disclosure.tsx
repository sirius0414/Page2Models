import { privacyPolicyUrl } from "../project-links";
import React, { useEffect, useRef } from "react";
import { sameDocument, type DocumentIdentity } from "../materials/types";

export interface SendTarget {
  page: DocumentIdentity;
  connectionId: string;
  accountId: string;
  modelId: string;
  sessionId: string;
}
export interface SendDisclosure {
  target: SendTarget;
  title: string;
  url: string;
  recipient: string;
  mode: "fast" | "think";
  confirm: () => void;
}

/** Chrome's modal dialog keeps the page and recipient visible before either permission or network work. */
export function SendConfirmation({ request, current, onCancel }: {
  request: SendDisclosure; current?: SendTarget; onCancel: () => void;
}) {
  const { target } = request;
  const valid = current && current.connectionId === target.connectionId && current.accountId === target.accountId &&
    current.modelId === target.modelId && current.sessionId === target.sessionId && sameDocument(current.page, target.page);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog className="send-disclosure" ref={dialog} aria-labelledby="disclosure-title"
    onCancel={event => { event.preventDefault(); onCancel(); }}
    onKeyDown={event => { if (event.key === "Escape") event.stopPropagation(); }}>
    <h2 id="disclosure-title">允许发送本次网页内容？</h2>
    <p>为回答你的问题，Page2Models 将读取此页，并向 <strong>{request.recipient}</strong> 发送网页标题、完整网址、可读正文、问题、所附引用和相关对话历史。</p>
    <div className="disclosure-page"><strong>{request.title}</strong><small>{request.url}</small></div>
    {request.mode === "think" && <p>Think 允许此模型服务根据问题和上下文生成查询、搜索网页，并返回来源。服务商可能收取搜索费用。</p>}
    <p>问题、对话和使用的材料将保存在此浏览器。<a href={privacyPolicyUrl} target="_blank" rel="noopener noreferrer">隐私政策</a></p>
    {!valid && <p role="alert">页面或连接已变化。请取消并重新确认本次发送。</p>}
    <div className="disclosure-actions"><button type="button" autoFocus onClick={onCancel}>取消</button>
      <button className="primary" type="button" disabled={!valid} onClick={() => { if (valid) request.confirm(); }}>同意并发送</button></div>
  </dialog>;
}
