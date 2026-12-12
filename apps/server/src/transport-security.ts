// ---------------------------------------------------------------------------
// Transport security for the hosted listeners: the TLS / trusted-proxy gate
// every credential-bearing door applies, and the trusted-proxy CIDR matcher the
// client-IP derivation shares (issue #1407 Wave F moved these out of
// sync-service.ts, whose /sync wire is deleted).
// ---------------------------------------------------------------------------

import { BlockList } from "node:net";
import { increment } from "@draftmesh/platform/obs/metrics";

/** The two settings the transport gate reads. */
export interface TransportSecurityConfig {
  /** When true, a request is admitted only via a trusted proxy that forwarded https. */
  requireSecureTransport: boolean;
  /** CIDRs/IPs of the reverse proxies whose X-Forwarded-* headers are believed. */
  trustedProxyCidrs?: string[];
}

/** Alias kept for the implementation brief's name. */
export type TransportSecurityDeps = TransportSecurityConfig;

/**
 * Compiles a list of CIDR/IP strings into a BlockList.
 * Throws a descriptive error (naming the offending entry) on invalid input
 * so callers can fail fast at startup with a clear diagnostic rather than
 * surfacing as an opaque 500 on the first request.
 */
export function compileTrustedProxyCidrs(cidrs: string[]): BlockList {
  const list = new BlockList();
  for (const cidr of cidrs) {
    try {
      const slashIdx = cidr.indexOf("/");
      if (slashIdx === -1) {
        // Plain IP — addAddress
        const family = cidr.includes(":") ? "ipv6" : "ipv4";
        list.addAddress(cidr, family);
      } else {
        // CIDR notation — addSubnet
        const addr = cidr.slice(0, slashIdx);
        const prefix = parseInt(cidr.slice(slashIdx + 1), 10);
        const family = addr.includes(":") ? "ipv6" : "ipv4";
        list.addSubnet(addr, prefix, family);
      }
    } catch (err) {
      increment("config.trusted_proxy_cidr_invalid", { cidr });
      throw new Error(
        `trustedProxyCidrs: invalid entry "${cidr}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  return list;
}

/** Module-level cache: maps a serialized CIDR list to its compiled BlockList. */
const _blockListCache = new Map<string, BlockList>();

/**
 * Returns true only when peerIp is one of the trusted proxy CIDRs/IPs.
 * Fails closed: returns false if peerIp is undefined or cidrs is empty/undefined.
 * Uses node:net BlockList so no external dependencies are required.
 * The BlockList is compiled once per unique CIDR list and cached.
 */
export function isTrustedProxyPeer(
  peerIp: string | undefined,
  cidrs: string[] | undefined
): boolean {
  if (!peerIp || !cidrs || cidrs.length === 0) return false;

  const cacheKey = cidrs.join("\0");
  let list = _blockListCache.get(cacheKey);
  if (list === undefined) {
    list = compileTrustedProxyCidrs(cidrs);
    _blockListCache.set(cacheKey, list);
  }

  const peerFamily = peerIp.includes(":") ? "ipv6" : "ipv4";
  return list.check(peerIp, peerFamily);
}

/**
 * Shared TLS/trusted-proxy gate: transport is considered secure only when the
 * immediate socket peer is a trusted proxy AND that proxy forwarded "https".
 * A spoofed X-Forwarded-Proto: https from an untrusted peer is rejected. When
 * no trustedProxyCidrs are configured the gate fails closed (never trusts the
 * header), so requireSecureTransport with an empty allowlist always blocks.
 *
 * Every credential-bearing hosted door (the API-token and agent MCP gates, the
 * guest and waitlist listeners) applies this same gate.
 */
export function isRequestTransportSecure(
  deps: TransportSecurityConfig,
  req: { forwardedProto?: string; peerIp?: string }
): boolean {
  if (!deps.requireSecureTransport) return true;

  const proxyTrusted = isTrustedProxyPeer(req.peerIp, deps.trustedProxyCidrs);
  if (!proxyTrusted) {
    increment("request.insecure_transport", { reason: "untrusted_peer" });
  } else if (req.forwardedProto !== "https") {
    increment("request.insecure_transport", { reason: "not_https" });
  }
  return proxyTrusted && req.forwardedProto === "https";
}
