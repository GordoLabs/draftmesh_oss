// OSS sign-in hardening: the client key the anonymous auth limiters count against, and the
// in-memory sliding-window limiter they count with (external.ts flow creation, callbacks and code
// exchanges; cli-authorize's POST /cli/token).
//
// Single-process by design, like PendingStore: the OSS host is one process.
//
// Client key. With `trustedProxy` false (the default) the key is the socket peer and any
// X-Forwarded-For header is ignored: a direct caller can write that header. With `trustedProxy`
// true (server.trustedProxy: DraftMesh sits behind a TLS proxy) the header is honoured only when
// the socket peer is itself in a proxy range (loopback, private, link-local, ULA: see
// PROXY_PEER_RANGES); a peer outside them reached DraftMesh without the proxy, so its header is
// ignored and the peer is the key. From an honoured header the key is found walking RIGHT to left:
// entries in a proxy range are inner proxy hops and are skipped (ALB -> nginx ingress appends
// "client, 10.0.1.5"); the first public address is the client. Every entry left of that was
// written by the client (an appending proxy, such as nginx's $proxy_add_x_forwarded_for or a cloud
// load balancer, keeps what the client sent), so it is never used, and the walk stops at the first
// entry that is not an address. When the walk finds no public address the key is the right-most
// valid entry (or the peer) and is `shared`, like a private socket peer. (Close to trustedClientIp
// in guest/rate-limit.ts.) Limitation: a proxy that connects from a PUBLIC address (a CDN or cloud
// load balancer reaching the origin directly) is not recognised, so its requests key on its own
// address; naming such proxies needs a CIDR setting, which the boolean does not carry.
//
// IPv6 keys are the /64 (one standard end-site allocation), so one host cannot rotate through
// fresh budgets inside its own prefix. IPv4-mapped IPv6 is IPv4.
//
// Shared keys. A key taken from a socket peer on loopback, a private range, link-local or ULA is
// most likely a reverse proxy's address, shared by everyone behind it (no server.trustedProxy, or
// a trusted proxy that sent no usable header). clientKeyInfo reports it as `shared`: a per-key
// budget on such a key is one any caller could spend for everyone, so a limiter that would refuse
// real people on it (flow creation, code exchanges) does not apply per key there, and only the
// global ceilings in external.ts bound it; any caller behind that proxy can fill those. The
// address alone cannot tell a proxy from a client, so a deployment where LAN clients connect
// DIRECTLY (no proxy) also gets shared keys and loses the per-key flow-creation and exchange caps.
//
// Memory. Every limiter holds at most `maxKeys` keys and at most `limit` timestamps per key. When
// the map is full of live keys a NEW key is refused (rate limited), never admitted by evicting a
// live one: eviction would hand a flooder a fresh budget for every address it rotates through.

import type * as http from "node:http";
import { BlockList, isIP } from "node:net";

/** Longest X-Forwarded-For entry worth parsing as an address (bracketed IPv6 with a zone id fits). */
const MAX_ADDRESS_CHARS = 64;
/** While the map is full, sweep expired keys at most this often. */
const FULL_SWEEP_INTERVAL_MS = 1000;

/** A canonical address, or null when `raw` is not an IP address. IPv4-mapped IPv6 becomes IPv4. */
export function normalizeAddress(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  let v = raw.trim();
  if (v === "" || v.length > MAX_ADDRESS_CHARS) return null;
  if (v.startsWith("[") && v.endsWith("]")) v = v.slice(1, -1);
  if (isIP(v) === 0) return null;
  v = v.toLowerCase();
  if (v.startsWith("::ffff:") && isIP(v.slice(7)) === 4) return v.slice(7);
  return v;
}

