/** Present immutable page and selection snapshots with navigation back to their captured source. */
import React, { useState } from "react";
import type { MaterialSnapshot } from "../materials/types";
import { returnToSource } from "../pages/bridge";

/** These cards represent stored reads, never model-authored links. */
export function MaterialCard({ material, label, onRemove }: {
  material: MaterialSnapshot; label?: string; onRemove?: () => void;
}) {
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const partial = !material.scope.complete && !!material.scope.omitted;
  /** Attempt source highlighting; expose the saved excerpt when exact relocation is unavailable. */
  async function locate() {
    if (busy) return;
    setBusy(true);
    try {
      const result = await returnToSource(material);
      setStatus(result.message);
      if (result.status !== "located") setExpanded(true);
    } catch {
      setStatus("无法返回或定位来源。保存摘录仍可查看；请从来源链接打开原文。");
      setExpanded(true);
    } finally { setBusy(false); }
  }
  return <div className="material-card">
    <div className="material-heading">
      <button type="button" className="material-source" onClick={() => void locate()} disabled={busy}
        title={`返回来源：${material.source.url}`}>
        <span className="material-kind">{label ? `${label} · ` : ""}{material.kind === "selection" ? "选区" : "页面"}</span>
        <span>{material.source.title || new URL(material.source.url).hostname}</span>
      </button>
      {onRemove && <button className="text-button material-remove" type="button" aria-label={`移除引用 ${material.source.title}`} onClick={onRemove}>×</button>}
    </div>
    {partial && <p className="material-status"><span className="material-scope-badge">部分可见正文</span> {material.scope.description}</p>}
    <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "收起摘录" : "查看保存摘录"}</button>
    {expanded && <div className="material-detail">
      <p>{!partial && `${material.scope.description} · `}{material.text.length.toLocaleString()} 字符<br />
        {new Date(material.capturedAt).toLocaleString("zh-CN", { hour12: false })} · 版本 {material.contentHash.slice(0, 8)}</p>
      <a href={material.source.url} target="_blank" rel="noopener noreferrer">{material.source.url}</a>
      <pre tabIndex={0}>{material.text}</pre>
    </div>}
    {status && <p role="status" className="material-status">{status}</p>}
  </div>;
}

/** Assign S-labels in manifest order and explicitly show missing stored snapshots. */
export function TurnMaterials({ ids, materials }: { ids: string[]; materials: MaterialSnapshot[] }) {
  if (!ids.length) return null;
  return <details className="turn-materials">
    <summary>本轮已读取来源 · {ids.length}</summary>
    {ids.map((id, index) => {
      const material = materials.find(item => item.id === id);
      return material ? <MaterialCard key={id} material={material} label={`S${index + 1}`} />
        : <p className="hint" key={id}>保存的来源暂不可用，不能核对原文。</p>;
    })}
  </details>;
}
