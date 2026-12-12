import type { DaemonRequest } from "./connection-store";

type WarmRead = { expires: number; response: Promise<Response | null> };
const sessions = new WeakMap<DaemonRequest, { reads: Map<string, WarmRead>; request: DaemonRequest }>();

/** A session-scoped, one-use response cache. Mutations and later refreshes
 * always reach the server; a reconnect creates a new capability and cache. */
export function bootRequest(request: DaemonRequest): DaemonRequest {
  return sessions.get(request)?.request ?? request;
}

export function primeBootReads(request: DaemonRequest): void {
  if (sessions.has(request)) return;
  const reads = new Map<string, WarmRead>();
  const wrapped: DaemonRequest = async (path, init) => {
    const cached = reads.get(path);
    if ((init?.method ?? "GET") !== "GET" || init?.body !== undefined) {
      // A boot write can invalidate any speculative answer before it is used.
      reads.clear();
      return request(path, init);
    }
    if (init?.cache !== undefined) reads.delete(path);
    if (cached === undefined || init?.headers !== undefined || init?.cache !== undefined) return request(path, init);
    reads.delete(path);
    if (cached.expires < Date.now()) return request(path, init);
    const response = await cached.response;
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return response ?? request(path, init);
  };
  sessions.set(request, { reads, request: wrapped });
  // URL-directed reads must wait for workspace membership and grant fallback.
  // ProtectedShell starts the tree and doc together after that validation.
  const paths = ["/v1/workspaces", "/v1/identity"];
  for (const path of paths) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    reads.set(path, {
      expires: Date.now() + 30_000,
      response: request(path, { signal: controller.signal }).catch(() => null).finally(() => clearTimeout(timer)),
    });
  }
}
