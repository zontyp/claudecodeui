import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

import type { NextFunction, Request, Response } from 'express';
import type { WebSocket } from 'ws';

import { createNodeChatMux } from './services/node-chat-mux.service.js';
import { HUB_REQUEST_HEADER } from './services/node-client.service.js';
import { createNodeOwnershipRegistry } from './services/node-ownership.service.js';
import { type ConfiguredNode, loadConfiguredNodes } from './services/nodes-config.service.js';
import { fetchRemoteProjects, fetchRemoteRecentConversations, fetchRemoteRunningSessions } from './services/remote-projects.service.js';
import { createTailnetPeerDirectory, readTailscaleStatus } from './services/tailnet-peers.service.js';

// createNodeProxyMiddleware: used by the server entrypoint to forward requests for other servers' projects and sessions.
export { createNodeProxyMiddleware } from './node-proxy.middleware.js';

// How long the merged project list waits for each other server.
const REMOTE_PROJECT_LIST_TIMEOUT_MS = 5_000;
// The sidebar polls running sessions every few seconds, so a slow server is skipped sooner.
const REMOTE_RUNNING_SESSIONS_TIMEOUT_MS = 2_000;
// The Conversations list loads on open and on scroll, like the project list.
const REMOTE_RECENT_CONVERSATIONS_TIMEOUT_MS = 5_000;
// The most a server hands out in one recent-conversations page (its `limit` cap).
const REMOTE_RECENT_CONVERSATIONS_MAX_LIMIT = 100;
// How long a forwarded request waits for the other server to start answering.
export const NODE_PROXY_HEADERS_TIMEOUT_MS = 30_000;
// How often the tailnet is re-read for servers that joined or left.
const TAILNET_REFRESH_INTERVAL_MS = 15_000;

// Read once at startup from ~/.cloudcli/nodes.json (or CLOUDCLI_NODES_FILE); restart to apply changes.
const fileNodes = loadConfiguredNodes();

/**
 * Tailnet mode (CLOUDCLI_TAILNET=1): every machine on the user's Tailscale
 * network carrying CLOUDCLI_TAILNET_TAG (default `tag:cloudcli`) is a server
 * this hub shows, and may act as a hub towards this server — no nodes file, no
 * shared secrets. Off by default, so a plain install behaves as before.
 */
const isTailnetMode = process.env.CLOUDCLI_TAILNET === '1';
const tailnetDirectory = isTailnetMode
  ? createTailnetPeerDirectory({
      tag: process.env.CLOUDCLI_TAILNET_TAG || 'tag:cloudcli',
      port: Number.parseInt(process.env.CLOUDCLI_TAILNET_NODE_PORT || process.env.SERVER_PORT || '3001', 10),
      readStatus: () => readTailscaleStatus(process.env.CLOUDCLI_TAILSCALE_BIN || 'tailscale'),
      refreshIntervalMs: TAILNET_REFRESH_INTERVAL_MS,
    })
  : null;
void tailnetDirectory?.refresh();

/**
 * Returns every server this hub shows: the nodes file first, then tailnet
 * peers whose id the file does not already use. Read on every request, since
 * tailnet servers come and go.
 */
function listNodes(): ConfiguredNode[] {
  if (!tailnetDirectory) {
    return fileNodes;
  }
  const fileNodeIds = new Set(fileNodes.map((node) => node.id));
  return [...fileNodes, ...tailnetDirectory.listNodes().filter((node) => !fileNodeIds.has(node.id))];
}

/** True when this server may route to other servers now or later, so per-socket routing is worth setting up. */
const mayHaveOtherServers = (): boolean => isTailnetMode || fileNodes.length > 0;

// nodeDirectory: used by the server entrypoint to give the proxy middleware the current server list.
export const nodeDirectory = { listNodes };
export const nodeOwnership = createNodeOwnershipRegistry();

if (fileNodes.length > 0) {
  console.log(`[nodes] Multi-server hub: ${fileNodes.map((node) => node.name).join(', ')}`);
}
if (isTailnetMode) {
  console.log('[nodes] Tailnet mode: servers are found on Tailscale and trusted by address');
}

/**
 * Returns true when a request comes from another CloudCLI hub on this user's
 * tailnet: tailnet mode is on, the request says it is a hub request, and its
 * source address belongs to a peer carrying the CloudCLI tag. Used by the auth
 * module to let such a hub in without a token. Tailscale authenticates every
 * packet, so a peer's address cannot be spoofed from outside the tailnet.
 */
export function isTrustedTailnetHubRequest(remoteAddress: string | undefined, headers: IncomingHttpHeaders): boolean {
  if (!tailnetDirectory || !headers[HUB_REQUEST_HEADER]) {
    return false;
  }
  return tailnetDirectory.isTrustedAddress(remoteAddress);
}

/**
 * Middleware for GET /health, used by the server entrypoint: lets the Pekzho
 * launcher page check from the user's browser whether this machine is up.
 * Chrome asks permission before a public page reaches a private address (a
 * tailnet one), so the preflight is answered with
 * Access-Control-Allow-Private-Network. Only /health gets this.
 */
