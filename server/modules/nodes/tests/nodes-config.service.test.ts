import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadConfiguredNodes, parseNodesConfig } from '@/modules/nodes/services/nodes-config.service.js';

const validSecret = 'a'.repeat(40);

test('a valid node entry is kept, its url loses the trailing slash and userId defaults to 1', () => {
  const configuredNodes = parseNodesConfig({
    nodes: [{ id: 'server-b', name: 'Server B', url: 'http://server-b:3001/', jwtSecret: validSecret }],
  });

  assert.deepEqual(configuredNodes, [
    { id: 'server-b', name: 'Server B', url: 'http://server-b:3001', jwtSecret: validSecret, userId: 1 },
  ]);
});

test('invalid entries are skipped and the valid ones survive', () => {
  const configuredNodes = parseNodesConfig({
    nodes: [
      { id: 'Bad Id!', name: 'Bad id', url: 'http://a:3001', jwtSecret: validSecret },
      { id: 'local', name: 'Reserved id', url: 'http://a:3001', jwtSecret: validSecret },
      { id: 'short-secret', name: 'Short', url: 'http://a:3001', jwtSecret: 'too-short' },
      { id: 'ftp-url', name: 'FTP', url: 'ftp://a:3001', jwtSecret: validSecret },
      { id: 'server-c', name: 'Server C', url: 'https://server-c:3001', jwtSecret: validSecret, userId: 4 },
      { id: 'server-c', name: 'Duplicate C', url: 'https://other:3001', jwtSecret: validSecret },
    ],
  });

  assert.deepEqual(configuredNodes.map((node) => node.name), ['Server C']);
  assert.equal(configuredNodes[0].userId, 4);
});

test('a missing config file means no nodes, so a single-server install behaves as before', () => {
  assert.deepEqual(loadConfiguredNodes(path.join(os.tmpdir(), 'cloudcli-no-such-nodes.json')), []);
});

test('nodes are read from the config file on disk', async () => {
  const configDirectory = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-nodes-'));
  try {
    const configPath = path.join(configDirectory, 'nodes.json');
    await writeFile(configPath, JSON.stringify({
      nodes: [{ id: 'server-b', name: 'Server B', url: 'http://server-b:3001', jwtSecret: validSecret }],
    }));

    assert.deepEqual(loadConfiguredNodes(configPath).map((node) => node.id), ['server-b']);
  } finally {
    await rm(configDirectory, { recursive: true, force: true });
  }
});
