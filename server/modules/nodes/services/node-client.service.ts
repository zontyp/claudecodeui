import jwt from 'jsonwebtoken';

import type { ConfiguredNode } from '@/modules/nodes/services/nodes-config.service.js';

/**
 * Marks a request as coming from a hub. A node that is itself a hub must not
 * fan out again on such a request, or two hubs pointing at each other would
 * loop.
 */
export const HUB_REQUEST_HEADER = 'x-cloudcli-hub-request';

// Short enough that a token leaked from a node's logs is useless soon after.
const NODE_TOKEN_LIFETIME = '5m';

/**
 * Returns a login token the node accepts: signed with the node's own
 * JWT_SECRET for its user, exactly as the node's login route would issue one.
 * Returns null for a tailnet node, which needs no token. Used by this module's
 * requests and by the chat mux's socket handshake.
 */
export function createNodeAuthToken(node: ConfiguredNode): string | null {
  if (!node.jwtSecret) {
    return null;
  }
  return jwt.sign({ userId: node.userId, username: 'cloudcli-hub' }, node.jwtSecret, {
    expiresIn: NODE_TOKEN_LIFETIME,
  });
}

type NodeRequestOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: ReadableStream<Uint8Array> | null;
  /** Gives up if the node has not started answering within this time. A streamed body may run longer. */
  headersTimeoutMs: number;
};

/**
 * Sends one request to a node with a fresh node token, and returns the node's
 * response once its headers arrive. Rejects when the node is unreachable or
 * too slow to start answering.
 */
export async function requestFromNode(
  node: ConfiguredNode,
  pathWithQuery: string,
  options: NodeRequestOptions,
): Promise<Response> {
  const abortController = new AbortController();
  const headersTimer = setTimeout(() => abortController.abort(), options.headersTimeoutMs);

  const nodeAuthToken = createNodeAuthToken(node);
  try {
    return await fetch(`${node.url}${pathWithQuery}`, {
      method: options.method ?? 'GET',
      headers: {
        ...options.headers,
        ...(nodeAuthToken ? { Authorization: `Bearer ${nodeAuthToken}` } : {}),
        [HUB_REQUEST_HEADER]: '1',
      },
      body: options.body ?? undefined,
      // Required by Node's fetch to send a streamed request body.
      ...(options.body ? { duplex: 'half' } : {}),
      redirect: 'manual',
      signal: abortController.signal,
    } as RequestInit);
  } finally {
    clearTimeout(headersTimer);
  }
}
