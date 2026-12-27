// Connected apps (oauth_grant / oauth_token): single-use refresh tokens, the grace period, revocation
// and the sweep.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MetaStore, NewOAuthTokens } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";

const HOUR = 3_600_000;
const T0 = 1_800_000_000_000;
const GRACE = 60_000;
const pair = (n: number, at = T0): NewOAuthTokens => ({
  accessHash: `a${n}`,
  accessExpiresAt: at + HOUR,
  refreshHash: `r${n}`,
  refreshExpiresAt: at + 100 * HOUR,
});

let store: MetaStore;
let memberId: string;
beforeEach(async () => {
  store = await openSqliteMetaStore(":memory:");
  // A second owner, so the member under test can be disabled.
  await store.members.create({ email: "root@example.com", displayName: "Root", role: "owner" });
  memberId = (await store.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor" })).id;
});
afterEach(() => store.close());

const connect = (n = 1) =>
  store.oauthGrants.create({ memberId, clientId: "app", clientName: "Claude", redirectHost: "claude.ai", now: T0, tokens: pair(n) });
const refresh = (from: number, to: number, now: number, clientId = "app") =>
  store.oauthGrants.refresh({ refreshHash: `r${from}`, clientId, now, graceMs: GRACE, tokens: pair(to, now) });

describe("oauthGrants", () => {
  it("resolves an access token until it expires, and never a refresh token", async () => {
    const grant = await connect();
    expect(grant).toMatchObject({ memberId, clientName: "Claude", redirectHost: "claude.ai", lastUsedAt: null, revokedAt: null });
    expect(grant.expiresAt).toBe(T0 + 100 * HOUR);
    expect(await store.oauthGrants.getByAccessHash("a1", T0)).toEqual({ grant, accessExpiresAt: T0 + HOUR });
    expect(await store.oauthGrants.getByAccessHash("a1", T0 + HOUR)).toBeNull();
    expect(await store.oauthGrants.getByAccessHash("r1", T0)).toBeNull();
    expect((await store.oauthGrants.refresh({ refreshHash: "a1", clientId: "app", now: T0, graceMs: GRACE, tokens: pair(2) })).ok).toBe(false);
  });

  it("a spent refresh token works again within the grace period, and both answers stay usable", async () => {
    await connect();
    expect((await refresh(1, 2, T0 + 10)).ok).toBe(true);
    expect((await refresh(1, 3, T0 + 10 + GRACE)).ok).toBe(true);
    // Whichever pair the client kept can go on.
    expect((await refresh(2, 4, T0 + HOUR)).ok).toBe(true);
    expect((await refresh(3, 5, T0 + HOUR)).ok).toBe(true);
  });

  it("a spent refresh token after the grace period revokes the grant and every token of it", async () => {
    const grant = await connect();
    await refresh(1, 2, T0);
    const replay = await refresh(1, 3, T0 + GRACE + 1);
    expect(replay).toMatchObject({ ok: false, error: "reused", grant: { id: grant.id } });
    expect(await store.oauthGrants.getByAccessHash("a2", T0 + GRACE + 2)).toBeNull();
    expect(await refresh(2, 4, T0 + GRACE + 2)).toEqual({ ok: false, error: "invalid" });
  });

  it("refuses another client, an expired token and a disabled member, spending nothing", async () => {
    await connect();
    expect(await refresh(1, 2, T0, "other-app")).toEqual({ ok: false, error: "invalid" });
    expect(await refresh(1, 2, T0 + 100 * HOUR)).toEqual({ ok: false, error: "invalid" });
    await store.members.update(memberId, { disabledAt: T0 });
    expect(await refresh(1, 2, T0)).toEqual({ ok: false, error: "invalid" });
    await store.members.update(memberId, { disabledAt: null });
    expect((await refresh(1, 2, T0)).ok).toBe(true);
  });

  it("lists usable grants, by member; revoke and revokeAllForMember count once", async () => {
    const one = await connect(1);
    await connect(2);
    expect(await store.oauthGrants.list({ now: T0, memberId })).toHaveLength(2);
    expect(await store.oauthGrants.list({ now: T0, memberId: "nobody" })).toEqual([]);
    expect(await store.oauthGrants.list({ now: T0 + 100 * HOUR })).toEqual([]);
    expect(await store.oauthGrants.revoke(one.id, T0)).toBe(true);
    expect(await store.oauthGrants.revoke(one.id, T0)).toBe(false);
    expect(await store.oauthGrants.revokeAllForMember(memberId, T0)).toBe(1);
    expect(await store.oauthGrants.list({ now: T0 })).toEqual([]);
  });

  it("the sweep keeps a grant while its refresh token lives, then deletes it", async () => {
    await connect();
    expect(await store.oauthGrants.deleteExpired(T0 + HOUR)).toBe(0);
    expect((await refresh(1, 2, T0 + HOUR)).ok).toBe(true);
    expect(await store.oauthGrants.deleteExpired(T0 + 101 * HOUR)).toBe(1);
  });
});
