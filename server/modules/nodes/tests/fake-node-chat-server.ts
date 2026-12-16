import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import jwt from 'jsonwebtoken';
import { WebSocket, WebSocketServer } from 'ws';

import type { ConfiguredNode } from '@/modules/nodes/services/nodes-config.service.js';

export type FakeNodeChatServer = {
  node: ConfiguredNode;
  /** Every frame the node received, in order, across all its connections. */
  receivedFrames: Array<Record<string, unknown>>;
  /** The upgrade request headers of every accepted connection, in order. */
  upgradeHeaders: http.IncomingHttpHeaders[];
  /** How many connections the node has accepted so far. */
  connectionCount: () => number;
  /** Sends a frame to every connected hub socket. */
  pushFrame: (frame: Record<string, unknown>) => void;
  /** Drops every open connection, as a restarting server would. */
  dropConnections: () => void;
  close: () => Promise<void>;
};

/**
 * Stands in for a stock CloudCLI chat socket at `/ws`: it accepts only a token
 * signed with its own JWT secret, as the real `verifyWebSocketClient` does, and
 * echoes every `chat.send` back as a streamed reply for that session.
 */
export async function startFakeNodeChatServer(id: string): Promise<FakeNodeChatServer> {
  const jwtSecret = `${id}-chat-secret-`.padEnd(40, 'x');
  const receivedFrames: Array<Record<string, unknown>> = [];
  const openSockets = new Set<WebSocket>();
  const upgradeHeaders: http.IncomingHttpHeaders[] = [];
  let acceptedConnections = 0;

  const server = http.createServer();
  const webSocketServer = new WebSocketServer({
    server,
    verifyClient: (info: { req: http.IncomingMessage }) => {
      const upgradeUrl = new URL(info.req.url ?? '/', 'http://localhost');
      try {
        jwt.verify(upgradeUrl.searchParams.get('token') ?? '', jwtSecret);
        return upgradeUrl.pathname === '/ws';
      } catch {
        return false;
      }
    },
  });

  webSocketServer.on('connection', (socket, upgradeRequest) => {
    acceptedConnections += 1;
    upgradeHeaders.push(upgradeRequest.headers);
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
    socket.on('message', (rawFrame) => {
      const frame = JSON.parse(rawFrame.toString()) as Record<string, unknown>;
      receivedFrames.push(frame);
      if (frame.type === 'chat.send') {
        socket.send(JSON.stringify({ kind: 'stream_delta', sessionId: frame.sessionId, content: `echo from ${id}`, seq: 1 }));
      }
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  return {
    node: { id, name: id, url: `http://127.0.0.1:${port}`, jwtSecret, userId: 1 },
    receivedFrames,
    upgradeHeaders,
    connectionCount: () => acceptedConnections,
    pushFrame: (frame) => {
      for (const socket of openSockets) {
        socket.send(JSON.stringify(frame));
      }
    },
    dropConnections: () => {
      for (const socket of openSockets) {
        socket.terminate();
      }
    },
    close: async () => {
      for (const socket of openSockets) {
        socket.terminate();
      }
      await new Promise<void>((resolve) => webSocketServer.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Resolves once `check` passes, or rejects after `timeoutMs` with `description` in the message. */
export async function waitFor(check: () => boolean, description: string, timeoutMs = 3_000): Promise<void> {
  const startedAt = Date.now();
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for: ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
