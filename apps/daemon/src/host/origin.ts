const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

function extractHostname(hostHeader: string): string {
  // Handle IPv6 addresses like [::1]:port
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    if (end === -1) return hostHeader;
    return hostHeader.slice(0, end + 1);
  }
  // Handle hostname:port
  const colonIdx = hostHeader.lastIndexOf(":");
  if (colonIdx === -1) return hostHeader;
  return hostHeader.slice(0, colonIdx);
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined || hostHeader === "") return false;
  const hostname = extractHostname(hostHeader);
  return LOOPBACK_HOSTNAMES.has(hostname);
}

/**
 * Cloud-host extension of the Host gate: accept a request whose Host header
 * names one of the explicitly configured public hostnames (e.g.
 * "docs.example.com"). Loopback remains authoritative for local mode;
 * this only widens the gate when the operator opted specific hostnames in,
 * so the DNS-rebinding defence stays fail-closed for everything else.
 */
export function isAllowedHost(hostHeader: string | undefined, allowedHosts: string[]): boolean {
  if (hostHeader === undefined || hostHeader === "" || allowedHosts.length === 0) return false;
  const hostname = extractHostname(hostHeader).toLowerCase();
  return allowedHosts.some((h) => h.toLowerCase() === hostname);
}

function isLoopbackOrigin(origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  return LOOPBACK_HOSTNAMES.has(parsed.hostname);
}

/**
 * Determines whether a request's origin should be allowed.
 *
 * When `origin` is present (cross-origin or same-origin browser requests):
 *   - loopback origins (http://localhost, http://127.0.0.1, http://[::1]) are always allowed
 *   - any origin in `allowed` is allowed
 *
 * When `origin` is undefined (same-origin navigations, non-browser clients, curl, etc.):
 *   - If `opts` is NOT provided (API surface gate): absent Origin is permitted.
 *     The /v1 API surface authenticates via bearer token; non-browser clients
 *     (curl, the sync daemon, SDK callers) must not be blocked at this gate.
 *   - If `opts` IS provided (UI surface gate with fetch-metadata enforcement): only permit
 *     when Sec-Fetch signals confirm a browser navigation:
 *       - secFetchSite === 'same-origin'
 *       - secFetchSite === 'none' AND secFetchDest === 'document'  (top-level navigation)
 *       - secFetchDest === 'document' with any site, including 'cross-site' — a top-level
 *         document navigation, e.g. the redirect back from the identity provider after
 *         sign-in (the chain is scored at its most restrictive hop, so it lands as
 *         cross-site with no Origin). The initiator's page is replaced and same-origin
 *         policy blocks it reading the response, so nothing leaks; cross-site
 *         SUBRESOURCE reads still fail closed, which is what this gate is for.
 *     All other absent-origin cases fail closed (return false).
 *
 * Note: isLoopbackHost(Host) remains the authoritative defence against DNS-rebinding attacks.
 * This function handles origin-level gating only; it does not replace the Host check.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  allowed: string[],
  opts?: { secFetchSite?: string; secFetchDest?: string },
): boolean {
  if (origin !== undefined) {
    // Origin is present — validate against loopback and allowlist.
    if (isLoopbackOrigin(origin)) return true;
    return allowed.includes(origin);
  }

  // Origin is absent.
  if (opts === undefined) {
    // No fetch-metadata enforcement requested (API surface gate): allow header-less clients.
    return true;
  }

  // Fetch-metadata enforcement requested (UI surface gate): only permit when Sec-Fetch
  // signals confirm a same-origin browser navigation.
  const site = opts.secFetchSite;
  const dest = opts.secFetchDest;

  if (site === "same-origin") return true;
  if (site === "none" && dest === "document") return true;
  if (dest === "document") return true;

  // No Sec-Fetch headers at all, or a cross-site/same-site subresource without an Origin
  // header — fail closed.
  return false;
}
