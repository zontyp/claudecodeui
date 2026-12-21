import assert from 'node:assert/strict';
import test from 'node:test';

import { createTailnetPeerDirectory, parseTailscaleStatus } from '@/modules/nodes/services/tailnet-peers.service.js';

const options = { tag: 'tag:cloudcli', port: 3001 };

/** A `tailscale status --json` peer entry with sensible defaults. */
function peer(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    HostName: 'machine',
    DNSName: 'machine.tail4f2a9c.ts.net.',
    TailscaleIPs: ['100.64.0.1', 'fd7a:115c:a1e0::1'],
    Online: true,
    Tags: ['tag:cloudcli'],
    ...overrides,
  };
}

test('an online tagged peer becomes a node reached over its Tailscale IPv4, with no shared secret', () => {
  const snapshot = parseTailscaleStatus({
    Self: peer({ DNSName: 'pekzho-vm.tail4f2a9c.ts.net.' }),
    Peer: { a: peer({ HostName: 'Office Box', DNSName: 'office-box.tail4f2a9c.ts.net.', TailscaleIPs: ['100.64.0.7'] }) },
  }, options);

  assert.deepEqual(snapshot.nodes, [
    { id: 'office-box', name: 'office-box', url: 'http://100.64.0.7:3001', jwtSecret: null, userId: 1 },
  ]);
  // This machine names itself the same way, so the hub can label its own projects.
  assert.equal(snapshot.selfName, 'pekzho-vm');
});

test('untagged, offline, unnamed and duplicate peers are not shown', () => {
  const snapshot = parseTailscaleStatus({
    Peer: {
      untagged: peer({ DNSName: 'phone.ts.net.', Tags: undefined }),
      otherTag: peer({ DNSName: 'nas.ts.net.', Tags: ['tag:server'] }),
      offline: peer({ DNSName: 'laptop.ts.net.', Online: false, TailscaleIPs: ['100.64.0.9'] }),
      reserved: peer({ DNSName: 'local.ts.net.', HostName: '!!!' }),
      noIpv4: peer({ DNSName: 'v6only.ts.net.', TailscaleIPs: ['fd7a:115c:a1e0::5'] }),
      first: peer({ DNSName: 'box.ts.net.', TailscaleIPs: ['100.64.0.2'] }),
      duplicate: peer({ DNSName: 'box.other.ts.net.', TailscaleIPs: ['100.64.0.3'] }),
    },
  }, options);

  assert.deepEqual(snapshot.nodes.map((node) => node.url), ['http://100.64.0.2:3001']);
});

test('every address of every tagged peer is trusted, even while offline; untagged peers are not', () => {
  const snapshot = parseTailscaleStatus({
    Peer: {
      offline: peer({ Online: false, TailscaleIPs: ['100.64.0.9', 'fd7a:115c:a1e0::9'] }),
      untagged: peer({ Tags: [], TailscaleIPs: ['100.64.0.4'] }),
    },
  }, options);

  assert.deepEqual([...snapshot.trustedAddresses].sort(), ['100.64.0.9', 'fd7a:115c:a1e0::9']);
});

test('a missing or empty status means no nodes and nothing trusted', () => {
  assert.deepEqual(parseTailscaleStatus(undefined, options), { nodes: [], trustedAddresses: new Set(), selfName: '' });
  assert.deepEqual(parseTailscaleStatus({ Peer: null }, options).nodes, []);
});

test('the directory answers from its last read and accepts IPv4-mapped addresses', async () => {
  const directory = createTailnetPeerDirectory({
    ...options,
    readStatus: async () => ({ Peer: { a: peer({ DNSName: 'office.ts.net.', TailscaleIPs: ['100.64.0.7'] }) } }),
    refreshIntervalMs: 0,
  });
  assert.deepEqual(directory.listNodes(), []);
  assert.equal(directory.isTrustedAddress('100.64.0.7'), false);

  await directory.refresh();

  assert.deepEqual(directory.listNodes().map((node) => node.id), ['office']);
  assert.equal(directory.isTrustedAddress('100.64.0.7'), true);
  assert.equal(directory.isTrustedAddress('::ffff:100.64.0.7'), true);
  assert.equal(directory.isTrustedAddress('203.0.113.5'), false);
  assert.equal(directory.isTrustedAddress(undefined), false);
  directory.stop();
});

test('a failed read keeps the peers from the last good read', async () => {
  let readCount = 0;
  const directory = createTailnetPeerDirectory({
    ...options,
    readStatus: async () => {
      readCount += 1;
      if (readCount > 1) {
        throw new Error('tailscaled is not running');
      }
      return { Peer: { a: peer({ DNSName: 'office.ts.net.' }) } };
    },
    refreshIntervalMs: 0,
  });

  await directory.refresh();
  await directory.refresh();

  assert.deepEqual(directory.listNodes().map((node) => node.id), ['office']);
  directory.stop();
});
