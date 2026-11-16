export type TurnStatus = "queued" | "running" | "completed" | "cancelled" | "failed" | "interrupted";
export type TurnMode = "fast" | "think";
export function turnMode(value?: TurnMode): TurnMode {
  if (value === undefined) return "fast";
  if (value !== "fast" && value !== "think") throw new ExecutionError("invalid_turn_mode");
  return value;
}

export interface SessionBinding {
  connectionRevisionId: string;
  modelId: string;
  accountRegistrationId: string;
}

export interface TurnInput {
  requestId: string;
  sessionId: string;
  binding: SessionBinding;
  prompt: string;
  mode?: TurnMode;
  materialIds?: string[];
  materials?: MaterialSnapshot[];
  pageIdentity?: DocumentIdentity;
}

export interface SessionRecord {
  id: string;
  binding: SessionBinding;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface TurnRecord {
  id: string;
  requestId: string;
  sessionId: string;
  binding: SessionBinding;
  prompt: string;
  mode?: TurnMode;
  materialIds: string[];
  pageIdentity?: DocumentIdentity;
  citationIds?: string[];
  output: string;
  status: TurnStatus;
  eventSeq: number;
  createdAt: number;
  updatedAt: number;
  errorCode?: string;
}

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

export class ExecutionError extends Error {
  constructor(public readonly code: string) { super(code); this.name = "ExecutionError"; }
}

export function isTerminal(status: TurnStatus): boolean {
  return ["completed", "cancelled", "failed", "interrupted"].includes(status);
}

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
      (input.materialIds !== undefined && (!Array.isArray(input.materialIds) || input.materialIds.length > 100 || input.materialIds.some(id => !string(id, 200))))) {
    throw new ExecutionError("invalid_turn_input");
  }
  const materials = snapshotMaterials(input.materials);
  const materialIds = input.materialIds ? [...input.materialIds] : materials.map(material => material.id);
  if (new Set(materialIds).size !== materialIds.length || materials.some(material => !materialIds.includes(material.id))) throw new ExecutionError("invalid_turn_input");
  return {
    requestId: input.requestId, sessionId: input.sessionId, prompt: input.prompt, mode: turnMode(input.mode),
    binding: {
      connectionRevisionId: input.binding.connectionRevisionId,
      modelId: input.binding.modelId,
      accountRegistrationId: input.binding.accountRegistrationId,
    },
    materialIds,
    ...(materials.length ? { materials } : {}),
    ...(input.pageIdentity ? { pageIdentity: snapshotDocumentIdentity(input.pageIdentity) } : {}),
  };
}
import { snapshotDocumentIdentity, snapshotMaterials, type DocumentIdentity, type MaterialSnapshot } from "../materials/types";

