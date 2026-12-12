// Live WebSocket connections (/v1/events) by the browser session that opened them, so a revoked
// session (sign-out) or a disabled member stops receiving document-change events at once instead
// of when the socket happens to drop. The front tags the upgrade request after it authenticates
// the session; composeHost's onWsConnection hands the completed socket and that request to
// `track`. Provider none never tags, so nothing is tracked or closed there.

import type * as http from "node:http";
import type { Duplex } from "node:stream";

export interface SessionSocketTag {
  sessionId: string;
  memberId: string;
}

export interface SessionSockets {
  /** Record who an upgrade request authenticated as (called before the handshake completes). */
  tag(req: http.IncomingMessage, tag: SessionSocketTag): void;
  /** Adopt a completed socket under its request's tag. An untagged request is ignored. */
  track(socket: Duplex, req: http.IncomingMessage): void;
  /** Destroy every socket opened by `sessionId`. Returns how many were open. */
  closeSession(sessionId: string): number;
  /** Destroy every socket opened by any session of `memberId`. Returns how many were open. */
  closeMember(memberId: string): number;
  /** Tracked sockets right now. */
  size(): number;
}

export function createSessionSockets(): SessionSockets {
  const tags = new WeakMap<http.IncomingMessage, SessionSocketTag>();
  const bySession = new Map<string, Set<Duplex>>();
  const byMember = new Map<string, Set<Duplex>>();
  const tracked = new Map<Duplex, SessionSocketTag>();

  const addTo = (index: Map<string, Set<Duplex>>, key: string, socket: Duplex): void => {
    let set = index.get(key);
    if (set === undefined) {
      set = new Set();
      index.set(key, set);
    }
    set.add(socket);
  };
  const removeFrom = (index: Map<string, Set<Duplex>>, key: string, socket: Duplex): void => {
    const set = index.get(key);
    if (set === undefined) return;
    set.delete(socket);
    if (set.size === 0) index.delete(key);
  };
  const forget = (socket: Duplex): void => {
    const tag = tracked.get(socket);
    if (tag === undefined) return;
    tracked.delete(socket);
    removeFrom(bySession, tag.sessionId, socket);
    removeFrom(byMember, tag.memberId, socket);
  };
  const destroyAll = (set: Set<Duplex> | undefined): number => {
    if (set === undefined) return 0;
    const sockets = [...set];
    for (const socket of sockets) {
      forget(socket);
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    }
    return sockets.length;
  };

  return {
    tag(req, tag) {
      tags.set(req, { sessionId: tag.sessionId, memberId: tag.memberId });
    },
    track(socket, req) {
      const tag = tags.get(req);
      if (tag === undefined || socket.destroyed) return;
      tracked.set(socket, tag);
      addTo(bySession, tag.sessionId, socket);
      addTo(byMember, tag.memberId, socket);
      socket.once("close", () => forget(socket));
    },
    closeSession: (sessionId) => destroyAll(bySession.get(sessionId)),
    closeMember: (memberId) => destroyAll(byMember.get(memberId)),
    size: () => tracked.size,
  };
}
