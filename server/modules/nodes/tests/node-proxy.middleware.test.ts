import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response as ExpressResponse } from 'express';

import { createNodeProxyMiddleware } from '@/modules/nodes/node-proxy.middleware.js';
import { createNodeOwnershipRegistry, type NodeOwnershipRegistry } from '@/modules/nodes/services/node-ownership.service.js';
import type { ConfiguredNode } from '@/modules/nodes/services/nodes-config.service.js';

import { createUnreachableNode, startFakeNodeServer } from './fake-node-server.js';

const HUB_BROWSER_TOKEN = 'hub-browser-token';
const REMOTE_PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const REMOTE_SESSION_ID = '22222222-2222-4222-8222-222222222222';
const UNKNOWN_ID = '99999999-9999-4999-8999-999999999999';

// Plays the hub's own login check: only the browser's hub token gets through.
function fakeHubAuthenticate(req: Request, res: ExpressResponse, next: NextFunction): void {
  if (req.header('authorization') !== `Bearer ${HUB_BROWSER_TOKEN}`) {
    res.status(401).json({ error: 'hub login required' });
    return;
  }
  next();
}

/**
 * Runs a hub with the proxy in front of a stand-in for the existing local
 * routes, which answer `{ servedBy: 'local' }`.
 */
async function withHub(
  nodes: ConfiguredNode[],
  ownership: NodeOwnershipRegistry,
  run: (hubUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use('/api', createNodeProxyMiddleware({
    listNodes: () => nodes,
    ownership,
    authenticate: fakeHubAuthenticate,
    headersTimeoutMs: 2_000,
  }));
  app.use((_req: Request, res: ExpressResponse) => {
    res.json({ servedBy: 'local' });
  });

  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function hubRequest(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${HUB_BROWSER_TOKEN}`, ...(init.headers as Record<string, string>) },
  });
}

test('a request naming a remote project in its path goes to that server with the server\'s own token', async () => {
  const nodeB = await startFakeNodeServer({ id: 'server-b' });
  const ownership = createNodeOwnershipRegistry();
  ownership.recordProject('server-b', { projectId: REMOTE_PROJECT_ID });

  try {
    await withHub([nodeB.node], ownership, async (hubUrl) => {
      const hubResponse = await hubRequest(`${hubUrl}/api/projects/${REMOTE_PROJECT_ID}/sessions?limit=5`);
      const responseBody = await hubResponse.json() as { servedBy: string; url: string };

      assert.equal(hubResponse.status, 200);
      assert.equal(responseBody.servedBy, 'server-b');
      assert.equal(responseBody.url, `/api/projects/${REMOTE_PROJECT_ID}/sessions?limit=5`);

      const forwardedRequest = nodeB.receivedRequests[0];
      assert.equal(forwardedRequest.tokenUserId, 1, 'the node accepts a token signed with its own secret');
      assert.notEqual(forwardedRequest.headers.authorization, `Bearer ${HUB_BROWSER_TOKEN}`, 'the hub login is never forwarded');
      assert.equal(forwardedRequest.headers['x-cloudcli-hub-request'], '1');
    });
  } finally {
    await nodeB.close();
  }
});

test('a remote project named in ?project= (as the git routes do) is routed to its server', async () => {
  const nodeB = await startFakeNodeServer({ id: 'server-b' });
  const ownership = createNodeOwnershipRegistry();
  ownership.recordProject('server-b', { projectId: REMOTE_PROJECT_ID });

  try {
    await withHub([nodeB.node], ownership, async (hubUrl) => {
      const hubResponse = await hubRequest(`${hubUrl}/api/git/status?project=${REMOTE_PROJECT_ID}`);
      const responseBody = await hubResponse.json() as { servedBy: string };
      assert.equal(responseBody.servedBy, 'server-b');
    });
  } finally {
    await nodeB.close();
  }
});

test('requests with an unknown id or no id stay on the hub', async () => {
  const nodeB = await startFakeNodeServer({ id: 'server-b' });
  const ownership = createNodeOwnershipRegistry();
  ownership.recordProject('server-b', { projectId: REMOTE_PROJECT_ID });

  try {
    await withHub([nodeB.node], ownership, async (hubUrl) => {
      const unknownIdBody = await (await hubRequest(`${hubUrl}/api/projects/${UNKNOWN_ID}/sessions`)).json() as { servedBy: string };
      const noIdBody = await (await hubRequest(`${hubUrl}/api/settings`)).json() as { servedBy: string };

      assert.equal(unknownIdBody.servedBy, 'local');
      assert.equal(noIdBody.servedBy, 'local');
      assert.equal(nodeB.receivedRequests.length, 0);
    });
  } finally {
    await nodeB.close();
  }
});

test('a remote request without a valid hub login is refused before the server is contacted', async () => {
  const nodeB = await startFakeNodeServer({ id: 'server-b' });
  const ownership = createNodeOwnershipRegistry();
  ownership.recordProject('server-b', { projectId: REMOTE_PROJECT_ID });

  try {
    await withHub([nodeB.node], ownership, async (hubUrl) => {
      const hubResponse = await fetch(`${hubUrl}/api/projects/${REMOTE_PROJECT_ID}/sessions`);
      assert.equal(hubResponse.status, 401);
      assert.equal(nodeB.receivedRequests.length, 0);
    });
  } finally {
    await nodeB.close();
  }
});

test('the server\'s token refresh, auth-error and cookie headers never reach the browser', async () => {
  const nodeB = await startFakeNodeServer({
    id: 'server-b',
    routes: (app) => {
      app.get('/api/projects/:projectId/taskmaster', (_req, res) => {
        res.setHeader('X-Refreshed-Token', 'node-token-that-would-replace-the-hub-login');
        res.setHeader('Set-Cookie', 'node-session=1');
        res.json({ ok: true });
      });
    },
  });
  const ownership = createNodeOwnershipRegistry();
  ownership.recordProject('server-b', { projectId: REMOTE_PROJECT_ID });

  try {
    await withHub([nodeB.node], ownership, async (hubUrl) => {
      const hubResponse = await hubRequest(`${hubUrl}/api/projects/${REMOTE_PROJECT_ID}/taskmaster`);
      assert.equal(hubResponse.status, 200);
      assert.equal(hubResponse.headers.get('x-refreshed-token'), null);
      assert.equal(hubResponse.headers.get('set-cookie'), null);
    });
  } finally {
    await nodeB.close();
  }
});

test('a request body is passed through to the server unchanged', async () => {
  const nodeB = await startFakeNodeServer({ id: 'server-b' });
  const ownership = createNodeOwnershipRegistry();
  ownership.recordProject('server-b', { projectId: REMOTE_PROJECT_ID });

  try {
    await withHub([nodeB.node], ownership, async (hubUrl) => {
      const renameBody = JSON.stringify({ displayName: 'Renamed on B' });
      const hubResponse = await hubRequest(`${hubUrl}/api/projects/${REMOTE_PROJECT_ID}/rename`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: renameBody,
      });

      assert.equal(hubResponse.status, 200);
      assert.equal(nodeB.receivedRequests[0].method, 'PUT');
      assert.equal(nodeB.receivedRequests[0].body, renameBody);
    });
  } finally {
    await nodeB.close();
  }
});

test('an unreachable server answers 502 naming the server and never the secret', async () => {
  const offlineNode = createUnreachableNode('server-down');
  const ownership = createNodeOwnershipRegistry();
  ownership.recordProject('server-down', { projectId: REMOTE_PROJECT_ID });

  await withHub([offlineNode], ownership, async (hubUrl) => {
    const hubResponse = await hubRequest(`${hubUrl}/api/projects/${REMOTE_PROJECT_ID}/sessions`);
    const responseText = await hubResponse.text();

    assert.equal(hubResponse.status, 502);
    assert.match(responseText, /server-down/);
    assert.doesNotMatch(responseText, new RegExp(offlineNode.jwtSecret ?? 'no-secret'));
  });
});

test('a server that rejects the hub\'s token answers 502, so the browser does not log out of the hub', async () => {
  const nodeB = await startFakeNodeServer({ id: 'server-b' });
  const ownership = createNodeOwnershipRegistry();
  ownership.recordProject('server-b', { projectId: REMOTE_PROJECT_ID });
  const nodeWithWrongSecret: ConfiguredNode = { ...nodeB.node, jwtSecret: 'w'.repeat(40) };

  try {
    await withHub([nodeWithWrongSecret], ownership, async (hubUrl) => {
      const hubResponse = await hubRequest(`${hubUrl}/api/projects/${REMOTE_PROJECT_ID}/sessions`);
      assert.equal(hubResponse.status, 502);
      assert.equal(hubResponse.headers.get('x-auth-error'), null);
      assert.match(await hubResponse.text(), /rejected/);
    });
  } finally {
    await nodeB.close();
  }
});

test('sessions listed by a remote project page are learned, so opening one is routed to its server', async () => {
  const nodeB = await startFakeNodeServer({
    id: 'server-b',
    routes: (app) => {
      app.get('/api/projects/:projectId/sessions', (_req, res) => {
        res.json({ sessions: [{ id: REMOTE_SESSION_ID }], hasMore: false, total: 1 });
      });
    },
  });
  const ownership = createNodeOwnershipRegistry();
  ownership.recordProject('server-b', { projectId: REMOTE_PROJECT_ID });

  try {
    await withHub([nodeB.node], ownership, async (hubUrl) => {
      const sessionsPage = await (await hubRequest(`${hubUrl}/api/projects/${REMOTE_PROJECT_ID}/sessions`)).json() as { total: number };
      assert.equal(sessionsPage.total, 1, 'the page itself still reaches the browser intact');

      const messagesBody = await (await hubRequest(`${hubUrl}/api/providers/sessions/${REMOTE_SESSION_ID}/messages`)).json() as { servedBy: string };
      assert.equal(messagesBody.servedBy, 'server-b');
    });
  } finally {
    await nodeB.close();
  }
});

test('an X-CloudCLI-Node header routes a request that names no id, and is not passed on', async () => {
  const nodeB = await startFakeNodeServer({ id: 'server-b' });
  const ownership = createNodeOwnershipRegistry();

  try {
    await withHub([nodeB.node], ownership, async (hubUrl) => {
      const createBody = JSON.stringify({ provider: 'claude', projectPath: '/home/x/app' });
      const hubResponse = await hubRequest(`${hubUrl}/api/providers/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CloudCLI-Node': 'server-b' },
        body: createBody,
      });
      const responseBody = await hubResponse.json() as { servedBy: string };

      assert.equal(responseBody.servedBy, 'server-b');
      assert.equal(nodeB.receivedRequests[0].body, createBody);
      assert.equal(nodeB.receivedRequests[0].headers['x-cloudcli-node'], undefined, 'a node that is also a hub must not reroute it');
    });
  } finally {
    await nodeB.close();
  }
});

test('an X-CloudCLI-Node header naming an unknown server is refused, and "local" stays on the hub', async () => {
  const nodeB = await startFakeNodeServer({ id: 'server-b' });
  const ownership = createNodeOwnershipRegistry();

  try {
    await withHub([nodeB.node], ownership, async (hubUrl) => {
      const unknownServerResponse = await hubRequest(`${hubUrl}/api/commands/list`, {
        method: 'POST',
        headers: { 'X-CloudCLI-Node': 'server-x' },
      });
      const localResponse = await hubRequest(`${hubUrl}/api/commands/list`, {
        method: 'POST',
        headers: { 'X-CloudCLI-Node': 'local' },
      });

      assert.equal(unknownServerResponse.status, 400);
      assert.equal((await localResponse.json() as { servedBy: string }).servedBy, 'local');
      assert.equal(nodeB.receivedRequests.length, 0);
    });
  } finally {
    await nodeB.close();
  }
});
