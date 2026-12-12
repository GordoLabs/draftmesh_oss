// ---------------------------------------------------------------------------
// Minimal fixed-window rate limiter for the guest surface (STORY-005 NFR:
// "rate-limit guest endpoints — bearer tokens are phishable/shareable").
//
// The counter is a SEAM (hosted-only Phase 2 wave D, D4): `FixedWindowCounter`
// may answer synchronously (`createFixedWindowCounter`, in-memory, the default
// and the tests' counter) or with a Promise (`createPgFixedWindowCounter` in
// apps/server/src/rate/pg-fixed-window-counter.ts, one `rate_window` row per
// key and window, shared by every instance). Every limiter built on it is
// therefore async and awaits its counter; each takes an optional counter
// factory so the composition can hand it the shared one. With N instances, an
// in-memory counter is N times the ceiling — the shared counter is what keeps
// the limit the limit.
//
// Fixed window rather than a token bucket on purpose: the failure mode of a
// fixed window is a burst of up to 2x the limit across a boundary, which for
// abuse-throttling is irrelevant, and it costs one integer per key.
// ---------------------------------------------------------------------------

import { increment } from "@draftmesh/platform/obs/metrics";
import { isTrustedProxyPeer } from "../transport-security.js";

/**
 * The address the per-IP bucket keys on.
 *
 * In the deployed topology every socket peer is the TLS-terminating trusted
 * proxy, so keying on the peer alone collapses all guests into ONE global
 * bucket — tripping it 429s the entire guest surface, and a token-enumeration
 * attacker (one fresh token per probe) is never throttled per-source at all.
 * When — and only when — the peer IS a trusted proxy, the client is the
 * RIGHTMOST X-Forwarded-For entry: the one hop the trusted proxy itself
 * appended. Deeper entries are attacker-writable and ignored, as is the whole
 * header from an untrusted peer. (Trusting the last hop is sound for exactly
 * the reason `isRequestTransportSecure` already trusts the proxy's
 * X-Forwarded-Proto.)
 *
 * IPv6 keys normalize to the /64 so one standard end-site allocation cannot
 * rotate through fresh buckets; IPv4-mapped IPv6 collapses to plain IPv4.
 */
export function guestClientIp(
  peerIp: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustedProxyCidrs: string[] | undefined
): string | undefined {
  const ip = trustedClientIp(peerIp, forwardedFor, trustedProxyCidrs);
  return ip === undefined ? undefined : normalizeIpKey(ip);
}

/**
 * The same trust rules as `guestClientIp`, without the bucketing
 * normalization: the literal client address, for display/forensics (the
 * CLI-token mint's notice, issue #1070) where an IPv6 /64 key would
 * misreport what actually connected.
 */
export function trustedClientIp(
  peerIp: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustedProxyCidrs: string[] | undefined
): string | undefined {
  let ip = peerIp;
  if (peerIp !== undefined && isTrustedProxyPeer(peerIp, trustedProxyCidrs)) {
    const header = Array.isArray(forwardedFor)
      ? forwardedFor[forwardedFor.length - 1]
      : forwardedFor;
    const last = header?.split(",").pop()?.trim();
    if (last !== undefined && last !== "") ip = last;
    // A trusted proxy with no XFF falls back to the proxy address — a visible
    // misconfiguration (shared bucket) rather than an open bypass.
  }
  return ip;
}

/** Exported for direct unit testing of the normalization rules. */
export function normalizeIpKey(ip: string): string {
  let addr = ip;
  if (addr.startsWith("[") && addr.endsWith("]")) addr = addr.slice(1, -1);
  const lower = addr.toLowerCase();
  if (lower.startsWith("::ffff:") && lower.includes(".")) return lower.slice(7);
  if (!lower.includes(":")) return lower; // IPv4 as-is
  const [head = "", tail = ""] = lower.split("::", 2);
  const headParts = head === "" ? [] : head.split(":");
  const tailParts = tail === "" ? [] : tail.split(":");
  const missing = Math.max(0, 8 - headParts.length - tailParts.length);
  const full = [...headParts, ...Array<string>(missing).fill("0"), ...tailParts];
  // Canonicalize each hextet (strip leading zeros) so "0db8" and "db8" key
  // identically; a non-hex garbage hextet keys as itself rather than NaN.
  const canonical = full.slice(0, 4).map((h) => {
    const n = parseInt(h === "" ? "0" : h, 16);
    return Number.isNaN(n) ? h : n.toString(16);
  });
  return `${canonical.join(":")}::/64`;
}

