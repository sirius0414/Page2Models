/** Closed history schemas and input snapshots shared by the runner and repository. */
import { isReasoningEffort, type ReasoningEffort } from "../providers/reasoning";
import { MAX_REQUEST_ATTACHMENT_BYTES, snapshotAttachments, type AttachmentRef } from "../materials/attachments";
import { snapshotPageIdentities, snapshotDocumentIdentity, snapshotMaterials, type DocumentIdentity, type MaterialSnapshot } from "../materials/types";
import { ExecutionError } from "./failure-codes";
export { ExecutionError } from "./failure-codes";

export type TurnStatus = "queued" | "running" | "completed" | "cancelled" | "failed" | "interrupted";
/** Fast uses supplied context; Think may request registered read-only tools. */
export type TurnMode = "fast" | "think";
/** Interpret legacy records without a mode as Fast and reject unknown values. */
export function turnMode(value?: TurnMode): TurnMode {
  if (value === undefined) return "fast";
  if (value !== "fast" && value !== "think") throw new ExecutionError("invalid_turn_mode");
  return value;
}

/** Immutable routing identity for a conversation; contains identifiers, never credentials. */
export interface SessionBinding {
  connectionRevisionId: string;
  modelId: string;
  accountRegistrationId: string;
}

/** Send-time input copied before asynchronous work can observe later UI mutations. */
export interface TurnInput {
  requestId: string;
  sessionId: string;
  binding: SessionBinding;
  prompt: string;
  mode?: TurnMode;
  reasoningEffort?: ReasoningEffort;
  materialIds?: string[];
  materials?: MaterialSnapshot[];
  pageIdentity?: DocumentIdentity;
  pageIdentities?: DocumentIdentity[];
  attachments?: AttachmentRef[];
}

/** Conversation metadata, with activity timestamps for listing recent sessions first. */
export interface SessionRecord {
  id: string;
  binding: SessionBinding;
  title: string;
  createdAt: number;
  updatedAt: number;
}

/** Materialized turn state updated atomically alongside its ordered event history. */
export interface TurnRecord {
  id: string;
  requestId: string;
  sessionId: string;
  binding: SessionBinding;
  prompt: string;
  mode?: TurnMode;
  reasoningEffort?: ReasoningEffort;
  materialIds: string[];
  pageIdentity?: DocumentIdentity;
  pageIdentities?: DocumentIdentity[];
  attachments?: AttachmentRef[];
  citationIds?: string[];
  output: string;
  status: TurnStatus;
  eventSeq: number;
  createdAt: number;
  updatedAt: number;
  errorCode?: string;
}

/** Append-only transition; eventSeq is contiguous within one turn. */
export interface TurnEvent {
  protocolVersion: 1;
  requestId: string;
  sessionId: string;
  turnId: string;
  eventSeq: number;
  type: "created" | "started" | "delta" | "completed" | "cancelled" | "failed" | "interrupted";
  at: number;
  delta?: string;
  errorCode?: string;
}

/** Terminal turns cannot accept additional output or resume provider execution. */
export function isTerminal(status: TurnStatus): boolean {
  return ["completed", "cancelled", "failed", "interrupted"].includes(status);
}

/** The provider receives each replayed attachment again, even when its file was reused. */
export function checkAttachmentBudget(turns: readonly TurnRecord[], draft: readonly AttachmentRef[]): void {
  let bytes = draft.reduce((sum, file) => sum + file.size, 0);
  for (const turn of turns) {
    if (turn.status === "completed") for (const file of turn.attachments ?? []) bytes += file.size;
  }
  if (bytes > MAX_REQUEST_ATTACHMENT_BYTES) throw new ExecutionError("attachment_budget_exceeded");
}

/** All routing identifiers must agree before history can join an existing session. */
export function sameBinding(a: SessionBinding, b: SessionBinding): boolean {
  return a.connectionRevisionId === b.connectionRevisionId && a.modelId === b.modelId && a.accountRegistrationId === b.accountRegistrationId;
}

// Deliberately project a closed schema. Configuration objects or credential fields
// accidentally attached by a caller never enter the history database.
export function snapshotInput(input: TurnInput): TurnInput & { materialIds: string[] } {
  const string = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max;
  if (!string(input.requestId, 200) || !string(input.sessionId, 200) || !input.binding ||
      !string(input.binding.connectionRevisionId, 200) || !string(input.binding.modelId, 200) ||
      !string(input.binding.accountRegistrationId, 200) || !string(input.prompt, 100_000) ||
      (input.reasoningEffort !== undefined && !isReasoningEffort(input.reasoningEffort)) ||
      (input.materialIds !== undefined && (!Array.isArray(input.materialIds) || input.materialIds.length > 100 || input.materialIds.some(id => !string(id, 200))))) {
    throw new ExecutionError("invalid_turn_input");
  }
  const materials = snapshotMaterials(input.materials);
  const materialIds = input.materialIds ? [...input.materialIds] : materials.map(material => material.id);
  if (new Set(materialIds).size !== materialIds.length || materials.some(material => !materialIds.includes(material.id))) throw new ExecutionError("invalid_turn_input");
  return {
    requestId: input.requestId, sessionId: input.sessionId, prompt: input.prompt, mode: turnMode(input.mode),
    ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
    binding: {
      connectionRevisionId: input.binding.connectionRevisionId,
      modelId: input.binding.modelId,
      accountRegistrationId: input.binding.accountRegistrationId,
    },
    materialIds,
    ...(materials.length ? { materials } : {}),
    ...(input.pageIdentities !== undefined ? { pageIdentities: snapshotPageIdentities(input.pageIdentities) } : {}),
    ...(input.attachments !== undefined ? { attachments: snapshotAttachments(input.attachments) } : {}),
    ...(input.pageIdentity ? { pageIdentity: snapshotDocumentIdentity(input.pageIdentity) } : {}),
  };
}

