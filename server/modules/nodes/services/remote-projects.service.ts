import type { NodeOwnershipRegistry } from '@/modules/nodes/services/node-ownership.service.js';
import { requestFromNode } from '@/modules/nodes/services/node-client.service.js';
import type { ConfiguredNode } from '@/modules/nodes/services/nodes-config.service.js';

/** A project from another server, tagged so the sidebar can show where it lives. */
export type RemoteProject = Record<string, unknown> & {
  projectId: string;
  nodeId: string;
  nodeName: string;
};

type FetchRemoteProjectsOptions = {
  nodes: ConfiguredNode[];
  ownership: NodeOwnershipRegistry;
  /** How long to wait for each server; a slower one is left out of this list. */
  timeoutMs: number;
};

/** A running session on another server, tagged with the server it runs on. */
export type RemoteRunningSession = Record<string, unknown> & {
  sessionId: string;
  nodeId: string;
};

/**
 * Asks every node for its project list at the same time and returns all their
 * projects tagged with `nodeId` and `nodeName`, recording each project and
 * session id in the ownership registry. A node that is offline, too slow or
 * answers with something other than a list is logged and left out, so one bad
 * server never empties the sidebar.
 */
export async function fetchRemoteProjects(options: FetchRemoteProjectsOptions): Promise<RemoteProject[]> {
  const projectListsByNode = await Promise.all(options.nodes.map(async (node) => {
    const projectList = await fetchJsonFromNode(node, '/api/projects', 'project list', options.timeoutMs);
    if (!Array.isArray(projectList)) {
      if (projectList !== undefined) {
        console.warn(`[nodes] ${node.name} did not return a project list`);
      }
      return [];
    }

    const remoteProjects: RemoteProject[] = [];
    for (const project of projectList as Array<Record<string, unknown>>) {
      if (typeof project?.projectId !== 'string') {
        continue;
      }
      options.ownership.recordProject(node.id, project);
      remoteProjects.push({ ...project, projectId: project.projectId, nodeId: node.id, nodeName: node.name });
    }
    return remoteProjects;
  }));
  return projectListsByNode.flat();
}

/**
 * Asks every node which of its sessions are running and returns them tagged
 * with `nodeId`, recording each session id in the ownership registry, so the
 * sidebar's busy indicator covers every server. Unreachable nodes are left out.
 */
export async function fetchRemoteRunningSessions(options: FetchRemoteProjectsOptions): Promise<RemoteRunningSession[]> {
  const sessionListsByNode = await Promise.all(options.nodes.map(async (node) => {
    const runningResponse = await fetchJsonFromNode(node, '/api/providers/sessions/running', 'running sessions', options.timeoutMs);
    const runningSessions = (runningResponse as { data?: { sessions?: unknown } } | undefined)?.data?.sessions;
    if (!Array.isArray(runningSessions)) {
      return [];
    }

    const remoteRunningSessions: RemoteRunningSession[] = [];
    for (const runningSession of runningSessions as Array<Record<string, unknown>>) {
      if (typeof runningSession?.sessionId !== 'string') {
        continue;
      }
      options.ownership.recordSessions(node.id, [{ id: runningSession.sessionId }]);
      remoteRunningSessions.push({ ...runningSession, sessionId: runningSession.sessionId, nodeId: node.id });
    }
    return remoteRunningSessions;
  }));
  return sessionListsByNode.flat();
}

/** A recent conversation on another server, tagged with the server it lives on. */
export type RemoteRecentConversation = Record<string, unknown> & {
  sessionId: string;
  nodeId: string;
  nodeName: string;
};

/** Every other server's newest conversations, and how many each has in total. */
export type RemoteRecentConversations = {
  conversations: RemoteRecentConversation[];
  total: number;
};

/**
 * Asks every node for its newest `limit` conversations at the same time and
 * returns them tagged with `nodeId` and `nodeName`, plus the sum of every
 * node's total, recording each session id in the ownership registry so a
 * click on one is forwarded to its server. Unreachable nodes are left out.
 */
export async function fetchRemoteRecentConversations(
  options: FetchRemoteProjectsOptions & { limit: number },
): Promise<RemoteRecentConversations> {
  const pagesByNode = await Promise.all(options.nodes.map(async (node) => {
    const recentResponse = await fetchJsonFromNode(
      node,
      `/api/providers/sessions/recent?limit=${options.limit}&offset=0`,
      'recent conversations',
      options.timeoutMs,
    );
    const page = (recentResponse as { data?: { conversations?: unknown; total?: unknown } } | undefined)?.data;
    if (!Array.isArray(page?.conversations)) {
      return { conversations: [], total: 0 };
    }

    const remoteConversations: RemoteRecentConversation[] = [];
    for (const conversation of page.conversations as Array<Record<string, unknown>>) {
      if (typeof conversation?.sessionId !== 'string') {
        continue;
      }
      options.ownership.recordSessions(node.id, [{ id: conversation.sessionId }]);
      remoteConversations.push({ ...conversation, sessionId: conversation.sessionId, nodeId: node.id, nodeName: node.name });
    }
    const total = typeof page.total === 'number' ? page.total : remoteConversations.length;
    return { conversations: remoteConversations, total };
  }));

  return {
    conversations: pagesByNode.flatMap((page) => page.conversations),
    total: pagesByNode.reduce((sum, page) => sum + page.total, 0),
  };
}

/**
 * Returns one node's parsed JSON answer to a GET, or undefined (after logging
 * why) when the node is unreachable, answers with an error status, or has not
 * finished answering within the timeout.
 */
async function fetchJsonFromNode(
  node: ConfiguredNode,
  pathWithQuery: string,
  whatIsFetched: string,
  timeoutMs: number,
): Promise<unknown> {
  try {
    const abortAfterTimeout = AbortSignal.timeout(timeoutMs);
    const nodeResponse = await requestFromNode(node, pathWithQuery, { headersTimeoutMs: timeoutMs });
    if (!nodeResponse.ok) {
      console.warn(`[nodes] ${node.name} answered ${nodeResponse.status} to the ${whatIsFetched} request`);
      await nodeResponse.body?.cancel();
      return undefined;
    }
    return await readJsonBefore(nodeResponse, abortAfterTimeout);
  } catch (error) {
    console.warn(`[nodes] ${node.name} is unreachable:`, (error as Error).message);
    return undefined;
  }
}

/** Returns the parsed JSON body, or rejects if the body is still arriving when the signal aborts. */
function readJsonBefore(nodeResponse: Response, abortSignal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const rejectOnAbort = () => reject(new Error('timed out while reading the project list'));
    if (abortSignal.aborted) {
      rejectOnAbort();
      return;
    }
    abortSignal.addEventListener('abort', rejectOnAbort, { once: true });
    nodeResponse.json().then(resolve, reject).finally(() => {
      abortSignal.removeEventListener('abort', rejectOnAbort);
    });
  });
}
