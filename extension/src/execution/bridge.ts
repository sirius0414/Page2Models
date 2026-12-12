import type { AttachmentRef, SharedPage } from "../materials/attachments";
import type { DocumentIdentity, DraftState, MaterialSnapshot } from "../materials/types";
import type { ConnectionRevision } from "../providers/connections";
import type { ReasoningEffort } from "../providers/reasoning";
import { ExecutionError, type TurnMode, type TurnRecord } from "./types";

export interface StartWorkerTurnInput {
  requestId: string;
  sessionId: string;
  connection: ConnectionRevision;
  mode: TurnMode;
  reasoningEffort?: ReasoningEffort;
  prompt: string;
  materials: MaterialSnapshot[];
  pageIdentities?: DocumentIdentity[];
  attachments?: AttachmentRef[];
  sharedPages?: SharedPage[];
}

export type ExecutionChangedEvent = {
  channel: "page2models.execution.changed";
  runningSessionIds: string[];
} & (
  | { type: "turn_changed"; sessionId: string; turn: TurnRecord }
  | { type: "draft_cleared"; sessionId: string; nextDraft: DraftState }
  | { type: "turn_finished"; sessionId: string; turnId: string; status: TurnRecord["status"]; errorCode?: string }
  | { type: "running_changed" }
);

export async function executionRequest<T>(type: string, data: object = {}): Promise<T> {
  if (!globalThis.chrome?.runtime?.id) throw new ExecutionError("page_bridge_unavailable");
  const response = await chrome.runtime.sendMessage({ ...data, channel: "page2models.execution", version: 1, type })
    .catch(() => undefined);
  if (response?.ok !== true) throw new ExecutionError(response?.error ?? "page_bridge_unavailable");
  return response.value as T;
}

export function getExecutionStatus(): Promise<{ ready: boolean; runningSessionIds: string[] }> {
  return executionRequest("status");
}

export function startWorkerTurn(payload: StartWorkerTurnInput): Promise<{ started: true; runningSessionIds: string[]; nextDraft: DraftState }> {
  return executionRequest("run_turn", { payload });
}

export function cancelWorkerTurn(sessionId?: string): Promise<{ runningSessionIds: string[] }> {
  return executionRequest("cancel_turn", { sessionId });
}

export function subscribeExecutionChanges(callback: (event: ExecutionChangedEvent) => void): () => void {
  const listener = (message: unknown, sender: chrome.runtime.MessageSender) => {
    if (sender.id === chrome.runtime.id && !sender.tab && message && typeof message === "object" &&
        "channel" in message && message.channel === "page2models.execution.changed") callback(message as ExecutionChangedEvent);
  };
  chrome.runtime.onMessage.addListener(listener);
  return () => chrome.runtime.onMessage.removeListener(listener);
}
