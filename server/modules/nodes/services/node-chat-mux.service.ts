import { WebSocket } from 'ws';

import type { NodeOwnershipRegistry } from '@/modules/nodes/services/node-ownership.service.js';
import { createNodeAuthToken, HUB_REQUEST_HEADER } from '@/modules/nodes/services/node-client.service.js';
import type { ConfiguredNode } from '@/modules/nodes/services/nodes-config.service.js';

type ChatFrame = Record<string, unknown>;

/** The per-browser-socket router between the hub's own chat handler and other servers' chat sockets. */
export type NodeChatMux = {
  /**
   * Sends a browser frame, or the remote part of it, to the server that owns
   * it. Returns true when nothing is left for the hub's own chat handler; a
   * `chat.subscribe` naming local sessions too is narrowed to those and
   * returns false.
   */
  routeIncomingFrame(frame: ChatFrame): boolean;
  /** Closes every upstream socket; called automatically when the browser socket closes. */
  close(): void;
  /** Connects to servers that joined the list and drops ones that left; also runs on a timer. */
  syncNodes(): void;
};

type NodeChatMuxOptions = {
  browserSocket: WebSocket;
  /** Returns the servers to keep chat sockets to; re-read on a timer, since tailnet servers come and go. */
  listNodes: () => ConfiguredNode[];
  ownership: NodeOwnershipRegistry;
  /** First wait before reconnecting to an idle server that dropped; doubles up to 30 s. */
  reconnectDelayMs?: number;
  /** How often to pick up servers that appeared or left; 0 turns the timer off (tests sync by hand). */
  nodeSyncIntervalMs?: number;
};

// Broadcast while a node builds its project list — which the hub's own fan-out
// triggers — so passing it on would make the hub's loading bar flicker.
const NODE_FRAME_KINDS_NOT_FORWARDED = new Set(['loading_progress']);
const MAX_RECONNECT_DELAY_MS = 30_000;
// Frames sent while a server's socket is still opening wait here, up to this many.
const MAX_QUEUED_FRAMES_PER_NODE = 100;
// Tells the browser to reconnect: its existing reconnect logic then resubscribes and catches up.
const SERVER_RESTART_CLOSE_CODE = 1012;
const DEFAULT_NODE_SYNC_INTERVAL_MS = 15_000;

type UpstreamConnection = {
  node: ConfiguredNode;
  socket: WebSocket | null;
  queuedFrames: string[];
  /** True once the browser has sent this server anything; losing it then needs a browser resync. */
  isInUse: boolean;
  reconnectDelayMs: number;
  reconnectTimer: NodeJS.Timeout | null;
  /** Set once the server left the list: its socket must not reconnect. */
  isRemoved: boolean;
};

/**
 * Creates the chat router for one browser socket. It opens a chat socket to
 * every configured server at once, so their live sidebar events reach the
 * browser, routes each browser frame by the session (or permission request)
 * it names, and learns ids from what servers send back.
 */
