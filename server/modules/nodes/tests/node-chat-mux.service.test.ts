import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import { createNodeChatMux } from '@/modules/nodes/services/node-chat-mux.service.js';
import { createNodeOwnershipRegistry, type NodeOwnershipRegistry } from '@/modules/nodes/services/node-ownership.service.js';
import type { ConfiguredNode } from '@/modules/nodes/services/nodes-config.service.js';

import { startFakeNodeChatServer, waitFor } from './fake-node-chat-server.js';
import { createUnreachableNode } from './fake-node-server.js';

const LOCAL_SESSION_ID = '0000000a-0000-4000-8000-00000000000a';
const REMOTE_SESSION_ID = '0000000b-0000-4000-8000-00000000000b';
const REMOTE_PROJECT_ID = '0000000c-0000-4000-8000-00000000000c';

type HubHarness = {
  /** Frames the browser received from the hub. */
  browserFrames: Array<Record<string, unknown>>;
  /** Frames the hub's own chat handler was left to handle. */
  localFrames: Array<Record<string, unknown>>;
  sendFromBrowser: (frame: Record<string, unknown>) => void;
  isBrowserClosed: () => boolean;
};

/**
 * Runs a hub `/ws` endpoint wired the way the real one is: the mux sees each
 * browser frame first, and whatever it does not take is what the existing
 * local chat handler would receive. The browser is a real WebSocket client.
 */
