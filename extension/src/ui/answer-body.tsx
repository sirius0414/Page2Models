import { memo } from "react";
import type { AgentState } from "../execution/agent-state";
import type { TurnRecord } from "../execution/types";
import type { AttachmentRef } from "../materials/attachments";
import type { MaterialSnapshot } from "../materials/types";
import { AnswerWithSources } from "./answer-with-sources";
import { TurnMaterials } from "./materials";
import type { ContextItem } from "./sidebar-controls";
import { sourceReferences, ToolEvidence } from "./tool-evidence";
import { TurnAttachments } from "./turn-attachments";

/** Typing, moving through menus, and scrolling shouldn't parse the entire conversation again. */
export const AnswerBody = memo(function AnswerBody({ turn, states, materials, describe }: {
  turn: TurnRecord;
  states: AgentState[];
  materials: MaterialSnapshot[];
  describe: (ref: AttachmentRef, index: number) => ContextItem;
}) {
  const state = states.find(item => item.turnId === turn.id);
  const streaming = turn.status === "running" || turn.status === "queued";
  return <>
    <ToolEvidence state={state} states={states} />
    {turn.output ? <AnswerWithSources text={turn.output} streaming={streaming} transcript={state?.transcript}
      materials={turn.materialIds.map(id => materials.find(material => material.id === id))}
      attachments={(turn.attachments ?? []).map(describe)}
      sourceReferences={sourceReferences(state, states, materials, turn.materialIds)} /> :
      streaming ? <div className="answer-skeleton" aria-hidden="true"><i /><i /><i /></div> :
        turn.status === "completed" && <p className="answer-placeholder">No answer for this turn.</p>}
    <TurnMaterials ids={turn.materialIds} materials={materials} />
    <TurnAttachments refs={turn.attachments} describe={describe} />
  </>;
});
