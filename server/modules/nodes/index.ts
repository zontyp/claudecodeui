import type { IncomingMessage } from 'node:http';

import type { Request } from 'express';
import type { WebSocket } from 'ws';

import { createNodeChatMux } from './services/node-chat-mux.service.js';
import { HUB_REQUEST_HEADER } from './services/node-client.service.js';
import { createNodeOwnershipRegistry } from './services/node-ownership.service.js';
import { loadConfiguredNodes } from './services/nodes-config.service.js';
import { fetchRemoteProjects, fetchRemoteRunningSessions } from './services/remote-projects.service.js';

// createNodeProxyMiddleware: used by the server entrypoint to forward requests for other servers' projects and sessions.
export { createNodeProxyMiddleware } from './node-proxy.middleware.js';

// How long the merged project list waits for each other server.
const REMOTE_PROJECT_LIST_TIMEOUT_MS = 5_000;
// The sidebar polls running sessions every few seconds, so a slow server is skipped sooner.
const REMOTE_RUNNING_SESSIONS_TIMEOUT_MS = 2_000;
// How long a forwarded request waits for the other server to start answering.
export const NODE_PROXY_HEADERS_TIMEOUT_MS = 30_000;

// Read once at startup from ~/.cloudcli/nodes.json (or CLOUDCLI_NODES_FILE); restart to apply changes.
export const configuredNodes = loadConfiguredNodes();
export const nodeOwnership = createNodeOwnershipRegistry();

if (configuredNodes.length > 0) {
  console.log(`[nodes] Multi-server hub: ${configuredNodes.map((node) => node.name).join(', ')}`);
}

/**
 * Returns the hub's own projects followed by every other server's projects,
 * used by GET /api/projects. Returns the local list unchanged when no servers
 * are configured, or when the request itself comes from another hub.
 */
export async function appendRemoteProjects<LocalProject>(
  localProjects: LocalProject[],
  req: Request,
): Promise<Array<LocalProject | Record<string, unknown>>> {
  if (configuredNodes.length === 0 || req.get(HUB_REQUEST_HEADER)) {
    return localProjects;
  }

  const remoteProjects = await fetchRemoteProjects({
    nodes: configuredNodes,
    ownership: nodeOwnership,
    timeoutMs: REMOTE_PROJECT_LIST_TIMEOUT_MS,
  });
  return [...localProjects, ...remoteProjects];
}

/**
 * Returns the hub's own running sessions followed by every other server's,
 * used by GET /api/providers/sessions/running so busy indicators cover all
 * servers. Returns the local list unchanged when no servers are configured, or
 * when the request itself comes from another hub.
 */
export async function appendRemoteRunningSessions<LocalRunningSession>(
  localRunningSessions: LocalRunningSession[],
  req: Request,
): Promise<Array<LocalRunningSession | Record<string, unknown>>> {
  if (configuredNodes.length === 0 || req.get(HUB_REQUEST_HEADER)) {
    return localRunningSessions;
  }

  const remoteRunningSessions = await fetchRemoteRunningSessions({
    nodes: configuredNodes,
    ownership: nodeOwnership,
    timeoutMs: REMOTE_RUNNING_SESSIONS_TIMEOUT_MS,
  });
  return [...localRunningSessions, ...remoteRunningSessions];
}

/**
 * Returns the chat frame router for one browser socket, used by the WebSocket
 * server on every /ws connection. Returns undefined when no servers are
 * configured, so a single-server install opens no extra sockets, and for a
 * connection from another hub, so two hubs listing each other do not open
 * sockets to each other without end.
 */
export function createChatFrameRouter(
  browserSocket: WebSocket,
  request: IncomingMessage,
): ((frame: Record<string, unknown>) => boolean) | undefined {
  if (configuredNodes.length === 0 || request.headers[HUB_REQUEST_HEADER]) {
    return undefined;
  }
  const nodeChatMux = createNodeChatMux({ browserSocket, nodes: configuredNodes, ownership: nodeOwnership });
  return nodeChatMux.routeIncomingFrame;
}
