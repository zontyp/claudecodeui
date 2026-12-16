type ProjectWithSessions = {
  projectId?: unknown;
  sessions?: unknown;
};

type SessionWithId = {
  id?: unknown;
};

/** Remembers which node each remote project and session id belongs to. */
export type NodeOwnershipRegistry = {
  /** Records a node's project and every session listed inside it. */
  recordProject(nodeId: string, project: ProjectWithSessions): void;
  /** Records sessions from a node's session page. */
  recordSessions(nodeId: string, sessions: unknown): void;
  /** Returns the id of the node owning a project or session id, or undefined when it is not a known remote id. */
  findOwnerNodeId(projectOrSessionId: string): string | undefined;
};

/**
 * Creates the in-memory id → node map the proxy routes by. Project and session
 * ids are random UUIDs, so ids from different servers do not collide. The map
 * is rebuilt from every merged project list, so a hub restart only needs the
 * sidebar to load once before remote requests route again.
 */
export function createNodeOwnershipRegistry(): NodeOwnershipRegistry {
  const ownerNodeIdById = new Map<string, string>();

  const recordSessions = (nodeId: string, sessions: unknown): void => {
    if (!Array.isArray(sessions)) {
      return;
    }
    for (const session of sessions as SessionWithId[]) {
      if (typeof session?.id === 'string' && session.id) {
        ownerNodeIdById.set(session.id, nodeId);
      }
    }
  };

  return {
    recordProject(nodeId, project) {
      if (typeof project.projectId === 'string' && project.projectId) {
        ownerNodeIdById.set(project.projectId, nodeId);
      }
      recordSessions(nodeId, project.sessions);
    },
    recordSessions,
    findOwnerNodeId(projectOrSessionId) {
      return ownerNodeIdById.get(projectOrSessionId);
    },
  };
}
