// Host discovery.
//
// A DiscoveryProvider abstracts how the connection payload reaches the page:
//   - the cloud host (and the Vite dev harness) serves it at
//     `/__draftmesh/discovery` on the origin that served the page;
//   - tests feed stub payloads directly.
// Whatever the source, the payload is validated-then-used: anything
// malformed or partial collapses to "no discovery" (→ unreachable), and a
// request is never sent with an undefined token.

/** The validated subset of the discovery file the client needs to connect. */
export interface Discovery {
  port: number;
  token: string;
  /**
   * True when discovery came from the origin that served the page (cloud
   * host). Clients must then use relative URLs (and wss:// on https pages)
   * instead of loopback `port` — the port is the host's internal listen port,
   * not the public one.
   */
  sameOrigin?: boolean;
}

/**
 * A source of the raw (untrusted) discovery payload.
 * `load()` must never throw; return `null` when nothing is available.
 */
export interface DiscoveryProvider {
  load(): Promise<unknown>;
}

/**
 * Sentinel returned in place of a raw payload when the discovery endpoint
 * responded but gated the request behind auth (401/403). Distinguishes
 * "host alive, auth required/denied" from "unreachable" (`null`).
 */
export interface DiscoveryAuthGate {
  kind: "dm-auth-gate";
  /** 401: sign in first. 403: signed in, but this account may not open this server. */
  httpStatus: 401 | 403;
}

/** Type guard for {@link DiscoveryAuthGate}. Never throws. */
export function isDiscoveryAuthGate(raw: unknown): raw is DiscoveryAuthGate {
  if (raw === null || typeof raw !== "object") return false;
  const rec = raw as Record<string, unknown>;
  if (rec["kind"] !== "dm-auth-gate") return false;
  return rec["httpStatus"] === 401 || rec["httpStatus"] === 403;
}

/**
 * Validate an untrusted discovery payload. Accepts an object or a JSON
 * string; returns `null` for anything that is not a well-formed record with
 * a usable `port` and `token`. Never throws.
 */
export function parseDiscovery(raw: unknown): Discovery | null {
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value === null || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  const port = rec["port"];
  const token = rec["token"];
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return null;
  }
  if (typeof token !== "string" || token.length === 0) return null;
  const sameOrigin = rec["sameOrigin"];
  if (sameOrigin === true) return { port, token, sameOrigin: true };
  return { port, token };
}

/**
 * Fetches `/__draftmesh/discovery` from the origin that served the page.
 * Two servers publish it: the Vite dev harness (loopback payload) and the
 * cloud host (same-origin payload with `sameOrigin: true`). The cloud host
 * cookie-gates this endpoint, so a 401/403 response means "host alive but
 * auth required/denied" — that must not collapse to `null` (unreachable), so
 * it resolves to a typed {@link DiscoveryAuthGate} sentinel instead. Any
 * other non-ok response — e.g. an SPA fallback answering with index.html —
 * fails JSON parsing or validation and collapses to null.
 */
export function sameOriginDiscoveryProvider(fetchFn: typeof fetch = fetch): DiscoveryProvider {
  return {
    async load(): Promise<unknown> {
      try {
        const res = await fetchFn("/__draftmesh/discovery");
        if (res.status === 401 || res.status === 403) {
          // The body is never read: a gate carries no reason the client acts on.
          const gate: DiscoveryAuthGate = { kind: "dm-auth-gate", httpStatus: res.status };
          return gate;
        }
        if (!res.ok) return null;
        return (await res.json()) as unknown;
      } catch {
        return null;
      }
    },
  };
}

/** @deprecated Renamed — the endpoint is no longer dev-harness-only. */
export const devHarnessDiscoveryProvider = sameOriginDiscoveryProvider;

/**
 * Tries each provider in order; first payload that validates wins. If none
 * validates but at least one provider reported a {@link DiscoveryAuthGate},
 * the first such gate is returned so callers can distinguish "auth
 * required/denied" from "unreachable".
 */
export function compositeDiscoveryProvider(providers: DiscoveryProvider[]): DiscoveryProvider {
  return {
    async load(): Promise<unknown> {
      let authGate: DiscoveryAuthGate | null = null;
      for (const provider of providers) {
        let raw: unknown = null;
        try {
          raw = await provider.load();
        } catch {
          raw = null;
        }
        if (parseDiscovery(raw) !== null) return raw;
        if (authGate === null && isDiscoveryAuthGate(raw)) authGate = raw;
      }
      return authGate ?? null;
    },
  };
}
