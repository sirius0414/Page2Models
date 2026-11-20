import { authorizePageForSend, type PageInfo } from "../pages/bridge";
import { credentials, connectionEndpoint, SEARCH_CREDENTIAL_ID, type ConnectionRevision } from "../providers/connections";
import { ExecutionError, type TurnMode } from "./types";

export async function requireApiPermission(connection: ConnectionRevision): Promise<void> {
  const endpoint = new URL(connectionEndpoint(connection));
  if (!await chrome.permissions.contains({ origins: [`${endpoint.protocol}//${endpoint.hostname}/*`] })) {
    throw new ExecutionError("api_permission_required");
  }
}

/** Check the frozen connection's search configuration and authorize the document shown at Send. */
export async function authorizeSend(page: PageInfo, connection: ConnectionRevision | undefined, mode: TurnMode, externalEnabled: boolean): Promise<void> {
  const usesBrave = mode === "think" && connection !== undefined;
  if (usesBrave) {
    if (!connection.toolsEnabled) throw new ExecutionError("think_tools_unavailable");
    if (!credentials.has(SEARCH_CREDENTIAL_ID)) throw new ExecutionError("think_search_unconfigured");
    if (!externalEnabled) throw new ExecutionError("think_read_permission_required");
  }
  // Start the document prompt within the Send gesture, before asynchronous permission checks.
  await authorizePageForSend(page);
  if (connection) await requireApiPermission(connection);
  if (usesBrave && !await chrome.permissions.contains({ origins: ["https://*/*"] })) {
    throw new ExecutionError("think_read_permission_required");
  }
}
