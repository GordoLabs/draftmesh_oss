// ---------------------------------------------------------------------------
// POST /v1/diagnostics/events — the beacon throttle (issue #1080).
//
// The beacon endpoint is the one route any admitted account can use to write
// records into the host's shared diagnostic ring, up to 50 per POST. Unthrottled,
// about a thousand POSTs rotated every other tenant's request and error records
// out of the ring. The sink's per-file client quota (diagnostic-log.ts) is what
// keeps a flood from EVICTING those records; this throttle is what keeps one
// caller from spending the whole quota — and the host's write path — alone.
//
// Two buckets, both counted on every batch (a caller over one limit keeps
// moving the other, as the guest limiter does):
//   - per PRINCIPAL, sized well above the web exporter's honest cadence (one
//     drain every 10 s plus page-lifecycle flushes, per tab);
//   - per TENANT, so a tenant's members together cannot exceed it either.
//
// The local daemon has no tenant and one person; its batches count against a
// single "local" key in both buckets, which an honest local client never nears.
// On the same fixed-window counter seam as the guest and MCP limiters: in
// memory by default, or the shared Postgres counter the composition passes
// (wave D D4), so `check` is async.
// ---------------------------------------------------------------------------

import { createFixedWindowCounter } from "@draftmesh/server/guest/rate-limit";
import type { FixedWindowCounter } from "@draftmesh/server/guest/rate-limit";
import { increment } from "@draftmesh/platform/obs/metrics";

export interface BeaconRateLimitConfig {
  perPrincipalPerWindow: number;
  perTenantPerWindow: number;
  windowMs: number;
}

/** Batches (not events) per minute. */
export const DEFAULT_BEACON_RATE_LIMIT: BeaconRateLimitConfig = {
  perPrincipalPerWindow: 120,
  perTenantPerWindow: 1200,
  windowMs: 60_000,
};

/** Bounds the counter's key map, so a stream of distinct ids cannot grow it without limit. */
const MAX_ACTIVE_KEYS = 50_000;

export type BeaconRateLimitOutcome =
  | { allowed: true }
  | { allowed: false; scope: "principal" | "tenant"; retryAfterMs: number };

export interface BeaconRateLimiter {
  check(identity: { tenant_id: string | null; principal_id: string | null } | undefined): Promise<BeaconRateLimitOutcome>;
}

export function createBeaconRateLimiter(
  config: BeaconRateLimitConfig = DEFAULT_BEACON_RATE_LIMIT,
  now: () => number = () => Date.now(),
  opts: {
    /**
     * The counter on `config.windowMs` (wave D D4). Omitted, the bounded
     * in-memory `createFixedWindowCounter`; the hosted composition passes the
     * shared Postgres counter.
     */
    counter?: FixedWindowCounter;
  } = {}
): BeaconRateLimiter {
  const counter = opts.counter ?? createFixedWindowCounter(config.windowMs, now, MAX_ACTIVE_KEYS);
  return {
    // Sequential on purpose: a refused batch is not charged to the tenant.
    async check(identity) {
      const principalKey = "p:" + (identity?.principal_id ?? "local");
      const tenantKey = "t:" + (identity?.tenant_id ?? identity?.principal_id ?? "local");
      const principal = await counter.hit(principalKey, config.perPrincipalPerWindow);
      if (!principal.ok) {
        // A refused batch is not charged to the tenant, so one member past
        // their own limit cannot use up the organization's allowance.
        increment("obs.beacon_rate_limited", { scope: "principal" });
        return { allowed: false, scope: "principal", retryAfterMs: principal.retryAfterMs };
      }
      const tenant = await counter.hit(tenantKey, config.perTenantPerWindow);
      if (!tenant.ok) {
        increment("obs.beacon_rate_limited", { scope: "tenant" });
        return { allowed: false, scope: "tenant", retryAfterMs: tenant.retryAfterMs };
      }
      return { allowed: true };
    },
  };
}
