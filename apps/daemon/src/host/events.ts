import type { Duplex } from "node:stream";
import { increment } from "@draftmesh/platform/obs/metrics";
import type { DaemonEvent } from "@draftmesh/contracts";

// ---------------------------------------------------------------------------
// /v1/events fan-out hub.
//
// The host's upgrade gate completes the WebSocket handshake; this hub owns the
// accepted sockets and pushes server→client text frames. The stream is
// push-only in v0: incoming client frames are drained and ignored.
// ---------------------------------------------------------------------------

/**
 * Interval between server→client WS ping frames. Reverse proxies and CDNs
 * drop idle connections (Cloudflare ~100s, default nginx/Caddy upstream
 * timeouts similar), and the events stream can legitimately be silent for
 * long stretches — the ping keeps the connection classified as active.
 */
export const HEARTBEAT_INTERVAL_MS = 30_000;

/** Encode one unmasked server→client WebSocket ping frame (FIN, opcode 0x9). */
export function encodePingFrame(): Buffer {
  return Buffer.from([0x89, 0x00]);
}

/**
 * Encode one unmasked server→client WebSocket text frame (FIN, opcode 0x1)
 * per RFC 6455 §5.2.
 */
export function encodeTextFrame(payload: string): Buffer {
  const bytes = Buffer.from(payload, "utf8");
  const len = bytes.length;

  let header: Buffer;
  if (len <= 125) {
    header = Buffer.from([0x81, len]);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, bytes]);
}

export interface EventHub {
  /** Adopt a socket whose WS handshake has already completed. */
  addClient(socket: Duplex): void;
  /** Push one JSON event to every connected client. */
  broadcast(event: DaemonEvent): void;
  clientCount(): number;
  /** Destroy every client socket (daemon shutdown). */
  close(): void;
}

// Maximum buffered bytes before a slow client is forcibly dropped.
const BACKPRESSURE_CAP_BYTES = 1 * 1024 * 1024; // 1 MiB

export function createEventHub(): EventHub {
  const clients = new Set<Duplex>();

  // Client pong frames arrive on the drained-and-ignored incoming stream, so
  // no pong bookkeeping is needed — the ping exists purely to generate
  // traffic that keeps intermediaries from reaping the idle connection.
  const heartbeat = setInterval(() => {
    if (clients.size === 0) return;
    const frame = encodePingFrame();
    for (const socket of clients) {
      try {
        socket.write(frame);
      } catch {
        clients.delete(socket);
        socket.destroy();
        increment("daemon.events.write_error");
      }
    }
    increment("daemon.events.heartbeat");
  }, HEARTBEAT_INTERVAL_MS);
  // Never keep the process alive just for the heartbeat.
  heartbeat.unref();

  return {
    addClient(socket: Duplex): void {
      clients.add(socket);
      increment("daemon.events.client_connected");

      let disconnected = false;
      const disconnect = (): void => {
        if (disconnected) return;
        disconnected = true;
        clients.delete(socket);
        increment("daemon.events.client_disconnected");
      };
      socket.on("close", disconnect);
      socket.on("end", disconnect);
      socket.on("error", (err: Error) => {
        increment("daemon.events.socket_error", {
          cause: (err as NodeJS.ErrnoException).code ?? err.name ?? "unknown",
        });
        disconnect();
        socket.destroy();
      });
      // Push-only stream: drain incoming frames without parsing them.
      socket.on("data", () => {});
    },

    broadcast(event: DaemonEvent): void {
      const frame = encodeTextFrame(JSON.stringify(event));
      for (const socket of clients) {
        try {
          const drained = socket.write(frame);
          if (!drained && socket.writableLength > BACKPRESSURE_CAP_BYTES) {
            clients.delete(socket);
            socket.destroy();
            increment("daemon.events.client_dropped");
          }
        } catch {
          clients.delete(socket);
          socket.destroy();
          increment("daemon.events.write_error");
        }
      }
      increment("daemon.events.broadcast");
    },

    clientCount(): number {
      return clients.size;
    },

    close(): void {
      clearInterval(heartbeat);
      for (const socket of clients) {
        socket.destroy();
      }
      clients.clear();
    },
  };
}
