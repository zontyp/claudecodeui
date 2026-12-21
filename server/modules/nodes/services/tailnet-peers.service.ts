import { execFile } from 'node:child_process';

import type { ConfiguredNode } from '@/modules/nodes/services/nodes-config.service.js';

/** What `tailscale status --json` says about one machine; only the fields used here. */
type TailscaleMachine = {
  HostName?: unknown;
  DNSName?: unknown;
  TailscaleIPs?: unknown;
  Online?: unknown;
  Tags?: unknown;
};

/** The parts of `tailscale status --json` this module reads. */
type TailscaleStatus = {
  Self?: TailscaleMachine;
  Peer?: Record<string, TailscaleMachine>;
};

/** One read of the tailnet: the CloudCLI servers to show, and the addresses allowed to act as a hub. */
export type TailnetSnapshot = {
  /** Online peers carrying the CloudCLI tag, as hub nodes. Excludes this machine. */
  nodes: ConfiguredNode[];
  /** Every Tailscale address of every tagged peer, online or not, for the hub-request check. */
  trustedAddresses: Set<string>;
  /** This machine's own name on the tailnet (same rule as a peer's id), or '' when unknown. */
  selfName: string;
};

type TailnetSnapshotOptions = {
  /** The Tailscale tag that marks a CloudCLI server, e.g. `tag:cloudcli`. */
  tag: string;
  /** The port CloudCLI listens on on each peer. */
  port: number;
};

const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
// The hub's own projects and sessions are owned by this id, so no node may use it.
const RESERVED_NODE_ID = 'local';
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Turns `tailscale status --json` into the tailnet's CloudCLI servers, used by
 * the tailnet directory on every refresh. A peer counts only when it carries
 * the tag; its id and name are the first label of its MagicDNS name (unique in
 * a tailnet), falling back to its host name. Peers whose name cannot be an id,
 * or that have no IPv4 address, are left out.
 */
export function parseTailscaleStatus(rawStatus: unknown, options: TailnetSnapshotOptions): TailnetSnapshot {
  const status = (rawStatus ?? {}) as TailscaleStatus;
  const nodes: ConfiguredNode[] = [];
  const trustedAddresses = new Set<string>();
  const seenNodeIds = new Set<string>();

  for (const peer of Object.values(status.Peer ?? {})) {
    const tags = Array.isArray(peer?.Tags) ? peer.Tags : [];
    if (!tags.includes(options.tag)) {
      continue;
    }

    const addresses = Array.isArray(peer.TailscaleIPs)
      ? peer.TailscaleIPs.filter((address): address is string => typeof address === 'string')
      : [];
    for (const address of addresses) {
      trustedAddresses.add(address);
    }

    const nodeId = machineName(peer);
    const ipv4Address = addresses.find((address) => IPV4_PATTERN.test(address));
    if (peer.Online !== true || !nodeId || !ipv4Address || seenNodeIds.has(nodeId)) {
      continue;
    }
    seenNodeIds.add(nodeId);
    nodes.push({
      id: nodeId,
      name: nodeId,
      // Plain HTTP is fine here: Tailscale already encrypts the hop end to end.
      url: `http://${ipv4Address}:${options.port}`,
      // No shared secret: the node trusts the hub by its Tailscale address instead.
      jwtSecret: null,
      userId: 1,
    });
  }

  return { nodes, trustedAddresses, selfName: status.Self ? machineName(status.Self) : '' };
}

/** Returns a peer's id-safe name from its MagicDNS label or host name, or '' when it has none usable. */
function machineName(machine: TailscaleMachine): string {
  const dnsLabel = typeof machine.DNSName === 'string' ? machine.DNSName.split('.')[0] : '';
  const hostName = typeof machine.HostName === 'string' ? machine.HostName : '';
  for (const candidate of [dnsLabel, hostName]) {
    const nodeId = candidate.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (NODE_ID_PATTERN.test(nodeId) && nodeId !== RESERVED_NODE_ID) {
      return nodeId;
    }
  }
  return '';
}

/** Strips the IPv4-mapped prefix Node puts on IPv4 peers of a dual-stack socket. */
export function normalizeRemoteAddress(remoteAddress: string | undefined): string {
  return (remoteAddress ?? '').replace(/^::ffff:/i, '');
}

/** The live view of the tailnet's CloudCLI servers. */
export type TailnetPeerDirectory = {
  /** The tagged peers online at the last refresh. */
  listNodes(): ConfiguredNode[];
  /** True when the address belongs to a tagged peer at the last refresh. */
  isTrustedAddress(remoteAddress: string | undefined): boolean;
  /** This machine's own tailnet name at the last refresh, '' before the first read. */
  selfName(): string;
  /** Reads the tailnet now. A failed read keeps the previous view. */
  refresh(): Promise<void>;
  /** Stops the periodic refresh. */
  stop(): void;
};

type TailnetPeerDirectoryOptions = TailnetSnapshotOptions & {
  /** Returns the parsed `tailscale status --json`; replaced in tests. */
  readStatus: () => Promise<unknown>;
  /** How often to re-read the tailnet; 0 disables the timer (tests refresh by hand). */
  refreshIntervalMs: number;
};

/**
 * Creates the directory of tailnet CloudCLI servers, used by the nodes module
 * when CLOUDCLI_TAILNET is on. It re-reads the tailnet on a timer so machines
 * appear and disappear without a restart, and answers synchronously from the
 * last read, because WebSocket handshakes are checked synchronously.
 */
export function createTailnetPeerDirectory(options: TailnetPeerDirectoryOptions): TailnetPeerDirectory {
  let snapshot: TailnetSnapshot = { nodes: [], trustedAddresses: new Set(), selfName: '' };
  let lastFailure = '';

  const refresh = async (): Promise<void> => {
    try {
      snapshot = parseTailscaleStatus(await options.readStatus(), options);
      if (lastFailure) {
        console.log('[nodes] Tailscale status readable again');
        lastFailure = '';
      }
    } catch (error) {
      const failure = (error as Error).message;
      // Log each new kind of failure once, not every refresh.
      if (failure !== lastFailure) {
        console.warn('[nodes] Could not read Tailscale status; keeping the last known peers:', failure);
        lastFailure = failure;
      }
    }
  };

  const timer = options.refreshIntervalMs > 0 ? setInterval(() => void refresh(), options.refreshIntervalMs) : null;
  // A refresh timer alone must not keep the process alive.
  timer?.unref();

  return {
    listNodes: () => snapshot.nodes,
    isTrustedAddress: (remoteAddress) => snapshot.trustedAddresses.has(normalizeRemoteAddress(remoteAddress)),
    selfName: () => snapshot.selfName,
    refresh,
    stop: () => {
      if (timer) {
        clearInterval(timer);
      }
    },
  };
}

/** Reads `tailscale status --json` with the given binary; used as the directory's default reader. */
export function readTailscaleStatus(tailscaleBinary: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(tailscaleBinary, ['status', '--json'], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('tailscale status did not return JSON'));
      }
    });
  });
}