export interface RateLimitConfig {
  /** Requests permitted per window, per distinct guest token. */
  perTokenPerWindow: number;
  /** Requests permitted per window, per peer IP — across ALL tokens. */
  perIpPerWindow: number;
  windowMs: number;
  /**
   * The asset class's own ceilings (issue #171). Optional so every existing
   * caller-built config — including the agent-MCP one threaded through
   * `compose-cloud-host`, which never serves assets — keeps compiling and
   * keeps its current behavior; the fallback is applied inside
   * `createGuestRateLimiter`, never at a literal site, so an omitted field
   * can never reach a bucket as `undefined`.
   */
  assetPerTokenPerWindow?: number;
  assetPerIpPerWindow?: number;
  /**
   * The open page's update probe (#741 D10, `GET …/changed`): its own bucket,
   * so a page polling once a minute never draws down the read/comment budget,
   * and a ceiling of its own, so the probe is never a cheaper way to test
   * tokens than `/doc`. Optional for the same reason as the asset pair.
   */
  probePerTokenPerWindow?: number;
  probePerIpPerWindow?: number;
  /**
   * #1191 D13: the page-less write class (`"guest-api-write"`) — a comment,
   * edit, withdraw or sign-off POST that carries no valid signed page session.
   * It counts IN ADDITION to the default bucket, on its OWN window (ten
   * minutes by default, not the default class's one): an agent driving a
   * guest link through the API gets a handful of posts per window, while a
   * person on the page is never slowed by it. Optional for the same reason as
   * the asset pair, and with the same fallback: an omitted field takes the
   * config's own default ceiling or window, so a caller-built config (every
   * test suite's generous one) keeps exactly the throttling it had.
   */
  agentWritePerTokenPerWindow?: number;
  agentWritePerIpPerWindow?: number;
  agentWriteWindowMs?: number;
}

/**
 * Which ceiling a request counts against. Asset GETs get their own bucket
 * because they are a *rendering* cost, not a user action: one page view is
 * one doc read plus one request per referenced image, so sharing a bucket
 * meant a >60-image page could not finish rendering, and an image-heavy page
 * could 429 the guest out of commenting. The write path's budget is untouched
 * — `doc` and `comment` still share the original ceilings, and asset traffic
 * no longer draws them down.
 */
export type RateLimitClass = "default" | "asset" | "probe" | "guest-api-write";

/**
 * Conservative defaults. A real guest opens the doc once and leaves a handful
 * of comments; these are far above that and far below anything useful for
 * enumeration. The per-IP ceiling is the higher of the two because one office
 * NAT can legitimately carry several guests.
 */
export const DEFAULT_GUEST_RATE_LIMIT: RateLimitConfig = {
  perTokenPerWindow: 60,
  perIpPerWindow: 120,
  windowMs: 60_000,
  // Asset ceilings, sized from what a page actually costs rather than by
  // feel. One render of a shared page issues one request per referenced
  // image; 600/min carries a 60-image page rendered ten times a minute
  // (reloads, remounts, blob re-fetch) with headroom, and there is no
  // enumeration value in the headroom: the guest asset route already
  // restricts reads to the images referenced by the marker-stripped content
  // this token can see, so a bigger budget buys an attacker only re-reads of
  // bytes they were already served.
  assetPerTokenPerWindow: 600,
  // The per-IP ceiling keeps the per-token ratio GENEROUS on purpose. The
  // existing 2:1 was sized for "several guests behind one office NAT" of
  // ordinary traffic; at 2:1 two guests each opening an image-heavy page
  // would re-break exactly the bug this split fixes, with the IP scope as
  // the new limiter. 10x carries a whole team on one NAT — which is the
  // realistic shape of a shared link — and matters more here than usual for
  // two reasons: an IPv6 end-site collapses to ONE /64 key, and `check`
  // counts BOTH keys even after the token bucket has denied (deliberately,
  // see below), so one client in a render loop draws down its neighbours'
  // budget. Sizing the IP ceiling well above the token ceiling is what keeps
  // that anti-hammering property from becoming a neighbour-visible outage.
  assetPerIpPerWindow: 6000,
  // #741 D10: one visible tab polls once a minute and probes again when it
  // comes back into view, so 12 per token is several tabs' worth with room
  // for backoff jitter. The IP ceiling carries a team on one NAT, each with a
  // tab or two open, and is far below anything useful for enumeration.
  probePerTokenPerWindow: 12,
  probePerIpPerWindow: 600,
  // #1191 D13: a page-less write is an agent (or a script) posting through
  // the link. Ten per token per ten minutes is a long review's worth of
  // agent comments; thirty per IP carries a few such agents behind one NAT
  // and is far below anything useful for flooding a document. A person on
  // the page sends a signed page session and never draws on this bucket.
  agentWritePerTokenPerWindow: 10,
  agentWritePerIpPerWindow: 30,
  agentWriteWindowMs: 600_000,
};

