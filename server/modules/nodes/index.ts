import type { Request } from 'express';

import { HUB_REQUEST_HEADER } from './services/node-client.service.js';
import { createNodeOwnershipRegistry } from './services/node-ownership.service.js';
import { loadConfiguredNodes } from './services/nodes-config.service.js';
import { fetchRemoteProjects } from './services/remote-projects.service.js';

// createNodeProxyMiddleware: used by the server entrypoint to forward requests for other servers' projects and sessions.
export { createNodeProxyMiddleware } from './node-proxy.middleware.js';

// How long the merged project list waits for each other server.
const REMOTE_PROJECT_LIST_TIMEOUT_MS = 5_000;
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