async function withHubChat(
  nodes: ConfiguredNode[],
  ownership: NodeOwnershipRegistry,
  run: (harness: HubHarness) => Promise<void>,
): Promise<void> {
  const localFrames: Array<Record<string, unknown>> = [];
  const server = http.createServer();
  const webSocketServer = new WebSocketServer({ server });
  webSocketServer.on('connection', (browserSocket) => {
    const nodeChatMux = createNodeChatMux({ browserSocket, listNodes: () => nodes, ownership, reconnectDelayMs: 50, nodeSyncIntervalMs: 0 });
    browserSocket.on('message', (rawFrame) => {
      const frame = JSON.parse(rawFrame.toString()) as Record<string, unknown>;
      if (!nodeChatMux.routeIncomingFrame(frame)) {
        localFrames.push(frame);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  const browser = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const browserFrames: Array<Record<string, unknown>> = [];
  let browserClosed = false;
  browser.on('message', (rawFrame) => browserFrames.push(JSON.parse(rawFrame.toString()) as Record<string, unknown>));
  browser.on('close', () => {
    browserClosed = true;
  });
  await once(browser, 'open');

  try {
    await run({
      browserFrames,
      localFrames,
      sendFromBrowser: (frame) => browser.send(JSON.stringify(frame)),
      isBrowserClosed: () => browserClosed,
    });
  } finally {
    browser.terminate();
    for (const client of webSocketServer.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => webSocketServer.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('a message for a remote session reaches its server, and the streamed reply reaches the browser', async () => {
  const nodeB = await startFakeNodeChatServer('server-b');
  const ownership = createNodeOwnershipRegistry();
  ownership.recordSessions('server-b', [{ id: REMOTE_SESSION_ID }]);

  try {
    await withHubChat([nodeB.node], ownership, async (hub) => {
      hub.sendFromBrowser({ type: 'chat.send', sessionId: REMOTE_SESSION_ID, content: 'hello B' });

      await waitFor(() => hub.browserFrames.some((frame) => frame.kind === 'stream_delta'), 'reply from server-b');
      assert.deepEqual(nodeB.receivedFrames, [{ type: 'chat.send', sessionId: REMOTE_SESSION_ID, content: 'hello B' }]);
      assert.equal(hub.browserFrames.find((frame) => frame.kind === 'stream_delta')?.content, 'echo from server-b');
      assert.deepEqual(hub.localFrames, [], 'the hub\'s own chat handler never sees it');
      assert.equal(nodeB.upgradeHeaders[0]['x-cloudcli-hub-request'], '1', 'a node that is also a hub must not relay it again');
    });
  } finally {
    await nodeB.close();
  }
});

test('a message for a local session is left to the hub and never leaves it', async () => {
  const nodeB = await startFakeNodeChatServer('server-b');
  const ownership = createNodeOwnershipRegistry();

  try {
    await withHubChat([nodeB.node], ownership, async (hub) => {
      hub.sendFromBrowser({ type: 'chat.send', sessionId: LOCAL_SESSION_ID, content: 'hello hub' });
      hub.sendFromBrowser({ type: 'chat.abort', sessionId: LOCAL_SESSION_ID });

      await waitFor(() => hub.localFrames.length === 2, 'both frames handled locally');
      assert.deepEqual(nodeB.receivedFrames, []);
    });
  } finally {
    await nodeB.close();
  }
});

test('a subscribe naming local and remote sessions is split between the hub and the server', async () => {
  const nodeB = await startFakeNodeChatServer('server-b');
  const ownership = createNodeOwnershipRegistry();
  ownership.recordSessions('server-b', [{ id: REMOTE_SESSION_ID }]);

  try {
    await withHubChat([nodeB.node], ownership, async (hub) => {
      hub.sendFromBrowser({
        type: 'chat.subscribe',
        sessions: [{ sessionId: LOCAL_SESSION_ID, lastSeq: 4 }, { sessionId: REMOTE_SESSION_ID, lastSeq: 9 }],
      });

      await waitFor(() => nodeB.receivedFrames.length === 1 && hub.localFrames.length === 1, 'subscribe split in two');
      assert.deepEqual(nodeB.receivedFrames[0], { type: 'chat.subscribe', sessions: [{ sessionId: REMOTE_SESSION_ID, lastSeq: 9 }] });
      assert.deepEqual(hub.localFrames[0], { type: 'chat.subscribe', sessions: [{ sessionId: LOCAL_SESSION_ID, lastSeq: 4 }] });
    });
  } finally {
    await nodeB.close();
  }
});

test('a permission answer goes to the server that asked the question', async () => {
  const nodeB = await startFakeNodeChatServer('server-b');
  const ownership = createNodeOwnershipRegistry();

  try {
    await withHubChat([nodeB.node], ownership, async (hub) => {
      await waitFor(() => nodeB.connectionCount() === 1, 'hub connected to server-b');
      nodeB.pushFrame({ kind: 'permission_request', requestId: 'req-42', toolName: 'Bash', sessionId: REMOTE_SESSION_ID });
      await waitFor(() => hub.browserFrames.some((frame) => frame.kind === 'permission_request'), 'question reached the browser');

      hub.sendFromBrowser({ type: 'chat.permission-response', requestId: 'req-42', allow: true });

      await waitFor(() => nodeB.receivedFrames.length === 1, 'answer reached server-b');
      assert.equal(nodeB.receivedFrames[0].requestId, 'req-42');
      assert.deepEqual(hub.localFrames, []);
    });
  } finally {
    await nodeB.close();
  }
});

test('a server\'s session_upserted is tagged with the server and teaches the hub its ids; its loading_progress is dropped', async () => {
  const nodeB = await startFakeNodeChatServer('server-b');
  const ownership = createNodeOwnershipRegistry();

  try {
    await withHubChat([nodeB.node], ownership, async (hub) => {
      await waitFor(() => nodeB.connectionCount() === 1, 'hub connected to server-b');
      nodeB.pushFrame({ kind: 'loading_progress', current: 1, total: 3 });
      nodeB.pushFrame({
        kind: 'session_upserted',
        sessionId: REMOTE_SESSION_ID,
        project: { projectId: REMOTE_PROJECT_ID, displayName: 'api' },
      });

      await waitFor(() => hub.browserFrames.some((frame) => frame.kind === 'session_upserted'), 'upsert reached the browser');
      const upsert = hub.browserFrames.find((frame) => frame.kind === 'session_upserted') as { project: Record<string, unknown> };
      assert.equal(upsert.project.nodeId, 'server-b');
      assert.equal(upsert.project.nodeName, 'server-b');
      assert.equal(hub.browserFrames.some((frame) => frame.kind === 'loading_progress'), false);
      assert.equal(ownership.findOwnerNodeId(REMOTE_SESSION_ID), 'server-b');
      assert.equal(ownership.findOwnerNodeId(REMOTE_PROJECT_ID), 'server-b');
    });
  } finally {
    await nodeB.close();
  }
});

test('when a server in use drops, the browser socket is closed so the page reconnects and catches up', async () => {
  const nodeB = await startFakeNodeChatServer('server-b');
  const ownership = createNodeOwnershipRegistry();
  ownership.recordSessions('server-b', [{ id: REMOTE_SESSION_ID }]);

  try {
    await withHubChat([nodeB.node], ownership, async (hub) => {
      hub.sendFromBrowser({ type: 'chat.send', sessionId: REMOTE_SESSION_ID, content: 'hello B' });
      await waitFor(() => nodeB.receivedFrames.length === 1, 'server-b in use');

      nodeB.dropConnections();

      await waitFor(hub.isBrowserClosed, 'browser socket closed');
    });
  } finally {
    await nodeB.close();
  }
});

test('when an idle server drops, the browser keeps its socket and the hub reconnects in the background', async () => {
  const nodeB = await startFakeNodeChatServer('server-b');
  const ownership = createNodeOwnershipRegistry();

  try {
    await withHubChat([nodeB.node], ownership, async (hub) => {
      await waitFor(() => nodeB.connectionCount() === 1, 'hub connected to server-b');

      nodeB.dropConnections();

      await waitFor(() => nodeB.connectionCount() === 2, 'hub reconnected to server-b');
      assert.equal(hub.isBrowserClosed(), false);
    });
  } finally {
    await nodeB.close();
  }
});

test('a message for an unreachable server gets a protocol_error naming the server', async () => {
  const offlineNode = createUnreachableNode('server-down');
  const ownership = createNodeOwnershipRegistry();
  ownership.recordSessions('server-down', [{ id: REMOTE_SESSION_ID }]);

  await withHubChat([offlineNode], ownership, async (hub) => {
    hub.sendFromBrowser({ type: 'chat.send', sessionId: REMOTE_SESSION_ID, content: 'hello?' });

    await waitFor(() => hub.browserFrames.some((frame) => frame.kind === 'protocol_error'), 'error reached the browser');
    const protocolError = hub.browserFrames.find((frame) => frame.kind === 'protocol_error') as Record<string, unknown>;
    assert.equal(protocolError.code, 'NODE_UNREACHABLE');
    assert.equal(protocolError.sessionId, REMOTE_SESSION_ID);
    assert.match(String(protocolError.error), /server-down/);
    assert.equal(hub.isBrowserClosed(), false, 'an unreachable server does not take the hub socket down');
  });
});

test('a server that joins the list after the browser connected is reached by the next frame for it', async () => {
  const nodeB = await startFakeNodeChatServer('server-b');
  const ownership = createNodeOwnershipRegistry();
  ownership.recordSessions('server-b', [{ id: REMOTE_SESSION_ID }]);
  const listedNodes: ConfiguredNode[] = [];

  try {
    await withHubChat(listedNodes, ownership, async (hub) => {
      // Tailnet mode: the machine came online after the browser opened the hub.
      listedNodes.push(nodeB.node);
      hub.sendFromBrowser({ type: 'chat.send', sessionId: REMOTE_SESSION_ID, content: 'hello late B' });

      await waitFor(() => nodeB.receivedFrames.length === 1, 'frame reached the newly listed server');
      assert.deepEqual(hub.localFrames, []);
    });
  } finally {
    await nodeB.close();
  }
});

test('a server that left the list is no longer routed to; its sessions fall back to the hub', async () => {
  const nodeB = await startFakeNodeChatServer('server-b');
  const ownership = createNodeOwnershipRegistry();
  ownership.recordSessions('server-b', [{ id: REMOTE_SESSION_ID }]);
  const listedNodes: ConfiguredNode[] = [nodeB.node];

  try {
    await withHubChat(listedNodes, ownership, async (hub) => {
      // Tailnet mode: the machine went offline.
      listedNodes.length = 0;
      hub.sendFromBrowser({ type: 'chat.abort', sessionId: REMOTE_SESSION_ID });

      await waitFor(() => hub.localFrames.length === 1, 'frame left to the hub');
      assert.deepEqual(nodeB.receivedFrames, []);
    });
  } finally {
    await nodeB.close();
  }
});
