// Docker-free: the ref-counted pool cache, open-time error classification,
// and that a misconfigured open never touches a pool.
import { describe, expect, it, vi } from "vitest";
import type { Pool, PoolConfig } from "pg";
import { StoreOpenError } from "@draftmesh/store-kit/adapter";
import { createPoolCache, storePoolConfig } from "../src/pools.js";
import { classifyOpenError, describePostgresTarget, openPostgresStore } from "../src/index.js";

const URL_WITH_SECRET = "postgres://u:hunter2@h/db";

function fakePools() {
  const made: { config: PoolConfig; end: ReturnType<typeof vi.fn> }[] = [];
  const createPool = (config: PoolConfig): Pool => {
    const end = vi.fn(async () => {});
    made.push({ config, end });
    return { end, on: () => {} } as unknown as Pool;
  };
  return { made, createPool };
}

describe("pool cache", () => {
  it("shares one pool across opens; the last release ends it once", async () => {
    const { made, createPool } = fakePools();
    const init = vi.fn(async () => {});
    const cache = createPoolCache({ init, createPool });
    const [a, b] = await Promise.all([cache.acquire(URL_WITH_SECRET, "none"), cache.acquire(URL_WITH_SECRET, "none")]);
    expect(made.length).toBe(1);
    expect(init).toHaveBeenCalledTimes(1);
    expect(a.pool).toBe(b.pool);

    await a.release();
    await a.release(); // idempotent: does not drop b's ref
    expect(made[0]!.end).not.toHaveBeenCalled();
    expect(cache.size()).toBe(1);

    await b.release();
    expect(made[0]!.end).toHaveBeenCalledTimes(1);
    expect(cache.size()).toBe(0);

    // A later acquire builds a fresh pool.
    const c = await cache.acquire(URL_WITH_SECRET, "none");
    expect(made.length).toBe(2);
    await c.release();
  });

  it("keys pools by connection string and encryption", async () => {
    const { made, createPool } = fakePools();
    const cache = createPoolCache({ init: async () => {}, createPool });
    const a = await cache.acquire(URL_WITH_SECRET, "none");
    const b = await cache.acquire(URL_WITH_SECRET, "local");
    const c = await cache.acquire("postgres://u:p@other/db", "none");
    expect(made.length).toBe(3);
    await Promise.all([a.release(), b.release(), c.release()]);
    expect(made.every((m) => m.end.mock.calls.length === 1)).toBe(true);
  });

  it("a failed init ends the pool, fails every waiter, and the next acquire starts over", async () => {
    const { made, createPool } = fakePools();
    let fail = true;
    const cache = createPoolCache({
      init: async () => {
        if (fail) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      },
      createPool,
    });
    const results = await Promise.allSettled([cache.acquire(URL_WITH_SECRET, "none"), cache.acquire(URL_WITH_SECRET, "none")]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(made.length).toBe(1);
    expect(made[0]!.end).toHaveBeenCalledTimes(1);
    expect(cache.size()).toBe(0);
    fail = false;
    const ok = await cache.acquire(URL_WITH_SECRET, "none");
    expect(made.length).toBe(2);
    await ok.release();
  });

  it("pool config: search_path startup option, bounded waits", () => {
    const config = storePoolConfig(URL_WITH_SECRET);
    expect(config.options).toBe("-c search_path=draftmesh_store");
    expect(config.max).toBe(10);
    expect(config.statement_timeout).toBe(5_000);
    expect(config.connectionTimeoutMillis).toBe(3_000);
  });
});

describe("pool config: a URL options= parameter", () => {
  // What pg itself would hand the server as the startup `options` for this pool config.
  const effective = async (url: string): Promise<{ options: string; database: string; sslmode: unknown }> => {
    // @ts-expect-error pg ships no types for this internal module
    const { default: ConnectionParameters } = (await import("pg/lib/connection-parameters.js")) as {
      default: new (c: PoolConfig) => { options: string; database: string; ssl: unknown };
    };
    const cp = new ConnectionParameters(storePoolConfig(url));
    return { options: cp.options, database: cp.database, sslmode: cp.ssl };
  };

  it("is merged with the store's search_path, which still applies", async () => {
    const got = await effective("postgres://app:pw@db/dm?options=-c%20statement_timeout%3D60000");
    expect(got.options).toBe("-c statement_timeout=60000 -c search_path=draftmesh_store");
    expect(got.database).toBe("dm");
  });

  it("a Neon endpoint option and other params survive; a URL search_path is overridden", async () => {
    const got = await effective("postgres://app:pw@ep-x.neon.tech/dm?sslmode=require&options=endpoint%3Dep-x&options=-c%20search_path%3Dpublic");
    expect(got.options).toBe("endpoint=ep-x -c search_path=public -c search_path=draftmesh_store");
    expect(got.sslmode).toBeTruthy();
  });

  it("no options= leaves the URL untouched", () => {
    expect(storePoolConfig(URL_WITH_SECRET).connectionString).toBe(URL_WITH_SECRET);
  });
});

describe("open errors", () => {
  it("unreachable: host/db only, never user or password", () => {
    const err = classifyOpenError(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432 u hunter2"), { code: "ECONNREFUSED" }), URL_WITH_SECRET);
    expect(err).toBeInstanceOf(StoreOpenError);
    expect(err.reason).toBe("unreachable");
    expect(err.message).toBe("Postgres at h/db is unreachable.");
    expect(err.cause).toBeUndefined();
  });

  it("a connect timeout (no code) is unreachable", () => {
    const err = classifyOpenError(new Error("timeout exceeded when trying to connect"), URL_WITH_SECRET);
    expect(err.reason).toBe("unreachable");
    expect(err.message).not.toContain("hunter2");
  });

  it.each(["28P01", "28000"])("SQLSTATE %s is unauthorized, without the password or user", (code) => {
    const pgErr = Object.assign(new Error('password authentication failed for user "u"'), { code });
    const err = classifyOpenError(new Error("wrapped", { cause: pgErr }), URL_WITH_SECRET);
    expect(err.reason).toBe("unauthorized");
    expect(err.message).toBe("Postgres at h/db refused the credentials.");
    expect(err.message).not.toContain("hunter2");
    expect(err.message).not.toContain('"u"');
  });

  it("a missing database is not_found", () => {
    expect(classifyOpenError(Object.assign(new Error("x"), { code: "3D000" }), URL_WITH_SECRET).reason).toBe("not_found");
  });

  it("describes socket and unparseable targets without credentials", () => {
    expect(describePostgresTarget("postgres:///db?host=/var/run/postgresql")).toBe("/var/run/postgresql/db");
    expect(describePostgresTarget("host=h user=u password=hunter2")).toBe("the configured database");
  });

  it("a misconfigured open refuses before acquiring a pool", async () => {
    const acquire = vi.fn();
    const err = await openPostgresStore({
      location: { connectionString: URL_WITH_SECRET, encryption: "local", kmsKeyArn: null },
      installId: "01JINSTALL0000000000000000",
      ctx: { workspaceId: "w", workspaceName: "w", env: {}, log: () => {} },
      pools: { acquire, size: () => 0 },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreOpenError);
    expect((err as StoreOpenError).reason).toBe("misconfigured");
    expect(acquire).not.toHaveBeenCalled();
  });

  it("an unreachable open through the pool cache is a StoreOpenError without the password", async () => {
    const pools = {
      acquire: vi.fn(async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND h"), { code: "ENOTFOUND" });
      }),
      size: () => 0,
    };
    const err = await openPostgresStore({
      location: { connectionString: URL_WITH_SECRET, encryption: "none", kmsKeyArn: null },
      installId: "01JINSTALL0000000000000000",
      ctx: { workspaceId: "w", workspaceName: "w", env: {}, log: () => {} },
      pools,
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "StoreOpenError", reason: "unreachable", code: "store_unavailable" });
    expect(String((err as Error).message)).not.toContain("hunter2");
  });

  it("an install id with ':' or '/' is refused", async () => {
    for (const installId of ["", "a/b", "a:b"]) {
      const err = await openPostgresStore({
        location: { connectionString: URL_WITH_SECRET, encryption: "none", kmsKeyArn: null },
        installId,
        ctx: { workspaceId: "w", workspaceName: "w", env: {}, log: () => {} },
        pools: { acquire: vi.fn(), size: () => 0 },
      }).catch((e: unknown) => e);
      expect((err as StoreOpenError).reason).toBe("misconfigured");
    }
  });
});
