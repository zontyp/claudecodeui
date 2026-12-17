import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Another CloudCLI server whose projects and sessions this hub shows and forwards to. */
export type ConfiguredNode = {
  /** Stable id used in routing and in the UI, e.g. `server-b`. */
  id: string;
  /** Label shown next to the server's projects in the sidebar. */
  name: string;
  /** Base URL of the node's CloudCLI, without a trailing slash, e.g. `http://server-b:3001`. */
  url: string;
  /**
   * The node's own JWT_SECRET; the hub signs short-lived login tokens with it. Never sent to the browser.
   * Null for a server found on the tailnet: that node trusts the hub by its Tailscale address instead.
   */
  jwtSecret: string | null;
  /** The node's user the tokens are issued for. CloudCLI is single-user, so this is almost always 1. */
  userId: number;
};

const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MIN_JWT_SECRET_LENGTH = 32;
// The hub's own projects and sessions are owned by this id, so no node may use it.
const RESERVED_NODE_ID = 'local';

/** Returns the path of the nodes file: CLOUDCLI_NODES_FILE, or ~/.cloudcli/nodes.json. */
export function getNodesConfigPath(): string {
  return process.env.CLOUDCLI_NODES_FILE || path.join(os.homedir(), '.cloudcli', 'nodes.json');
}

/**
 * Validates a parsed nodes file (`{ "nodes": [...] }`) and returns the usable
 * entries. An invalid entry is skipped with a warning rather than stopping the
 * server, so one typo does not take the other servers down with it. Warnings
 * name the entry's id only, never its secret.
 */
export function parseNodesConfig(rawConfig: unknown): ConfiguredNode[] {
  const rawNodes = (rawConfig as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(rawNodes)) {
    return [];
  }

  const configuredNodes: ConfiguredNode[] = [];
  const seenNodeIds = new Set<string>();

  for (const rawNode of rawNodes) {
    const entry = (rawNode ?? {}) as Record<string, unknown>;
    const nodeId = typeof entry.id === 'string' ? entry.id : '';
    const skipReason = findNodeEntryProblem(entry, seenNodeIds);
    if (skipReason) {
      console.warn(`[nodes] Skipping node "${nodeId || '(no id)'}": ${skipReason}`);
      continue;
    }

    seenNodeIds.add(nodeId);
    configuredNodes.push({
      id: nodeId,
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : nodeId,
      url: String(entry.url).replace(/\/+$/, ''),
      jwtSecret: String(entry.jwtSecret),
      userId: typeof entry.userId === 'number' ? entry.userId : 1,
    });
  }

  return configuredNodes;
}

/** Returns why a node entry cannot be used, or null when it is valid. */
function findNodeEntryProblem(entry: Record<string, unknown>, seenNodeIds: Set<string>): string | null {
  const nodeId = entry.id;
  if (typeof nodeId !== 'string' || !NODE_ID_PATTERN.test(nodeId)) {
    return 'id must be lowercase letters, digits and dashes';
  }
  if (nodeId === RESERVED_NODE_ID) {
    return `"${RESERVED_NODE_ID}" is reserved for this server`;
  }
  if (seenNodeIds.has(nodeId)) {
    return 'duplicate id';
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(String(entry.url));
  } catch {
    return 'url is not a valid URL';
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return 'url must start with http:// or https://';
  }

  if (typeof entry.jwtSecret !== 'string' || entry.jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    return `jwtSecret must be at least ${MIN_JWT_SECRET_LENGTH} characters`;
  }
  if (entry.userId !== undefined && (typeof entry.userId !== 'number' || !Number.isInteger(entry.userId))) {
    return 'userId must be a whole number';
  }

  return null;
}

/**
 * Reads and validates the nodes file. A missing file returns an empty list,
 * which keeps a single-server install working exactly as before.
 */
export function loadConfiguredNodes(configPath: string = getNodesConfigPath()): ConfiguredNode[] {
  let fileContent: string;
  try {
    fileContent = readFileSync(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[nodes] Could not read ${configPath}:`, (error as Error).message);
    }
    return [];
  }

  try {
    return parseNodesConfig(JSON.parse(fileContent));
  } catch (error) {
    console.warn(`[nodes] ${configPath} is not valid JSON:`, (error as Error).message);
    return [];
  }
}