export type RateLimitOutcome =
  | { allowed: true }
  | { allowed: false; scope: "token" | "ip" };

/**
 * Builds the counter for one window length. A limiter that needs two windows
 * (the guest limiter's page-less write class) calls it twice; the composition
 * passes one that returns a shared, namespaced Postgres counter.
 */
export type FixedWindowCounterFactory = (windowMs: number) => FixedWindowCounter;

export interface GuestRateLimiter {
  /**
   * Count one request against BOTH keys and report whether it is permitted.
   *
   * `tokenHash` — never the plaintext token, so the limiter's map cannot
   * become a place credentials sit in memory. `peerIp` may be undefined (a
   * socket with no remote address); those requests share one bucket rather
   * than bypassing the IP limit entirely.
   *
   * `kind` selects the ceiling AND the bucket: an `"asset"` request neither
   * draws down nor is denied by the default token/IP counters, and vice
   * versa. It defaults to `"default"`, so a call site that does not opt in
   * keeps today's behavior exactly. `"guest-api-write"` is the one class
   * that is never checked ALONE: the listener checks `"default"` and then
   * this class for a page-less write (#1191 D13).
   */
  check(
    tokenHash: string,
    peerIp: string | undefined,
    kind?: RateLimitClass
  ): Promise<RateLimitOutcome>;
  /** Test seam: drop all state. */
  reset(): Promise<void>;
}

interface Window {
  count: number;
  /** Epoch ms at which this window expires. */
  expiresAt: number;
}

/**
 * How often to sweep expired windows, measured in calls rather than on a
 * timer: a timer would keep the process alive and would still be doing work
 * on an idle deployment. Sweeping keeps the map bounded by ACTIVE keys, which
 * is the growth vector that matters (an attacker rotating source IPs).
 */
const PRUNE_EVERY_CALLS = 256;

/** A value now, or a Promise of one: the counter seam's answer shape. */
export type MaybePromise<T> = T | Promise<T>;

export interface FixedWindowHit {
  ok: boolean;
  retryAfterMs: number;
}

export interface FixedWindowPeek {
  count: number;
  retryAfterMs: number;
}

/**
 * One fixed-window counter keyed by an opaque string — the primitive under the
 * guest limiter, exported (issue #488) so the hosted MCP door can build its own
 * limiter with its own keys and ceilings rather than inheriting the guest
 * surface's. May answer synchronously (in-memory) or asynchronously (the
 * shared Postgres counter, wave D D4); a caller always awaits it.
 */
export interface FixedWindowCounter {
  /**
   * Count one hit against `key` and report whether it stayed within `limit`,
   * plus the ms left in that key's window (the honest Retry-After).
   */
  hit(key: string, limit: number): MaybePromise<FixedWindowHit>;
  /**
   * The count `key` holds in its live window, WITHOUT counting a hit (0 and a
   * full window when it has none) — so a caller can refuse before paying for
   * work whose failure it would otherwise count (issue #1093, the /sync gate).
   */
  peek(key: string): MaybePromise<FixedWindowPeek>;
  reset(): MaybePromise<void>;
}

/**
 * The in-memory counter's narrower type: it always answers synchronously, so
 * a caller that holds one (the invite lookup, the public-route limits) reads
 * the result directly.
 */
export interface SyncFixedWindowCounter extends FixedWindowCounter {
  hit(key: string, limit: number): FixedWindowHit;
  peek(key: string): FixedWindowPeek;
  reset(): void;
}

/**
 * What a counter at `maxActiveKeys` does with a NEW key once pruning frees no
 * room: "refuse" fails closed (the invite lookup), "evict" drops the oldest
 * window and admits the new key (issue #1093 follow-up: a source-rotating
 * flood must not lock every fresh IP out of sign-in — it only costs the
 * evicted keys their count, which fails open).
 */
export type FixedWindowOverflow = "refuse" | "evict";

