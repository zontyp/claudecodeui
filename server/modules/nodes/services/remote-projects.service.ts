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

/**
 * Asks every node for its project list at the same time and returns all their
 * projects tagged with `nodeId` and `nodeName`, recording each project and
 * session id in the ownership registry. A node that is offline, too slow or
 * answers with something other than a list is logged and left out, so one bad
 * server never empties the sidebar.
 */
export async function fetchRemoteProjects(options: FetchRemoteProjectsOptions): Promise<RemoteProject[]> {
  const projectListsByNode = await Promise.all(
    options.nodes.map((node) => fetchNodeProjects(node, options)),
  );
  return projectListsByNode.flat();
}

async function fetchNodeProjects(
  node: ConfiguredNode,
  options: FetchRemoteProjectsOptions,
): Promise<RemoteProject[]> {
  let projectList: unknown;
  try {
    const abortAfterTimeout = AbortSignal.timeout(options.timeoutMs);
    const nodeResponse = await requestFromNode(node, '/api/projects', { headersTimeoutMs: options.timeoutMs });
    if (!nodeResponse.ok) {
      console.warn(`[nodes] ${node.name} answered ${nodeResponse.status} to the project list request`);
      return [];
    }
    projectList = await readJsonBefore(nodeResponse, abortAfterTimeout);
  } catch (error) {
    console.warn(`[nodes] ${node.name} is unreachable:`, (error as Error).message);
    return [];
  }

  if (!Array.isArray(projectList)) {
    console.warn(`[nodes] ${node.name} did not return a project list`);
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
