/**
 * The POST /v1/diagnostics/events throttle (issue #1080): per principal and
 * per tenant, so neither one account nor one organization's members together
 * can spend the shared diagnostic ring's beacon allowance.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { getCount, reset } from "@draftmesh/platform/obs/metrics";
import { createBeaconRateLimiter } from "../src/obs/beacon-rate-limit.js";

const CONFIG = { perPrincipalPerWindow: 3, perTenantPerWindow: 5, windowMs: 60_000 };

beforeEach(() => {
  reset();
});

describe("beacon rate limiter", () => {
  it("refuses one principal past its own ceiling, and says which bucket", async () => {
    const limiter = createBeaconRateLimiter(CONFIG, () => 0);
    const who = { tenant_id: "org_a", principal_id: "user_1" };
    for (let i = 0; i < 3; i += 1) expect((await limiter.check(who)).allowed).toBe(true);
    const refused = await limiter.check(who);
    expect(refused).toMatchObject({ allowed: false, scope: "principal" });
    expect(getCount("obs.beacon_rate_limited")).toBe(1);
  });

  it("refuses a tenant's members together past the tenant ceiling", async () => {
    const limiter = createBeaconRateLimiter(CONFIG, () => 0);
    const outcomes = [];
    for (const n of [1, 2, 3, 4, 5, 6]) {
      outcomes.push(await limiter.check({ tenant_id: "org_a", principal_id: `user_${n}` }));
    }
    expect(outcomes.slice(0, 5).every((o) => o.allowed)).toBe(true);
    expect(outcomes[5]).toMatchObject({ allowed: false, scope: "tenant" });
    // Another tenant is untouched.
    expect((await limiter.check({ tenant_id: "org_b", principal_id: "user_9" })).allowed).toBe(true);
  });

  it("does not charge a principal's refused batches to its tenant", async () => {
    const limiter = createBeaconRateLimiter(CONFIG, () => 0);
    const noisy = { tenant_id: "org_a", principal_id: "user_1" };
    for (let i = 0; i < 20; i += 1) await limiter.check(noisy);
    // user_1 spent 3 of the tenant's 5; the other 17 were refused uncharged.
    expect((await limiter.check({ tenant_id: "org_a", principal_id: "user_2" })).allowed).toBe(true);
    expect((await limiter.check({ tenant_id: "org_a", principal_id: "user_3" })).allowed).toBe(true);
    expect(await limiter.check({ tenant_id: "org_a", principal_id: "user_4" })).toMatchObject({ allowed: false, scope: "tenant" });
  });

  it("reopens when the window rolls over", async () => {
    let now = 0;
    const limiter = createBeaconRateLimiter(CONFIG, () => now);
    const who = { tenant_id: "org_a", principal_id: "user_1" };
    for (let i = 0; i < 4; i += 1) await limiter.check(who);
    const refused = await limiter.check(who);
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) expect(refused.retryAfterMs).toBe(60_000);
    now = 60_001;
    expect((await limiter.check(who)).allowed).toBe(true);
  });

  it("counts an unattributed caller (the local daemon) against one shared key", async () => {
    const limiter = createBeaconRateLimiter(CONFIG, () => 0);
    for (let i = 0; i < 3; i += 1) expect((await limiter.check(undefined)).allowed).toBe(true);
    expect((await limiter.check(undefined)).allowed).toBe(false);
  });
});