/** The eight hextets of a valid IPv6 address (zone id dropped, an embedded IPv4 tail folded in). */
function ipv6Hextets(addr: string): number[] | null {
  let v = addr;
  const zone = v.indexOf("%");
  if (zone !== -1) v = v.slice(0, zone);
  const lastColon = v.lastIndexOf(":");
  const tail = v.slice(lastColon + 1);
  if (tail.includes(".")) {
    const o = tail.split(".").map((x) => Number(x));
    if (o.length !== 4 || o.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
    v = `${v.slice(0, lastColon + 1)}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = v.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string | undefined): number[] =>
    part === undefined || part === "" ? [] : part.split(":").map((h) => parseInt(h, 16));
  const head = parse(halves[0]);
  const rest = parse(halves[1]);
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const all = [...head, ...Array<number>(fill).fill(0), ...rest];
  if (all.length !== 8 || all.some((h) => !Number.isInteger(h) || h < 0 || h > 0xffff)) return null;
  return all;
}

/** The limiter key for a normalized address: IPv4 as is, IPv6 as its /64. */
function keyForAddress(addr: string): string {
  if (isIP(addr) !== 6 && !addr.includes(":")) return addr;
  const hextets = ipv6Hextets(addr);
  if (hextets === null) return addr;
  return `${hextets.slice(0, 4).map((h) => h.toString(16)).join(":")}::/64`;
}

/** Addresses a reverse proxy in front of DraftMesh typically connects from. */
const PROXY_PEER_RANGES = (() => {
  const list = new BlockList();
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addSubnet("10.0.0.0", 8, "ipv4");
  list.addSubnet("172.16.0.0", 12, "ipv4");
  list.addSubnet("192.168.0.0", 16, "ipv4");
  list.addSubnet("169.254.0.0", 16, "ipv4");
  list.addAddress("::1", "ipv6");
  list.addSubnet("fc00::", 7, "ipv6");
  list.addSubnet("fe80::", 10, "ipv6");
  return list;
})();

/** Whether an address is one a proxy in front of this server may connect from. */
export function isProxyPeerRange(addr: string): boolean {
  const family = isIP(addr);
  if (family === 0) return false;
  try {
    if (family === 4) return PROXY_PEER_RANGES.check(addr, "ipv4");
    const zone = addr.indexOf("%");
    return PROXY_PEER_RANGES.check(zone === -1 ? addr : addr.slice(0, zone), "ipv6");
  } catch {
    return false;
  }
}

/** The X-Forwarded-For entries in order, or [] when there is no header. */
function forwardedForEntries(req: http.IncomingMessage): string[] {
  const header = req.headers["x-forwarded-for"];
  const joined = Array.isArray(header) ? header.join(",") : header;
  if (typeof joined !== "string") return [];
  return joined.split(",");
}

export interface ClientKeyInfo {
  /** What the per-key limiters count against. */
  key: string;
  /** True when the key is most likely a proxy shared by many people (see the file comment). */
  shared: boolean;
}

/** The key the anonymous auth limiters count a request against, and whether it is shared. */
export function clientKeyInfo(req: http.IncomingMessage, trustedProxy: boolean): ClientKeyInfo {
  const raw = req.socket?.remoteAddress;
  const peer = normalizeAddress(raw);
  if (peer === null) return { key: raw ?? "unknown", shared: true };
  const peerShared = isProxyPeerRange(peer);
  // The header only counts when it came from a proxy: a peer outside the proxy ranges wrote it itself.
  if (trustedProxy && peerShared) {
    const entries = forwardedForEntries(req);
    let rightmostPrivate: string | null = null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const addr = normalizeAddress(entries[i]);
      // Everything left of a non-address was written by the client: stop, never skip past it.
      if (addr === null) break;
      if (!isProxyPeerRange(addr)) return { key: keyForAddress(addr), shared: false };
      rightmostPrivate ??= addr;
    }
    if (rightmostPrivate !== null) return { key: keyForAddress(rightmostPrivate), shared: true };
  }
  return { key: keyForAddress(peer), shared: peerShared };
}

/** The key the anonymous auth limiters count a request against (see the file comment). */
export function clientKey(req: http.IncomingMessage, trustedProxy: boolean): string {
  return clientKeyInfo(req, trustedProxy).key;
}

export type RateDecision = { ok: true } | { ok: false; retryAfterSeconds: number };

export interface SlidingWindowLimiter {
  /** Counts one hit for `key` when under the limit; refuses (and counts nothing) when at it. */
  hit(key: string): RateDecision;
  /** What `hit` would answer, counting nothing. */
  check(key: string): RateDecision;
  /** Keys currently held. */
  size(): number;
  clear(): void;
}

export function createSlidingWindowLimiter(opts: {
  limit: number;
  windowMs: number;
  maxKeys: number;
  now?: () => number;
}): SlidingWindowLimiter {
  const now = opts.now ?? Date.now;
  const limit = Math.max(1, Math.floor(opts.limit));
  const maxKeys = Math.max(1, Math.floor(opts.maxKeys));
  const windowMs = opts.windowMs;
  /** key → hit times inside the window, ascending; never empty. */
  const hits = new Map<string, number[]>();
  let lastFullSweep = Number.NEGATIVE_INFINITY;

  const liveHits = (key: string, cutoff: number): number[] | undefined => {
    const list = hits.get(key);
    if (list === undefined) return undefined;
    let i = 0;
    while (i < list.length && list[i]! <= cutoff) i++;
    if (i === list.length) {
      hits.delete(key);
      return undefined;
    }
    if (i > 0) list.splice(0, i);
    return list;
  };

  const sweep = (cutoff: number): void => {
    for (const [key, list] of hits) {
      const last = list[list.length - 1];
      if (last === undefined || last <= cutoff) hits.delete(key);
    }
  };

  const retryAfter = (oldest: number, at: number): number => Math.max(1, Math.ceil((oldest + windowMs - at) / 1000));

  const decide = (key: string, count: boolean): RateDecision => {
    const at = now();
    const cutoff = at - windowMs;
    const list = liveHits(key, cutoff);
    if (list === undefined) {
      if (hits.size >= maxKeys && at - lastFullSweep >= FULL_SWEEP_INTERVAL_MS) {
        lastFullSweep = at;
        sweep(cutoff);
      }
      if (hits.size >= maxKeys) {
        // Full of live keys: refuse the new key rather than evict a live one.
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)) };
      }
      if (count) hits.set(key, [at]);
      return { ok: true };
    }
    if (list.length >= limit) return { ok: false, retryAfterSeconds: retryAfter(list[0]!, at) };
    if (count) list.push(at);
    return { ok: true };
  };

  return {
    hit(key: string): RateDecision {
      return decide(key, true);
    },
    check(key: string): RateDecision {
      return decide(key, false);
    },
    size(): number {
      return hits.size;
    },
    clear(): void {
      hits.clear();
    },
  };
}
