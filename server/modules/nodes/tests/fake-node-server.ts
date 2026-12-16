import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import express, { type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';

import type { ConfiguredNode } from '@/modules/nodes/services/nodes-config.service.js';

export type ReceivedNodeRequest = {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  tokenUserId: number | null;
};

export type FakeNodeServer = {
  node: ConfiguredNode;
  receivedRequests: ReceivedNodeRequest[];
  close: () => Promise<void>;
};

type FakeNodeOptions = {
  id: string;
  name?: string;
  jwtSecret?: string;
  /** Routes the fake node answers; anything else gets a JSON echo of the request. */
  routes?: (app: express.Express) => void;
};

/**
 * Starts a stand-in for a stock CloudCLI server. It checks the bearer token
 * against its own JWT secret the way the real auth middleware does, and
 * records every request so a test can see exactly what the hub forwarded.
 */
export async function startFakeNodeServer(options: FakeNodeOptions): Promise<FakeNodeServer> {
  const jwtSecret = options.jwtSecret ?? `${options.id}-secret-`.padEnd(40, 'x');
  const receivedRequests: ReceivedNodeRequest[] = [];
  const app = express();

  app.use(async (req: Request, res: Response, next) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }

    const bearerToken = req.header('authorization')?.split(' ')[1];
    let tokenUserId: number | null = null;
    try {
      const decoded = jwt.verify(bearerToken ?? '', jwtSecret) as { userId: number };
      tokenUserId = decoded.userId;
    } catch {
      tokenUserId = null;
    }

    receivedRequests.push({
      method: req.method,
      url: req.originalUrl,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
      tokenUserId,
    });

    if (tokenUserId === null) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      res.status(401).json({ error: 'Invalid token' });
      return;
    }
    next();
  });

  options.routes?.(app);

  app.use((req: Request, res: Response) => {
    res.json({ servedBy: options.id, method: req.method, url: req.originalUrl });
  });

  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  return {
    node: {
      id: options.id,
      name: options.name ?? options.id,
      url: `http://127.0.0.1:${port}`,
      jwtSecret,
      userId: 1,
    },
    receivedRequests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** A node entry whose address nothing listens on, for the unreachable-server cases. */
export function createUnreachableNode(id: string): ConfiguredNode {
  return {
    id,
    name: id,
    url: 'http://127.0.0.1:9',
    jwtSecret: `${id}-secret-`.padEnd(40, 'x'),
    userId: 1,
  };
}
