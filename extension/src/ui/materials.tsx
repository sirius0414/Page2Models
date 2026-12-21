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
      setStatus("Could not locate the passage. Read the saved excerpt or open the source link.");
      setExpanded(true);
    } finally { setBusy(false); }
  }
  return <div className="material-card">
    <div className="material-heading">
      <button type="button" className="material-source" onClick={() => void locate()} disabled={busy}
        title={`Return to source · ${material.source.url}`}>
        <span className="material-kind">{label ? `${label} · ` : ""}{material.kind === "selection" ? "Selection" : "Page"}</span>
        <span>{material.source.title || new URL(material.source.url).hostname}</span>
      </button>
      {onRemove && <button className="text-button material-remove" type="button" aria-label={`Remove quote from ${material.source.title}`} onClick={onRemove}>×</button>}
    </div>
    {partial && <p className="material-status"><span className="material-scope-badge">Partial page</span> {material.scope.description}</p>}
    <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Hide excerpt" : "View saved excerpt"}</button>
    {expanded && <div className="material-detail">
      <p>{!partial && `${material.scope.description} · `}{material.text.length.toLocaleString()} characters<br />
        {new Date(material.capturedAt).toLocaleString("en-US", { hour12: false })} · Version {material.contentHash.slice(0, 8)}</p>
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
    <summary>Sources read · {ids.length}</summary>
    {ids.map((id, index) => {
      const material = materials.find(item => item.id === id);
      return material ? <MaterialCard key={id} material={material} label={`S${index + 1}`} />
        : <p className="hint" key={id}>The saved source is unavailable for verification.</p>;
    })}
  </details>;
}
