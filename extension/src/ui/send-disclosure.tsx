import { privacyPolicyUrl } from "../project-links";
import React, { useEffect, useRef } from "react";

export interface SendTarget {
  contextKey: string;
  connectionId: string;
  accountId: string;
  modelId: string;
  sessionId: string;
}
export interface SendDisclosure {
  target: SendTarget;
  sources: { name: string; detail: string; url?: string }[];
  historyAttachments: number;
  recipient: string;
  mode: "fast" | "think";
  probe?: boolean;
  confirm: () => void;
}

export function SendConfirmation({ request, current, onCancel }: {
  request: SendDisclosure; current?: SendTarget; onCancel: () => void;
}) {
  const { target } = request;
  const valid = current && current.connectionId === target.connectionId && current.accountId === target.accountId &&
    current.modelId === target.modelId && current.sessionId === target.sessionId && current.contextKey === target.contextKey;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog className="send-disclosure" ref={dialog} aria-labelledby="disclosure-title"
    onCancel={event => { event.preventDefault(); onCancel(); }}
    onKeyDown={event => { if (event.key === "Escape") event.stopPropagation(); }}>
    <h2 id="disclosure-title">确认本次发送</h2>
    <p>向 <strong>{request.recipient}</strong> 发送问题和相关对话历史，包括之前轮次已提交的网页与引用。</p>
    {request.sources.length > 0 && <div className="disclosure-sources" aria-label="本轮分享内容">
      {request.sources.map((source, index) => <div className="disclosure-page" key={index}>
        <strong>{source.name}</strong><small>{source.detail}</small>{source.url && <small>{source.url}</small>}
      </div>)}
    </div>}
    {request.historyAttachments > 0 && <p>历史上下文还包含 {request.historyAttachments} 个已发送的附件。</p>}
    {request.mode === "think" && <p>Think 允许模型服务搜索网页并返回来源，服务商可能收取搜索费用。</p>}
    <p>材料和对话保存在此浏览器。<a href={privacyPolicyUrl} target="_blank" rel="noopener noreferrer">隐私政策</a></p>
    {!valid && <p role="alert">上下文或连接已变化，请取消并重新核对。</p>}
    <div className="disclosure-actions"><button type="button" autoFocus onClick={onCancel}>取消</button>
      <button className="primary" type="button" disabled={!valid} onClick={() => { if (valid) request.confirm(); }}>同意并发送</button></div>
  </dialog>;
}
