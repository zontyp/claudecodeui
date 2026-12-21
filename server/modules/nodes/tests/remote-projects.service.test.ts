import assert from 'node:assert/strict';
import test from 'node:test';

import { createNodeOwnershipRegistry } from '@/modules/nodes/services/node-ownership.service.js';
import { fetchRemoteProjects, fetchRemoteRecentConversations, fetchRemoteRunningSessions } from '@/modules/nodes/services/remote-projects.service.js';

import { createUnreachableNode, startFakeNodeServer } from './fake-node-server.js';

const PROJECT_ON_B = '33333333-3333-4333-8333-333333333333';
const SESSION_ON_B = '44444444-4444-4444-8444-444444444444';
const PROJECT_ON_C = '55555555-5555-4555-8555-555555555555';

function projectListRoute(projects: unknown) {
  return (app: import('express').Express) => {
    app.get('/api/projects', (_req, res) => {
      res.json(projects);
    });
  };
}

test('projects from every server are merged, tagged with their server, and their ids are learned', async () => {
  const nodeB = await startFakeNodeServer({
    id: 'server-b',
    name: 'Server B',
    routes: projectListRoute([{ projectId: PROJECT_ON_B, displayName: 'api', sessions: [{ id: SESSION_ON_B }] }]),
  });
  const nodeC = await startFakeNodeServer({
    id: 'server-c',
    name: 'Server C',
    routes: projectListRoute([{ projectId: PROJECT_ON_C, displayName: 'web', sessions: [] }]),
  });
  const ownership = createNodeOwnershipRegistry();

  try {
    const remoteProjects = await fetchRemoteProjects({ nodes: [nodeB.node, nodeC.node], ownership, timeoutMs: 2_000 });

    assert.deepEqual(
      remoteProjects.map((project) => [project.projectId, project.nodeId, project.nodeName]),
      [[PROJECT_ON_B, 'server-b', 'Server B'], [PROJECT_ON_C, 'server-c', 'Server C']],
    );
    assert.equal(ownership.findOwnerNodeId(PROJECT_ON_B), 'server-b');
    assert.equal(ownership.findOwnerNodeId(SESSION_ON_B), 'server-b');
    assert.equal(ownership.findOwnerNodeId(PROJECT_ON_C), 'server-c');
    assert.equal(nodeB.receivedRequests[0].headers['x-cloudcli-hub-request'], '1', 'a node that is also a hub must not fan out again');
  } finally {
    await nodeB.close();
    await nodeC.close();
  }
});

test('an offline server and a slow server are left out without holding up the others', async () => {
  const nodeB = await startFakeNodeServer({
    id: 'server-b',
    routes: projectListRoute([{ projectId: PROJECT_ON_B, displayName: 'api', sessions: [] }]),
  });
  const slowNode = await startFakeNodeServer({
    id: 'server-slow',
    routes: (app) => {
      app.get('/api/projects', () => {
        // Never answers: the hub has to give up on its own.
      });
    },
  });
  const ownership = createNodeOwnershipRegistry();

  try {
    const startedAt = Date.now();
    const remoteProjects = await fetchRemoteProjects({
      nodes: [createUnreachableNode('server-down'), slowNode.node, nodeB.node],
      ownership,
      timeoutMs: 300,
    });

    assert.deepEqual(remoteProjects.map((project) => project.nodeId), ['server-b']);
    assert.ok(Date.now() - startedAt < 2_000, 'the merged list waits no longer than the timeout');
  } finally {
    await nodeB.close();
    await slowNode.close();
  }
});

test('a server answering something other than a project list contributes nothing', async () => {
  const nodeB = await startFakeNodeServer({ id: 'server-b', routes: projectListRoute({ error: 'not a list' }) });
  const ownership = createNodeOwnershipRegistry();

  try {
    const remoteProjects = await fetchRemoteProjects({ nodes: [nodeB.node], ownership, timeoutMs: 2_000 });
    assert.deepEqual(remoteProjects, []);
  } finally {
    await nodeB.close();
  }
});

test('with no servers configured there is nothing to fetch', async () => {
  const remoteProjects = await fetchRemoteProjects({ nodes: [], ownership: createNodeOwnershipRegistry(), timeoutMs: 2_000 });
  assert.deepEqual(remoteProjects, []);
});

test('running sessions from every server are merged, tagged, and their ids are learned', async () => {
  const runningOnB = '66666666-6666-4666-8666-666666666666';
  const nodeB = await startFakeNodeServer({
    id: 'server-b',
    routes: (app) => {
      app.get('/api/providers/sessions/running', (_req, res) => {
        res.json({ success: true, data: { sessions: [{ sessionId: runningOnB, provider: 'claude', lastSeq: 3 }] } });
      });
    },
  });
  const ownership = createNodeOwnershipRegistry();

  try {
    const runningSessions = await fetchRemoteRunningSessions({
      nodes: [nodeB.node, createUnreachableNode('server-down')],
      ownership,
      timeoutMs: 1_000,
    });

    assert.deepEqual(runningSessions, [{ sessionId: runningOnB, provider: 'claude', lastSeq: 3, nodeId: 'server-b' }]);
    assert.equal(ownership.findOwnerNodeId(runningOnB), 'server-b');
  } finally {
    await nodeB.close();
  }
});

test('recent conversations from every server are merged, tagged, totalled, and their ids are learned', async () => {
  const recentOnB = '77777777-7777-4777-8777-777777777777';
  const requestedQueries: string[] = [];
  const nodeB = await startFakeNodeServer({
    id: 'server-b',
    name: 'Server B',
    routes: (app) => {
      app.get('/api/providers/sessions/recent', (req, res) => {
        requestedQueries.push(String(req.url));
        res.json({
          success: true,
          data: {
            conversations: [{ sessionId: recentOnB, provider: 'claude', sessionTitle: 'laptop chat', lastActivity: '2026-12-21 08:00:00' }],
            total: 3,
            hasMore: true,
          },
        });
      });
    },
  });
  const ownership = createNodeOwnershipRegistry();

  try {
    const remote = await fetchRemoteRecentConversations({
      nodes: [nodeB.node, createUnreachableNode('server-down')],
      ownership,
      timeoutMs: 1_000,
      limit: 40,
    });

    assert.deepEqual(remote.conversations.map((conversation) => [conversation.sessionId, conversation.nodeId, conversation.nodeName]), [
      [recentOnB, 'server-b', 'Server B'],
    ]);
    assert.equal(remote.total, 3);
    assert.deepEqual(requestedQueries, ['/api/providers/sessions/recent?limit=40&offset=0']);
    assert.equal(ownership.findOwnerNodeId(recentOnB), 'server-b');
  } finally {
    await nodeB.close();
  }
});