export function createFixedWindowCounter(
  windowMs: number,
  now: () => number = () => Date.now(),
  maxActiveKeys = Number.POSITIVE_INFINITY,
  overflow: FixedWindowOverflow = "refuse",
): SyncFixedWindowCounter {
  const windows = new Map<string, Window>();
  let callsSincePrune = 0;
  const prune = (at: number): void => {
    for (const [key, window] of windows) {
      if (window.expiresAt <= at) windows.delete(key);
    }
  };

  return {
    hit(key, limit) {
      const at = now();
      callsSincePrune += 1;
      if (callsSincePrune >= PRUNE_EVERY_CALLS) {
        callsSincePrune = 0;
        prune(at);
      }
      const existing = windows.get(key);
      if (existing === undefined || existing.expiresAt <= at) {
        if (existing === undefined && windows.size >= maxActiveKeys) prune(at);
        if (existing === undefined && windows.size >= maxActiveKeys) {
          if (overflow === "refuse") return { ok: false, retryAfterMs: windowMs };
          // Re-insertion below keeps the map ordered by window start, so the
          // first key is the oldest live window.
          const oldest = windows.keys().next();
          if (oldest.done !== true) windows.delete(oldest.value);
        }
        windows.delete(key);
        windows.set(key, { count: 1, expiresAt: at + windowMs });
        return { ok: 1 <= limit, retryAfterMs: windowMs };
      }
      existing.count += 1;
      return { ok: existing.count <= limit, retryAfterMs: existing.expiresAt - at };
    },
    peek(key) {
      const at = now();
      const existing = windows.get(key);
      if (existing === undefined || existing.expiresAt <= at) return { count: 0, retryAfterMs: windowMs };
      return { count: existing.count, retryAfterMs: existing.expiresAt - at };
    },
    reset() {
      windows.clear();
      callsSincePrune = 0;
    },
  };
}

export function createGuestRateLimiter(
  config: RateLimitConfig = DEFAULT_GUEST_RATE_LIMIT,
  now: () => number = () => Date.now(),
  opts: {
    /**
     * Builds the counters (wave D D4). Omitted, each is the in-memory
     * `createFixedWindowCounter` on `now`; the hosted composition passes the
     * shared Postgres counter's factory.
     */
    counterFor?: FixedWindowCounterFactory;
  } = {}
): GuestRateLimiter {
  const counterFor: FixedWindowCounterFactory =
    opts.counterFor ?? ((windowMs) => createFixedWindowCounter(windowMs, now));
  const counter = counterFor(config.windowMs);
  // #1191 D13: the page-less write class keeps its own window, so it needs
  // its own counter (a counter's window is fixed at construction). Every
  // other class stays on the original counter, unchanged.
  const agentWriteCounter = counterFor(config.agentWriteWindowMs ?? config.windowMs);

  const assetPerToken = config.assetPerTokenPerWindow ?? config.perTokenPerWindow;
  const assetPerIp = config.assetPerIpPerWindow ?? config.perIpPerWindow;
  const probePerToken = config.probePerTokenPerWindow ?? DEFAULT_GUEST_RATE_LIMIT.probePerTokenPerWindow!;
  const probePerIp = config.probePerIpPerWindow ?? DEFAULT_GUEST_RATE_LIMIT.probePerIpPerWindow!;
  const agentWritePerToken = config.agentWritePerTokenPerWindow ?? config.perTokenPerWindow;
  const agentWritePerIp = config.agentWritePerIpPerWindow ?? config.perIpPerWindow;

  return {
    async check(tokenHash, peerIp, kind = "default") {
      // BOTH keys are always counted, even when the first already failed:
      // short-circuiting would let a caller who has blown their token limit
      // keep hammering from one IP without that IP's counter ever moving.
      const prefix = kind === "asset" ? "a" : kind === "probe" ? "p" : kind === "guest-api-write" ? "w" : "";
      const tokenKey = (prefix === "" ? "t:" : `${prefix}t:`) + tokenHash;
      const ipKey = `${prefix}ip:` + (peerIp ?? "unknown");
      const tokenLimit =
        kind === "asset"
          ? assetPerToken
          : kind === "probe"
            ? probePerToken
            : kind === "guest-api-write"
              ? agentWritePerToken
              : config.perTokenPerWindow;
      const ipLimit =
        kind === "asset"
          ? assetPerIp
          : kind === "probe"
            ? probePerIp
            : kind === "guest-api-write"
              ? agentWritePerIp
              : config.perIpPerWindow;
      const bucket = kind === "guest-api-write" ? agentWriteCounter : counter;
      // Both counted concurrently: one round trip on a shared counter.
      const [token, ip] = await Promise.all([bucket.hit(tokenKey, tokenLimit), bucket.hit(ipKey, ipLimit)]);

      if (!token.ok) {
        increment("guest.rate_limited", { scope: "token" });
        return { allowed: false, scope: "token" };
      }
      if (!ip.ok) {
        increment("guest.rate_limited", { scope: "ip" });
        return { allowed: false, scope: "ip" };
      }
      return { allowed: true };
    },

    async reset() {
      await Promise.all([counter.reset(), agentWriteCounter.reset()]);
    },
  };
}
