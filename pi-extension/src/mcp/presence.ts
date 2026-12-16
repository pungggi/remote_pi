import type { PeerMetaPatch } from "../session/peer.js";
import { throttleLatest } from "../session/presence_throttle.js";

/**
 * Plan/182 — presence of an MCP peer (AGY, Claude): `busy` from the host's
 * conversation state and `queue` from the unread count, published through the
 * same `peer_meta` path a Pi peer uses, so a sender's ACK can report both.
 *
 * Nothing here pushes the host's turn state: the AGY hooks write it to the
 * conversation registry, in another process, so it is polled. A host without
 * a registry record (Claude, or AGY before its first turn) publishes no
 * `busy` and its ACKs say "busy state unknown": absence is never read as idle.
 */

export const MCP_PRESENCE_POLL_MS = 1_000;

export type McpTurnState = "busy" | "idle";

export interface McpPresenceDeps {
  /** Writes one `peer_meta` patch (`MeshNode.updateMeta`). */
  publish: (patch: PeerMetaPatch) => void;
  /** The host's turn state, or null when it has none to report. */
  readTurnState: () => McpTurnState | null;
  /** Unread messages in this peer's inbox. */
  readQueue: () => number;
  now?: () => number;
  pollMs?: number;
}

export interface McpPresence {
  /** Start polling the turn state; the first read happens at once. */
  start(): void;
  /** Read both sources now and publish what changed (call on inbox changes). */
  refresh(): void;
  stop(): void;
}

export function createMcpPresence(deps: McpPresenceDeps): McpPresence {
  const now = deps.now ?? Date.now;
  const queuePublisher = throttleLatest((queue: number) => deps.publish({ queue }));
  let lastState: McpTurnState | null = null;
  let lastQueue: number | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const readTurnState = (): McpTurnState | null => {
    try {
      return deps.readTurnState();
    } catch {
      // Presence is observability: an unreadable registry means "unknown".
      return null;
    }
  };

  const refresh = (): void => {
    const queue = deps.readQueue();
    if (queue !== lastQueue) {
      lastQueue = queue;
      queuePublisher.push(queue);
    }
    const state = readTurnState();
    if (state === null || state === lastState) return;
    lastState = state;
    // `busy_since` is when this process first saw the turn running: the hook
    // that wrote the state lives elsewhere and leaves no start time behind.
    deps.publish(state === "busy" ? { busy: true, busy_since: now() } : { busy: false });
  };

  return {
    start(): void {
      if (timer) return;
      refresh();
      timer = setInterval(refresh, deps.pollMs ?? MCP_PRESENCE_POLL_MS);
      timer.unref?.();
    },
    refresh,
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
      queuePublisher.dispose();
    },
  };
}

/**
 * Plan/182 — runs the presence refresh before the inbox sidecar write so a
 * sidecar I/O failure (`writeSidecar` returning `null`) never delays an
 * in-memory `queue` update until the next poll tick.
 */
export function syncMcpInboxChange<T>(
  messages: readonly T[],
  deps: {
    refreshPresence: () => void;
    writeSidecar: (messages: readonly T[]) => string | null;
    onSidecarError: () => void;
    onSidecarSynced: (path: string) => void;
  },
): boolean {
  deps.refreshPresence();
  const path = deps.writeSidecar(messages);
  if (path === null) {
    deps.onSidecarError();
    return false;
  }
  deps.onSidecarSynced(path);
  return true;
}
