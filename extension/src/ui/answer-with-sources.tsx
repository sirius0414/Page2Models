import React, { useState } from "react";
import type { MaterialSnapshot } from "../materials/types";
import { returnToSource } from "../pages/bridge";
import type { ProviderTranscript } from "../providers/adapter";
import { MarkdownAnswer, type SourceReference } from "./markdown";
import { ContextPreview, type ContextItem } from "./sidebar-controls";

/** Source labels are scoped to the exact turn, including gaps left by unavailable material versions. */
export function AnswerWithSources({ text, streaming, transcript, sourceReferences, materials, attachments }: {
  text: string; streaming?: boolean; transcript?: ProviderTranscript; sourceReferences?: SourceReference[];
  materials: (MaterialSnapshot | undefined)[]; attachments: ContextItem[];
}) {
  const [chosen, setChosen] = useState<{ label: string; trigger: HTMLButtonElement }>();
  const records = new Map<string, ContextItem & { sourceUrl?: string }>();
  materials.forEach((material, index) => {
    if (!material) return;
    const label = "S" + (index + 1);
    records.set(label, {
      kind: material.kind, id: material.id, title: material.source.title || material.source.url,
      detail: label + " · " + material.scope.description, text: material.text, url: material.source.url, sourceUrl: material.source.url,
      onLocate: async () => (await returnToSource(material)).message,
    });
  });
  attachments.forEach((file, index) => records.set("A" + (index + 1), file));
  const selected = chosen && records.get(chosen.label);
  return <>
    <MarkdownAnswer text={text} streaming={streaming} transcript={transcript} sourceReferences={sourceReferences}
      localCitations={{ sources: records, open: (label, trigger) => setChosen({ label, trigger }) }} />
    {selected && chosen && <ContextPreview key={selected.id} item={selected} onClose={() => {
      setChosen(undefined); chosen.trigger.focus({ preventScroll: true });
    }} />}
  </>;
}