export function allowPrivateNetworkHealthChecks(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'OPTIONS' && req.get('access-control-request-private-network') === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  next();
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
  const nodes = listNodes();
  if (nodes.length === 0 || req.get(HUB_REQUEST_HEADER)) {
    return localProjects;
  }

  const remoteProjects = await fetchRemoteProjects({
    nodes,
    ownership: nodeOwnership,
    timeoutMs: REMOTE_PROJECT_LIST_TIMEOUT_MS,
  });
  return [...withLocalMachineName(localProjects), ...remoteProjects];
}

/**
 * Returns this machine's own name for labels: its tailnet name, else
 * CLOUDCLI_NODE_NAME, else '' (no label).
 */
function localMachineName(): string {
  return tailnetDirectory?.selfName() || process.env.CLOUDCLI_NODE_NAME?.trim() || '';
}

/**
 * Labels this hub's own projects or conversations with its machine name, so
 * that once other servers are listed every row says where it lives. Only the
 * name is set, never `nodeId`: the client routes by `nodeId`, and these stay local.
 */
function withLocalMachineName<Item>(items: Item[]): Array<Item | (Item & { nodeName: string })> {
  const nodeName = localMachineName();
  return nodeName ? items.map((item) => ({ ...item, nodeName })) : items;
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
  const nodes = listNodes();
  if (nodes.length === 0 || req.get(HUB_REQUEST_HEADER)) {
    return localRunningSessions;
  }

  const remoteRunningSessions = await fetchRemoteRunningSessions({
    nodes,
    ownership: nodeOwnership,
    timeoutMs: REMOTE_RUNNING_SESSIONS_TIMEOUT_MS,
  });
  return [...localRunningSessions, ...remoteRunningSessions];
}

/** One page of the Conversations list, as GET /api/providers/sessions/recent answers it. */
type RecentConversationsPage<Conversation> = {
  conversations: Conversation[];
  total: number;
  hasMore: boolean;
};

/**
 * Returns one page of the Conversations list across every server, used by
 * GET /api/providers/sessions/recent: the hub's own conversations and each
 * other server's newest ones, merged newest first, then cut to the page.
 *
 * Each server is asked for its first `offset + limit` conversations (at most
 * the 100 a server hands out per page), so pages are exact for the first 100
 * conversations of every server; deeper pages may leave out another server's
 * older conversations. Returns the local page unchanged when no servers are
 * configured, or when the request itself comes from another hub.
 */
export async function mergeRemoteRecentConversations<Conversation extends { lastActivity?: unknown }>(
  readLocalPage: (limit: number, offset: number) => RecentConversationsPage<Conversation>,
  req: Request,
  limit: number,
  offset: number,
): Promise<RecentConversationsPage<Conversation | Record<string, unknown>>> {
  const nodes = listNodes();
  if (nodes.length === 0 || req.get(HUB_REQUEST_HEADER)) {
    return readLocalPage(limit, offset);
  }

  const window = offset + limit;
  const localWindow = readLocalPage(window, 0);
  const remote = await fetchRemoteRecentConversations({
    nodes,
    ownership: nodeOwnership,
    timeoutMs: REMOTE_RECENT_CONVERSATIONS_TIMEOUT_MS,
    limit: Math.min(window, REMOTE_RECENT_CONVERSATIONS_MAX_LIMIT),
  });

  const merged = [...withLocalMachineName(localWindow.conversations), ...remote.conversations]
    .sort((left, right) => readActivityTime(right.lastActivity) - readActivityTime(left.lastActivity));
  const conversations = merged.slice(offset, offset + limit);
  const total = localWindow.total + remote.total;
  return { conversations, total, hasMore: offset + conversations.length < total };
}

/**
 * Returns a conversation's last activity as epoch milliseconds, 0 when unknown.
 * Session rows store UTC as "YYYY-MM-DD HH:MM:SS" with no zone, which Date
 * would read as local time, so that shape is read as UTC explicitly.
 */
function readActivityTime(lastActivity: unknown): number {
  if (typeof lastActivity !== 'string' || !lastActivity) {
    return 0;
  }
  const isoTimestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(lastActivity)
    ? `${lastActivity.replace(' ', 'T')}Z`
    : lastActivity;
  const time = Date.parse(isoTimestamp);
  return Number.isFinite(time) ? time : 0;
}

/**
 * Returns the chat frame router for one browser socket, used by the WebSocket
 * server on every /ws connection. Returns undefined when this server can never
 * have other servers, so a single-server install opens no extra sockets, and
 * for a connection from another hub, so two hubs listing each other do not
 * open sockets to each other without end.
 */
export function createChatFrameRouter(
  browserSocket: WebSocket,
  request: IncomingMessage,
): ((frame: Record<string, unknown>) => boolean) | undefined {
  if (!mayHaveOtherServers() || request.headers[HUB_REQUEST_HEADER]) {
    return undefined;
  }
  const nodeChatMux = createNodeChatMux({ browserSocket, listNodes, ownership: nodeOwnership });
  return nodeChatMux.routeIncomingFrame;
}
