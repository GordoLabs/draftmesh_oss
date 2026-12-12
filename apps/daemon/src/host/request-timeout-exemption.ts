// ---------------------------------------------------------------------------
// Issue #1506 (design D13): the one route that may outlast `server.requestTimeout`.
//
// `server.requestTimeout` (#1049, CLOUD_REQUEST_TIMEOUT_MS) bounds how long a
// client may take to send a WHOLE request, headers and body. Node applies it
// per server, never per route, and that is right for every route but one: a
// workspace import is up to 1 GiB, and at a few Mbit/s an upload that is
// moving the whole time takes far longer than two minutes.
//
// Node reports an expired request as a `clientError` (ERR_HTTP_REQUEST_TIMEOUT)
// and, when nothing listens, answers 408 and destroys the socket. The listener
// installed here spares exactly the requests a route has marked, and only
// while their body is still arriving; for everything else it gives Node's own
// answer. A spared request is no longer watched by Node at all (its connection
// leaves the checker's list), so the route that marks one owns its bound: the
// import's spool has a stall window and an absolute cap of its own.
// ---------------------------------------------------------------------------

import type * as http from "node:http";
import type { Duplex } from "node:stream";

/** Socket → the request on it that a route exempted. */
const exempt = new WeakMap<object, http.IncomingMessage>();

/**
 * Exempt `req` from the server's request timeout while its body arrives. Call
 * only once the caller is authorized, and only from a route that bounds the
 * body by progress itself. The exemption ends with the request: a keep-alive
 * follow-up on the same socket is a different request and is never spared.
 */
export function exemptFromRequestTimeout(req: http.IncomingMessage): void {
  exempt.set(req.socket, req);
}

/** End an exemption early (the body is in, or the route gave up on it). */
export function endRequestTimeoutExemption(req: http.IncomingMessage): void {
  if (exempt.get(req.socket) === req) exempt.delete(req.socket);
}

function isExempt(socket: Duplex): boolean {
  const req = exempt.get(socket);
  return req !== undefined && !req.complete && !req.destroyed;
}

/** Node's own answers when no `clientError` listener is installed (lib/_http_server.js). */
function defaultAnswer(code: string | undefined): string {
  const status =
    code === "HPE_HEADER_OVERFLOW"
      ? "431 Request Header Fields Too Large"
      : code === "HPE_CHUNK_EXTENSIONS_OVERFLOW"
        ? "413 Payload Too Large"
        : code === "ERR_HTTP_REQUEST_TIMEOUT"
          ? "408 Request Timeout"
          : "400 Bad Request";
  return `HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`;
}

/**
 * Install the listener on `server`. Every client error but a spared timeout
 * gets exactly Node's default: a status line when the socket is writable and
 * no response head has gone out, then the socket destroyed.
 */
export function installRequestTimeoutExemption(server: http.Server): void {
  server.on("clientError", (err: NodeJS.ErrnoException, socket: Duplex) => {
    if (err.code === "ERR_HTTP_REQUEST_TIMEOUT" && isExempt(socket)) return;
    // Node's own test: no response in flight, or none of it written yet.
    const inFlight = (socket as Duplex & { _httpMessage?: { _headerSent?: boolean } | null })._httpMessage;
    if (socket.writable && (inFlight === undefined || inFlight === null || inFlight._headerSent !== true)) {
      socket.write(defaultAnswer(err.code));
    }
    socket.destroy(err);
  });
}
