import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

import type { NextFunction, Request, RequestHandler, Response as ExpressResponse } from 'express';

import type { NodeOwnershipRegistry } from '@/modules/nodes/services/node-ownership.service.js';
import { requestFromNode } from '@/modules/nodes/services/node-client.service.js';
import type { ConfiguredNode } from '@/modules/nodes/services/nodes-config.service.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A remote project's session page lists sessions the hub has not seen yet.
const PROJECT_SESSIONS_PAGE_PATTERN = /^\/api\/projects\/[^/]+\/sessions(?:\?|$)/;

/**
 * Names the server a request is for when it carries no id to route by, such
 * as creating a session from a project path. `local` means the hub itself.
 */
export const TARGET_NODE_HEADER = 'x-cloudcli-node';
const LOCAL_NODE_ID = 'local';

// Hop-by-hop headers belong to one connection, and the hub's own login must
// never leave the hub.
const REQUEST_HEADERS_NOT_FORWARDED = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'expect',
  'proxy-connection', 'te', 'trailer', 'content-length',
  'authorization', 'cookie', 'x-api-key',
  // A node that is itself a hub must not reroute what was meant for it.
  TARGET_NODE_HEADER,
]);

// Node's fetch has already decoded the body, so its length and encoding no
// longer apply. A node's token refresh, auth error or cookie would overwrite
// or end the browser's hub login.
const RESPONSE_HEADERS_NOT_FORWARDED = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length',
  'x-refreshed-token', 'x-auth-error', 'set-cookie',
]);

type NodeProxyOptions = {
  /** Returns the servers to forward to, read on every request: tailnet servers come and go. */
  listNodes: () => ConfiguredNode[];
  ownership: NodeOwnershipRegistry;
  /** The hub's own login check, run before anything is forwarded. */
  authenticate: RequestHandler;
  headersTimeoutMs: number;
};

/**
 * Returns middleware, mounted on `/api`, that forwards a request to the node
 * named by its X-CloudCLI-Node header, or else to the node owning a project or
 * session id found in its path or query string. Requests for no remote node
 * fall through to the hub's own routes unchanged; a header naming a server
 * that is not configured is refused with 400.
 */
export function createNodeProxyMiddleware(options: NodeProxyOptions): RequestHandler {
  return (req: Request, res: ExpressResponse, next: NextFunction) => {
    const nodesById = new Map(options.listNodes().map((node) => [node.id, node]));
    if (nodesById.size === 0) {
      next();
      return;
    }

    const targetNodeId = req.get(TARGET_NODE_HEADER);
    let ownerNodeId: string | undefined;
    if (targetNodeId) {
      if (targetNodeId !== LOCAL_NODE_ID && !nodesById.has(targetNodeId)) {
        res.status(400).json({ error: `Unknown server "${targetNodeId}"` });
        return;
      }
      ownerNodeId = targetNodeId;
    } else {
      ownerNodeId = findRemoteOwnerNodeId(req, options.ownership);
    }

    const ownerNode = ownerNodeId ? nodesById.get(ownerNodeId) : undefined;
    if (!ownerNode) {
      next();
      return;
    }

    options.authenticate(req, res, (authError?: unknown) => {
      if (authError) {
        next(authError);
        return;
      }
      void forwardToNode(req, res, ownerNode, options);
    });
  };
}

/** Returns the owner of the first known remote id in the path segments or query values, if any. */
function findRemoteOwnerNodeId(req: Request, ownership: NodeOwnershipRegistry): string | undefined {
  const candidateIds = [
    ...req.path.split('/').map(safeDecodeURIComponent),
    ...Object.values(req.query).flat().filter((value): value is string => typeof value === 'string'),
  ];

  for (const candidateId of candidateIds) {
    if (!UUID_PATTERN.test(candidateId)) {
      continue;
    }
    const ownerNodeId = ownership.findOwnerNodeId(candidateId);
    if (ownerNodeId) {
      return ownerNodeId;
    }
  }
  return undefined;
}

function safeDecodeURIComponent(pathSegment: string): string {
  try {
    return decodeURIComponent(pathSegment);
  } catch {
    return pathSegment;
  }
}

async function forwardToNode(
  req: Request,
  res: ExpressResponse,
  node: ConfiguredNode,
  options: NodeProxyOptions,
): Promise<void> {
  const forwardedHeaders: Record<string, string> = {};
  for (const [headerName, headerValue] of Object.entries(req.headers)) {
    if (REQUEST_HEADERS_NOT_FORWARDED.has(headerName) || headerValue === undefined) {
      continue;
    }
    forwardedHeaders[headerName] = Array.isArray(headerValue) ? headerValue.join(', ') : headerValue;
  }

  const hasRequestBody = req.method !== 'GET' && req.method !== 'HEAD';
  let nodeResponse: Response;
  try {
    nodeResponse = await requestFromNode(node, req.originalUrl, {
      method: req.method,
      headers: forwardedHeaders,
      body: hasRequestBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : null,
      headersTimeoutMs: options.headersTimeoutMs,
    });
  } catch (error) {
    console.warn(`[nodes] Forwarding ${req.method} ${req.path} to ${node.name} failed:`, (error as Error).message);
    res.status(502).json({ error: `Server "${node.name}" is unreachable` });
    return;
  }

  if (nodeResponse.status === 401) {
    // Passing the 401 on would read as the hub login having expired.
    await nodeResponse.body?.cancel();
    const howToFix = node.jwtSecret
      ? 'check its jwtSecret and userId'
      : 'check it runs with CLOUDCLI_TAILNET=1 and this hub carries the CloudCLI Tailscale tag';
    res.status(502).json({ error: `Server "${node.name}" rejected the hub's credentials; ${howToFix}` });
    return;
  }

  res.status(nodeResponse.status);
  nodeResponse.headers.forEach((headerValue, headerName) => {
    if (!RESPONSE_HEADERS_NOT_FORWARDED.has(headerName)) {
      res.setHeader(headerName, headerValue);
    }
  });

  if (nodeResponse.ok && PROJECT_SESSIONS_PAGE_PATTERN.test(req.originalUrl)) {
    const sessionsPageText = await nodeResponse.text();
    recordSessionsFromPage(sessionsPageText, node.id, options.ownership);
    res.send(sessionsPageText);
    return;
  }

  if (!nodeResponse.body) {
    res.end();
    return;
  }
  const responseStream = Readable.fromWeb(nodeResponse.body as NodeReadableStream<Uint8Array>);
  responseStream.on('error', (error) => {
    console.warn(`[nodes] Response from ${node.name} broke off:`, error.message);
    res.destroy(error);
  });
  responseStream.pipe(res);
}

function recordSessionsFromPage(sessionsPageText: string, nodeId: string, ownership: NodeOwnershipRegistry): void {
  try {
    const sessionsPage = JSON.parse(sessionsPageText) as { sessions?: unknown };
    ownership.recordSessions(nodeId, sessionsPage.sessions);
  } catch {
    // Not JSON: nothing to learn, and the body is still passed on as it came.
  }
}
