import { authorizePageForSend, type PageInfo } from "../pages/bridge";
import { connectionEndpoint, type ConnectionRevision } from "../providers/connections";
import { ExecutionError, type TurnMode } from "./types";

export async function requireApiPermission(connection: ConnectionRevision): Promise<void> {
  const endpoint = new URL(connectionEndpoint(connection));
  if (!await chrome.permissions.contains({ origins: [`${endpoint.protocol}//${endpoint.hostname}/*`] })) {
    throw new ExecutionError("api_permission_required");
  }
}

export function validateSendConnection(connection: ConnectionRevision | undefined, mode: TurnMode): void {
  if (connection && connection.protocol !== "responses") throw new ExecutionError("legacy_connection_read_only");
  if (mode === "think" && connection && !connection.toolsEnabled) throw new ExecutionError("think_tools_unavailable");
}

/** Start browser document authorization while the user gesture is active. */
export async function authorizeSend(page: PageInfo, connection: ConnectionRevision | undefined, mode: TurnMode): Promise<void> {
  validateSendConnection(connection, mode);
  await authorizePageForSend(page);
  if (connection) await requireApiPermission(connection);
}
