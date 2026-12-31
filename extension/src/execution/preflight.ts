import { authorizePageForSend, type PageInfo } from "../pages/bridge";
import { authorizeSelectedPages } from "../pages/sidebar-bridge";
import type { MaterialSnapshot } from "../materials/types";
import { connectionEndpoint, isReadOnlyConnection, type ConnectionRevision } from "../providers/connections";
import { ExecutionError, type TurnMode } from "./types";

function apiOriginPattern(connection: ConnectionRevision): string {
  const endpoint = new URL(connectionEndpoint(connection));
  return `${endpoint.protocol}//${endpoint.hostname}/*`;
}

export function hasApiPermission(connection: ConnectionRevision): Promise<boolean> {
  return chrome.permissions.contains({ origins: [apiOriginPattern(connection)] });
}

export async function requireApiPermission(connection: ConnectionRevision): Promise<void> {
  if (!await hasApiPermission(connection)) {
    throw new ExecutionError("api_permission_required");
  }
}

/** Start browser document authorization while the user gesture is active. */
export async function authorizeSend(pages: PageInfo | PageInfo[], connection: ConnectionRevision, mode: TurnMode, requestApiHost = false): Promise<void> {
  if (isReadOnlyConnection(connection)) throw new ExecutionError("legacy_connection_read_only");
  if (mode === "think" && (connection.protocol !== "responses" || !connection.toolsEnabled)) throw new ExecutionError("think_tools_unavailable");
  const apiHost = requestApiHost ? apiOriginPattern(connection) : undefined;
  if (Array.isArray(pages)) await authorizeSelectedPages(pages, apiHost);
  else await authorizePageForSend(pages, apiHost);
  await requireApiPermission(connection);
}

/** Preserve explicit quotes on a capture budget failure. All other failures stop the send. */
export function selectionFallback(error: unknown, materials: MaterialSnapshot[]): MaterialSnapshot[] {
  if (!(error instanceof ExecutionError) || !["page_budget_exceeded", "page_node_budget_exceeded"].includes(error.code)) throw error;
  const selections = materials.filter(item => item.kind === "selection");
  if (!selections.length) throw error;
  return selections;
}