export function createNodeChatMux(options: NodeChatMuxOptions): NodeChatMux {
  const { browserSocket, ownership } = options;
  const initialReconnectDelayMs = options.reconnectDelayMs ?? 2_000;
  const ownerNodeIdByPermissionRequestId = new Map<string, string>();
  const upstreamByNodeId = new Map<string, UpstreamConnection>();
  let isClosed = false;

  const sendToBrowser = (frame: ChatFrame): void => {
    if (browserSocket.readyState === WebSocket.OPEN) {
      browserSocket.send(JSON.stringify(frame));
    }
  };

  const learnFromNodeFrame = (node: ConfiguredNode, frame: ChatFrame): void => {
    if (typeof frame.sessionId === 'string' && frame.sessionId) {
      ownership.recordSessions(node.id, [{ id: frame.sessionId }]);
    }
    if (frame.kind === 'permission_request' && typeof frame.requestId === 'string') {
      ownerNodeIdByPermissionRequestId.set(frame.requestId, node.id);
    }
    if (frame.kind === 'session_upserted' && frame.project && typeof frame.project === 'object') {
      const project = frame.project as ChatFrame;
      ownership.recordProject(node.id, { projectId: project.projectId });
      // Lets the sidebar label a project it first hears about from this event.
      project.nodeId = node.id;
      project.nodeName = node.name;
    }
  };

  const connectUpstream = (upstream: UpstreamConnection): void => {
    if (isClosed) {
      return;
    }
    const chatSocketUrl = new URL('/ws', upstream.node.url);
    chatSocketUrl.protocol = chatSocketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    // A fresh short-lived token on every connect: a node checks it only at the handshake.
    // A tailnet node has no token; it trusts the hub by its Tailscale address.
    const nodeAuthToken = createNodeAuthToken(upstream.node);
    if (nodeAuthToken) {
      chatSocketUrl.searchParams.set('token', nodeAuthToken);
    }

    const socket = new WebSocket(chatSocketUrl, { headers: { [HUB_REQUEST_HEADER]: '1' } });
    upstream.socket = socket;
    let didOpen = false;

    socket.on('open', () => {
      didOpen = true;
      upstream.reconnectDelayMs = initialReconnectDelayMs;
      for (const queuedFrame of upstream.queuedFrames.splice(0)) {
        socket.send(queuedFrame);
      }
    });

    socket.on('message', (rawFrame) => {
      let frame: ChatFrame;
      try {
        frame = JSON.parse(rawFrame.toString()) as ChatFrame;
      } catch {
        return;
      }
      if (NODE_FRAME_KINDS_NOT_FORWARDED.has(String(frame.kind))) {
        return;
      }
      learnFromNodeFrame(upstream.node, frame);
      sendToBrowser(frame);
    });

    socket.on('error', (error) => {
      // 'close' follows and does the recovery; this only keeps the error from going unhandled.
      console.warn(`[nodes] Chat socket to ${upstream.node.name}:`, error.message);
    });

    socket.on('close', () => {
      upstream.socket = null;
      if (isClosed || upstream.isRemoved) {
        return;
      }

      if (!didOpen) {
        // Never connected: whatever the browser sent cannot be delivered.
        for (const queuedFrame of upstream.queuedFrames.splice(0)) {
          reportUndeliverable(upstream.node, JSON.parse(queuedFrame) as ChatFrame);
        }
      }

      if (didOpen && upstream.isInUse) {
        // Live runs on that server lost their stream; a browser reconnect resubscribes and replays.
        browserSocket.close(SERVER_RESTART_CLOSE_CODE, `Server "${upstream.node.name}" reconnecting`);
        return;
      }

      upstream.reconnectTimer = setTimeout(() => {
        upstream.reconnectTimer = null;
        connectUpstream(upstream);
      }, upstream.reconnectDelayMs);
      upstream.reconnectDelayMs = Math.min(upstream.reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
    });
  };

  const reportUndeliverable = (node: ConfiguredNode, frame: ChatFrame): void => {
    sendToBrowser({
      kind: 'protocol_error',
      code: 'NODE_UNREACHABLE',
      error: `Server "${node.name}" is unreachable`,
      sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : null,
      timestamp: new Date().toISOString(),
    });
  };

  const sendToNode = (nodeId: string, frame: ChatFrame): void => {
    const upstream = upstreamByNodeId.get(nodeId);
    if (!upstream) {
      return;
    }
    upstream.isInUse = true;

    const serializedFrame = JSON.stringify(frame);
    if (upstream.socket?.readyState === WebSocket.OPEN) {
      upstream.socket.send(serializedFrame);
      return;
    }

    if (upstream.queuedFrames.length >= MAX_QUEUED_FRAMES_PER_NODE) {
      reportUndeliverable(upstream.node, frame);
      return;
    }
    upstream.queuedFrames.push(serializedFrame);
    if (!upstream.socket) {
      // Waiting out a reconnect delay: the browser needs it now.
      if (upstream.reconnectTimer) {
        clearTimeout(upstream.reconnectTimer);
        upstream.reconnectTimer = null;
      }
      connectUpstream(upstream);
    }
  };

  /** Splits a subscribe by owner, sends the remote parts, and keeps the local part in the frame. */
  const routeSubscribe = (frame: ChatFrame): boolean => {
    const subscribeTargets = Array.isArray(frame.sessions) ? (frame.sessions as ChatFrame[]) : [];
    const localTargets: ChatFrame[] = [];
    const remoteTargetsByNodeId = new Map<string, ChatFrame[]>();

    for (const subscribeTarget of subscribeTargets) {
      const sessionId = typeof subscribeTarget?.sessionId === 'string' ? subscribeTarget.sessionId : '';
      const ownerNodeId = sessionId ? ownership.findOwnerNodeId(sessionId) : undefined;
      if (ownerNodeId && upstreamByNodeId.has(ownerNodeId)) {
        const nodeTargets = remoteTargetsByNodeId.get(ownerNodeId) ?? [];
        nodeTargets.push(subscribeTarget);
        remoteTargetsByNodeId.set(ownerNodeId, nodeTargets);
      } else {
        localTargets.push(subscribeTarget);
      }
    }

    if (remoteTargetsByNodeId.size === 0) {
      return false;
    }
    for (const [nodeId, nodeTargets] of remoteTargetsByNodeId) {
      sendToNode(nodeId, { ...frame, sessions: nodeTargets });
    }
    if (localTargets.length === 0) {
      return true;
    }
    frame.sessions = localTargets;
    return false;
  };

  const removeUpstream = (upstream: UpstreamConnection): void => {
    upstream.isRemoved = true;
    upstreamByNodeId.delete(upstream.node.id);
    if (upstream.reconnectTimer) {
      clearTimeout(upstream.reconnectTimer);
      upstream.reconnectTimer = null;
    }
    if (upstream.socket) {
      upstream.socket.terminate();
      upstream.socket = null;
      if (upstream.isInUse && browserSocket.readyState === WebSocket.OPEN) {
        // Its live runs lost their stream; a browser reconnect resubscribes to what is left.
        browserSocket.close(SERVER_RESTART_CLOSE_CODE, `Server "${upstream.node.name}" left`);
      }
    }
  };

  /**
   * Opens a socket to every listed server not yet connected, and drops servers
   * that left the list or moved to a new address. Runs at creation, on a timer,
   * and before routing each browser frame.
   */
  const syncUpstreams = (): void => {
    if (isClosed) {
      return;
    }
    const listedNodes = options.listNodes();
    const listedNodeById = new Map(listedNodes.map((node) => [node.id, node]));
    for (const upstream of [...upstreamByNodeId.values()]) {
      const listedNode = listedNodeById.get(upstream.node.id);
      if (!listedNode || listedNode.url !== upstream.node.url) {
        removeUpstream(upstream);
      }
    }
    for (const node of listedNodes) {
      if (upstreamByNodeId.has(node.id)) {
        continue;
      }
      const upstream: UpstreamConnection = {
        node,
        socket: null,
        queuedFrames: [],
        isInUse: false,
        reconnectDelayMs: initialReconnectDelayMs,
        reconnectTimer: null,
        isRemoved: false,
      };
      upstreamByNodeId.set(node.id, upstream);
      connectUpstream(upstream);
    }
  };

  syncUpstreams();
  const nodeSyncIntervalMs = options.nodeSyncIntervalMs ?? DEFAULT_NODE_SYNC_INTERVAL_MS;
  const nodeSyncTimer = nodeSyncIntervalMs > 0 ? setInterval(syncUpstreams, nodeSyncIntervalMs) : null;

  const close = (): void => {
    isClosed = true;
    if (nodeSyncTimer) {
      clearInterval(nodeSyncTimer);
    }
    for (const upstream of upstreamByNodeId.values()) {
      if (upstream.reconnectTimer) {
        clearTimeout(upstream.reconnectTimer);
      }
      upstream.socket?.terminate();
    }
  };
  browserSocket.on('close', close);

  return {
    routeIncomingFrame(frame) {
      syncUpstreams();
      if (upstreamByNodeId.size === 0) {
        return false;
      }
      if (frame.type === 'chat.subscribe') {
        return routeSubscribe(frame);
      }

      let ownerNodeId: string | undefined;
      if (frame.type === 'chat.permission-response') {
        ownerNodeId = typeof frame.requestId === 'string' ? ownerNodeIdByPermissionRequestId.get(frame.requestId) : undefined;
      } else if (typeof frame.sessionId === 'string') {
        ownerNodeId = ownership.findOwnerNodeId(frame.sessionId);
      }

      if (!ownerNodeId || !upstreamByNodeId.has(ownerNodeId)) {
        return false;
      }
      sendToNode(ownerNodeId, frame);
      return true;
    },
    close,
    syncNodes: syncUpstreams,
  };
}
