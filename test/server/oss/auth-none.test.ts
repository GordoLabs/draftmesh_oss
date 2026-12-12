import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type * as http from "node:http";
import type { MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";
import type { AuthProviderContext } from "@draftmesh/server/auth/provider";
import { createNoneAuthProvider } from "@draftmesh/server/auth/providers/none";

const req = { headers: {}, method: "GET", url: "/" } as unknown as http.IncomingMessage;

describe("auth provider none", () => {
  let meta: MetaStore;
  let ctx: AuthProviderContext;

  beforeEach(async () => {
    meta = await openSqliteMetaStore(":memory:");
    ctx = {
      meta,
      publicOrigin: () => "http://127.0.0.1:4400",
      installId: await meta.install.id(),
      log: () => {},
    };
  });
  afterEach(async () => {
    await meta.close();
  });

  it("is kind none without browser sessions", () => {
    const p = createNoneAuthProvider(ctx, { ownerDisplayName: "Local owner" });
    expect(p.kind).toBe("none");
    expect(p.browserSessions).toBe(false);
  });

  it("start() twice ensures exactly one owner", async () => {
    const p = createNoneAuthProvider(ctx, { ownerDisplayName: "Local owner" });
    await p.start();
    await p.start();
    const members = await meta.members.list();
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ role: "owner", email: null, passwordHash: null, displayName: "Local owner" });
    // A second provider over the same store reuses the row.
    const again = createNoneAuthProvider(ctx, { ownerDisplayName: "Someone else" });
    await again.start();
    expect(await meta.members.list()).toHaveLength(1);
  });

  it("owner() is stable, starts on demand, and reflects a renamed row", async () => {
    const p = createNoneAuthProvider(ctx, { ownerDisplayName: "Local owner" });
    const first = await p.owner(); // not started yet: owner() starts it
    const second = await p.owner();
    expect(second.id).toBe(first.id);
    expect(first.role).toBe("owner");
    await meta.members.update(first.id, { displayName: "Renamed" });
    const third = await p.owner();
    expect(third.id).toBe(first.id);
    expect(third.displayName).toBe("Renamed");
    expect(await meta.members.list()).toHaveLength(1);
  });

  it("has no sign-in surface: authenticate/me/signInRedirect null, owns no route", async () => {
    const p = createNoneAuthProvider(ctx, { ownerDisplayName: "Local owner" });
    await p.start();
    expect(await p.authenticate(req)).toBeNull();
    expect(await p.me(req)).toBeNull();
    expect(await p.signInRedirect(req)).toBeNull();
    expect(p.ownsRoute("GET", "/auth/login")).toBe(false);
    expect(p.ownsRoute("POST", "/auth/login")).toBe(false);
    expect(p.ownsRoute("GET", "/auth/setup")).toBe(false);
    await expect(p.handleRoute(req, {} as http.ServerResponse)).rejects.toThrow();
    await expect(p.close()).resolves.toBeUndefined();
  });
});
