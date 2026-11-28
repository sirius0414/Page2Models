import { authorizePageForSend, type PageInfo } from "../pages/bridge";
import { connectionEndpoint, type ConnectionRevision } from "../providers/connections";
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
export async function authorizeSend(page: PageInfo, connection: ConnectionRevision | undefined, mode: TurnMode, requestApiHost = false): Promise<void> {
  if (connection && connection.protocol !== "responses") throw new ExecutionError("legacy_connection_read_only");
  if (mode === "think" && connection && !connection.toolsEnabled) throw new ExecutionError("think_tools_unavailable");
  await authorizePageForSend(page, requestApiHost && connection ? apiOriginPattern(connection) : undefined);
  if (connection) await requireApiPermission(connection);
}
