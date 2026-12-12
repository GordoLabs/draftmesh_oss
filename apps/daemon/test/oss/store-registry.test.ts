import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  ExternalCommitNotice,
  FsOpenInput,
  OpenedStore,
  StoreOpenContext,
} from "@draftmesh/store-kit/adapter";
import { StoreOpenError } from "@draftmesh/store-kit/adapter";
import { createMemoryVersionStore } from "@draftmesh/store-memory/memory-version-backend";
import { createFakeGitHubApi } from "@draftmesh/store-github/fake-github-api";
import { openGitHubStoreWithApi } from "@draftmesh/store-github";
import { createStoreRegistry, StoreUnavailableError, tempStoreBase, type StoreLoaders } from "../../src/oss/store-url.js";

interface Call {
  kind: "fs" | "s3" | "github" | "postgres";
  input: Record<string, unknown> & { ctx: StoreOpenContext };
}

function harness(over: { fail?: Partial<Record<Call["kind"], () => Error | null>>; closeFails?: boolean } = {}) {
  const calls: Call[] = [];
  const closes: string[] = [];
  const mem = createMemoryVersionStore();
  let n = 0;
  const make = (kind: Call["kind"]) => async (input: Call["input"]): Promise<OpenedStore> => {
    calls.push({ kind, input });
    await new Promise((r) => setTimeout(r, 5));
    const failure = over.fail?.[kind]?.() ?? null;
    if (failure !== null) throw failure;
    const id = `${kind}-${++n}`;
    return {
      backend: mem.backendFor("inst", id),
      close: async () => {
        closes.push(id);
        if (over.closeFails && closes.length === 1) throw new Error("close failed");
      },
    };
  };
  const loads: string[] = [];
  const loaders: StoreLoaders = {
    fs: async () => (loads.push("fs"), { openFsStore: make("fs") as unknown as (i: FsOpenInput) => Promise<OpenedStore> }),
    s3: async () => (loads.push("s3"), { openS3Store: make("s3") as never }),
    github: async () => (loads.push("github"), { openGitHubStore: make("github") as never }),
    postgres: async () => (loads.push("postgres"), { openPostgresStore: make("postgres") as never }),
  };
  return { calls, closes, loads, loaders };
}

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dm-reg-")));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const WS = (id: string, store: string) => ({ id, name: `Space ${id}`, store });

describe("store registry dispatch", () => {
  it("opens each scheme through its loader with the right location", async () => {
    const h = harness();
    const reg = createStoreRegistry({
      baseDir: tmp,
      installId: "inst_9",
      loaders: h.loaders,
      env: { DRAFTMESH_POSTGRES_URL: "postgres://u:pw@envhost/envdb" },
    });
    await reg.backendFor(WS("a1", "file:./docs"));
    await reg.backendFor(WS("a2", "temp:/dm-reg-test/x"));
    await reg.backendFor(WS("a3", "s3://bucket-1/p/q"));
    await reg.backendFor(WS("a4", "s3://bucket-2?mirror=true&region=eu-west-1&endpoint=http://minio:9000&forcePathStyle=true"));
    await reg.backendFor(WS("a5", "github:o/r/d#dev"));
    await reg.backendFor(WS("a6", "github://o/r2?apiUrl=https://ghe.example/api/v3&tokenEnv=GH_X"));
    await reg.backendFor(WS("a7", "postgres://h/db?encryption=kms&kmsKeyArn=arn:k"));
    await reg.backendFor(WS("a8", "postgres:"));

    const by = (id: string) => h.calls.find((c) => c.input.ctx.workspaceId === id)!;
    expect(by("a1")).toMatchObject({ kind: "fs", input: { root: path.join(tmp, "docs"), durable: true } });
    expect(by("a2")).toMatchObject({ kind: "fs", input: { root: path.join(tempStoreBase(), "dm-reg-test/x"), durable: false } });
    expect(by("a3").input.location).toEqual({
      bucket: "bucket-1", prefix: "p/q", mirror: false, endpoint: null, region: null, forcePathStyle: null,
    });
    expect(by("a4").input.location).toEqual({
      bucket: "bucket-2", prefix: "", mirror: true, endpoint: "http://minio:9000", region: "eu-west-1", forcePathStyle: true,
    });
    expect(by("a5").input.location).toEqual({
      owner: "o", repo: "r", ref: "dev", dir: "d", apiUrl: "https://api.github.com", tokenEnv: null,
    });
    expect(by("a6").input.location).toEqual({
      owner: "o", repo: "r2", ref: null, dir: "", apiUrl: "https://ghe.example/api/v3", tokenEnv: "GH_X",
    });
    expect(by("a7")).toMatchObject({
      kind: "postgres",
      input: { installId: "inst_9", location: { connectionString: "postgres://h/db", encryption: "kms", kmsKeyArn: "arn:k" } },
    });
    expect(by("a8").input.location).toEqual({
      connectionString: "postgres://u:pw@envhost/envdb", encryption: "none", kmsKeyArn: null,
    });
    expect(by("a1").input.ctx).toMatchObject({ workspaceId: "a1", workspaceName: "Space a1" });
    expect(by("a1").input.ctx.env.DRAFTMESH_POSTGRES_URL).toBe("postgres://u:pw@envhost/envdb");
    await reg.close();
  });

  it("temp: stays on the shared memory store without loading a package", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    const b = await reg.backendFor(WS("m1", "temp:"));
    expect(await b.head()).toBeNull();
    expect(h.loads).toEqual([]);
  });

  it("bare postgres: without DRAFTMESH_POSTGRES_URL is unavailable, naming the variable", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders, env: {} });
    const err = await reg.backendFor(WS("p1", "postgres:")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreUnavailableError);
    expect((err as Error).message).toContain("DRAFTMESH_POSTGRES_URL");
    expect(h.calls).toEqual([]);
  });
});

describe("store registry caching and errors", () => {
  it("two concurrent backendFor calls share one open", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    const [a, b] = await Promise.all([reg.backendFor(WS("c1", "file:./x")), reg.backendFor(WS("c1", "file:./x"))]);
    expect(a).toBe(b);
    expect(h.calls).toHaveLength(1);
    expect(await reg.backendFor(WS("c1", "file:./x"))).toBe(a);
    expect(h.calls).toHaveLength(1);
  });

  it("a rejected open is evicted, retried, and an adapter StoreOpenError passes through", async () => {
    let failing = true;
    const h = harness({ fail: { s3: () => (failing ? new StoreOpenError("bucket b-1 does not exist", "not_found") : null) } });
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    const err = await reg.backendFor(WS("e1", "s3://bucket-1")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreOpenError);
    expect((err as StoreOpenError).code).toBe("store_unavailable");
    expect((err as StoreOpenError).reason).toBe("not_found");
    failing = false;
    await expect(reg.backendFor(WS("e1", "s3://bucket-1"))).resolves.toBeDefined();
    expect(h.calls).toHaveLength(2);
  });

  it("a failed open releases its location claim for other workspaces", async () => {
    let failing = true;
    const h = harness({ fail: { s3: () => (failing ? new StoreOpenError("unreachable", "unreachable") : null) } });
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    await expect(reg.backendFor(WS("f1", "s3://bucket-1/p"))).rejects.toBeInstanceOf(StoreOpenError);
    failing = false;
    await expect(reg.backendFor(WS("f2", "s3://bucket-1/p"))).resolves.toBeDefined();
  });

  it("an open still resolving its location when close() runs is abandoned, not opened", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    const pending = reg.backendFor(WS("g1", "file:./g"));
    const closing = reg.close();
    await expect(pending).rejects.toBeInstanceOf(StoreUnavailableError);
    await closing;
    expect(h.calls).toEqual([]);
    await expect(reg.backendFor(WS("g2", "file:./g"))).resolves.toBeDefined();
  });

  it("an untemplated store does not validate the workspace id", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    await expect(reg.backendFor(WS("ws-with_dash.dot", "temp:"))).resolves.toBeDefined();
    await expect(reg.backendFor(WS("bad/id", "file:./t/{id}"))).rejects.toThrow(/Workspace id/);
  });

  it("a non-store error is wrapped generically and the original only reaches the log, masked", async () => {
    const lines: string[] = [];
    const h = harness({ fail: { postgres: () => new Error("connect to postgres://u:hunter2@h/db refused") } });
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders, log: (l) => lines.push(l) });
    const err = await reg.backendFor(WS("w1", "postgres://u:hunter2@h/db")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreUnavailableError);
    expect((err as Error).message).toBe('Workspace "Space w1" cannot use its store (postgres:): the store could not be opened.');
    expect(lines.join("\n")).toContain("refused");
    expect(lines.join("\n")).not.toContain("hunter2");
  });
});

describe("store registry locations", () => {
  const reason = (e: unknown) => (e as StoreUnavailableError).reason;

  it("refuses a second workspace on the same folder, and nested folders either way", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    await reg.backendFor(WS("l1", "file:./a"));
    const same = await reg.backendFor(WS("l2", "file:./a/")).catch((e: unknown) => e);
    expect(same).toBeInstanceOf(StoreUnavailableError);
    expect(reason(same)).toBe("location_in_use");
    const inner = await reg.backendFor(WS("l3", "file:./a/b")).catch((e: unknown) => e);
    expect(reason(inner)).toBe("location_in_use");
    const outer = await reg.backendFor(WS("l4", `file://${tmp}`)).catch((e: unknown) => e);
    expect(reason(outer)).toBe("location_in_use");
    // A refused open is evicted, so it can succeed later once the holder is gone.
    await reg.close();
    await expect(reg.backendFor(WS("l3", "file:./a/b"))).resolves.toBeDefined();
  });

  it("resolves symlinks when comparing folders", async () => {
    fs.mkdirSync(path.join(tmp, "real"));
    fs.symlinkSync(path.join(tmp, "real"), path.join(tmp, "link"));
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    await reg.backendFor(WS("s1", "file:./real"));
    const err = await reg.backendFor(WS("s2", "file:./link")).catch((e: unknown) => e);
    expect(reason(err)).toBe("location_in_use");
  });

  it("allows a dot-segment slot inside a workspace folder", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    await reg.backendFor(WS("d1", "file:."));
    await expect(reg.backendFor(WS("d2", "file:./.draftmesh/workspaces/{id}"))).resolves.toBeDefined();
    await expect(reg.backendFor(WS("d3", "file:./.draftmesh/workspaces/{id}"))).resolves.toBeDefined();
    const err = await reg.backendFor(WS("d4", "file:./plain")).catch((e: unknown) => e);
    expect(reason(err)).toBe("location_in_use");
  });

  it("applies the same rules to temp:/ folders", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    const base = `dm-reg-${path.basename(tmp)}`;
    await reg.backendFor(WS("t1", `temp:/${base}/x`));
    expect(reason(await reg.backendFor(WS("t2", `temp:/${base}/x`)).catch((e: unknown) => e))).toBe("location_in_use");
    expect(reason(await reg.backendFor(WS("t3", `temp:/${base}/x/y`)).catch((e: unknown) => e))).toBe("location_in_use");
    await expect(reg.backendFor(WS("t4", `temp:/${base}/x/.draftmesh/workspaces/{id}`))).resolves.toBeDefined();
  });

  describe("temp:/ lives in a folder private to this user", () => {
    const savedTmp = process.env.TMPDIR;
    afterEach(() => {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
    });

    it.skipIf(typeof process.getuid !== "function")(
      "refuses a base folder another user planted as a symlink; nothing is opened through it",
      async () => {
        const shared = path.join(tmp, "shared-tmp");
        const attacker = path.join(tmp, "attacker");
        fs.mkdirSync(shared);
        fs.mkdirSync(attacker);
        process.env.TMPDIR = shared;
        // Planted under both the old shared name and the per-user name.
        fs.symlinkSync(attacker, path.join(shared, "draftmesh"));
        fs.symlinkSync(attacker, tempStoreBase());
        const h = harness();
        const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
        const err = await reg.backendFor(WS("tp1", "temp:/notes")).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(StoreUnavailableError);
        expect(reason(err)).toBe("misconfigured");
        expect(h.calls).toEqual([]);
        expect(fs.readdirSync(attacker)).toEqual([]);
      },
    );

    it.skipIf(typeof process.getuid !== "function")("creates the base folder 0700 and tightens a loose one of ours", async () => {
      const shared = path.join(tmp, "shared-tmp");
      fs.mkdirSync(shared);
      process.env.TMPDIR = shared;
      const h = harness();
      const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
      await reg.backendFor(WS("tp2", "temp:/notes"));
      const base = tempStoreBase();
      expect(base.startsWith(shared)).toBe(true);
      expect(fs.lstatSync(base).mode & 0o777).toBe(0o700);
      expect(h.calls[0]!.input.root).toBe(path.join(base, "notes"));
      fs.chmodSync(base, 0o777);
      await reg.backendFor(WS("tp3", "temp:/other"));
      expect(fs.lstatSync(base).mode & 0o777).toBe(0o700);
    });
  });

  it("refuses the same s3 bucket+prefix and github owner/repo/branch/dir (case-insensitive owner/repo)", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    await reg.backendFor(WS("x1", "s3://bucket-1/p"));
    expect(reason(await reg.backendFor(WS("x2", "s3://bucket-1/p?mirror=true")).catch((e: unknown) => e))).toBe("location_in_use");
    await expect(reg.backendFor(WS("x3", "s3://bucket-1/q"))).resolves.toBeDefined();
    await reg.backendFor(WS("g1", "github:Acme/Docs/d#main"));
    expect(reason(await reg.backendFor(WS("g2", "github://acme/docs/d#main")).catch((e: unknown) => e))).toBe("location_in_use");
    await expect(reg.backendFor(WS("g3", "github://acme/docs/d#dev"))).resolves.toBeDefined();
  });

  it("a github store naming the default branch and one leaving it implicit are the same location", async () => {
    const api = createFakeGitHubApi();
    api.createRepo("acme", "docs");
    const closed: string[] = [];
    const loaders: Partial<StoreLoaders> = {
      github: async () => ({
        openGitHubStore: async (input) => {
          const opened = await openGitHubStoreWithApi({ ...input, api });
          return { ...opened, close: async () => (closed.push(input.ctx.workspaceId), opened.close()) };
        },
      }),
    };
    for (const order of [["gh1", "gh2"], ["gh2", "gh1"]] as const) {
      closed.length = 0;
      const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders });
      const stores: Record<string, string> = { gh1: "github:acme/docs/notes", gh2: "github:acme/docs/notes#main" };
      // Sequential, then concurrent: exactly one of the two opens.
      await reg.backendFor(WS(order[0], stores[order[0]]!));
      const err = await reg.backendFor(WS(order[1], stores[order[1]]!)).catch((e: unknown) => e);
      expect(reason(err)).toBe("location_in_use");
      // Refused before opening (its key already matched), or opened, settled, refused and closed.
      expect(closed.filter((id) => id !== order[1])).toEqual([]);
      await reg.close();

      const reg2 = createStoreRegistry({ baseDir: tmp, installId: "i", loaders });
      const both = await Promise.allSettled([
        reg2.backendFor(WS("gh1", stores.gh1!)),
        reg2.backendFor(WS("gh2", stores.gh2!)),
      ]);
      expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const lost = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(reason(lost.reason)).toBe("location_in_use");
      await reg2.close();
    }
    // A different branch is a different location.
    const reg3 = createStoreRegistry({ baseDir: tmp, installId: "i", loaders });
    await reg3.backendFor(WS("gh1", "github:acme/docs/notes"));
    await expect(reg3.backendFor(WS("gh3", "github:acme/docs/other"))).resolves.toBeDefined();
    await reg3.close();
  });

  it("folders created by concurrent opens are compared by their on-disk spelling (case-folding volume)", async () => {
    // Does this volume fold case?
    fs.mkdirSync(path.join(tmp, "Probe"));
    const folds = fs.existsSync(path.join(tmp, "probe"));
    if (!folds) return;
    const closed: string[] = [];
    const loaders: Partial<StoreLoaders> = {
      // Like the real adapter: mkdir -p the root during the open.
      fs: async () => ({
        openFsStore: async (input: FsOpenInput) => {
          await new Promise((r) => setTimeout(r, 5));
          fs.mkdirSync(input.root, { recursive: true });
          await new Promise((r) => setTimeout(r, 5));
          return {
            backend: createMemoryVersionStore().backendFor("i", input.ctx.workspaceId),
            close: async () => void closed.push(input.ctx.workspaceId),
          };
        },
      }),
    };
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders });
    const both = await Promise.allSettled([
      reg.backendFor(WS("ca", "file:./Notes")),
      reg.backendFor(WS("cb", "file:./notes/team")),
    ]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(reason(lost.reason)).toBe("location_in_use");
    expect(closed).toHaveLength(1);
    await reg.close();
  });

  it("does not claim locations for temp: memory or postgres", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    await reg.backendFor(WS("p1", "postgres://h/db"));
    await expect(reg.backendFor(WS("p2", "postgres://h/db"))).resolves.toBeDefined();
    await reg.backendFor(WS("m1", "temp:"));
    await expect(reg.backendFor(WS("m2", "temp:"))).resolves.toBeDefined();
  });

  it("substitutes {id}: two workspaces on file:./ws/{id} open distinct roots", async () => {
    const h = harness();
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    await reg.backendFor(WS("01AAA", "file:./ws/{id}"));
    await reg.backendFor(WS("01BBB", "file:./ws/{id}"));
    expect(h.calls.map((c) => c.input.root)).toEqual([path.join(tmp, "ws/01AAA"), path.join(tmp, "ws/01BBB")]);
  });
});

describe("store registry prepare, events, facts, close", () => {
  it("prepare reports a missing adapter package and loads nothing for temp:", async () => {
    const h = harness();
    const lines: string[] = [];
    const reg = createStoreRegistry({
      baseDir: tmp,
      installId: "i",
      log: (l) => lines.push(l),
      loaders: {
        ...h.loaders,
        s3: async () => {
          throw new Error("Cannot find package '@draftmesh/store-s3'");
        },
      },
    });
    const err = await reg.prepare("s3://bucket-1/p", "Notes").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreUnavailableError);
    expect((err as Error).message).toBe(
      'Store "s3:" needs the @draftmesh/store-s3 package, which is not installed in this build.',
    );
    expect((err as StoreUnavailableError).reason).toBe("not_installed");
    expect(lines.join("\n")).toContain("Cannot find package");
    await expect(reg.prepare("temp:", "Notes")).resolves.toBeUndefined();
    await expect(reg.prepare("file:./ws/{id}", "Notes")).resolves.toBeUndefined();
    expect(h.loads).toEqual(["fs"]);
    expect(h.calls).toEqual([]);
    // backendFor surfaces the same refusal.
    const open = await reg.backendFor(WS("z1", "s3://bucket-1/p")).catch((e: unknown) => e);
    expect((open as Error).message).toContain("@draftmesh/store-s3");
  });

  it("default loaders import by package name (a missing package becomes StoreUnavailableError)", async () => {
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i" });
    // @draftmesh/store-github may or may not be built yet in this tree; either outcome is well-formed.
    const res = await reg.prepare("github:o/r", "Notes").then(() => null, (e: unknown) => e);
    if (res !== null) {
      expect(res).toBeInstanceOf(StoreUnavailableError);
      expect((res as Error).message).toContain("@draftmesh/store-github");
    }
  });

  it("routes an adapter's onExternalCommit to opts.onExternalCommit with the workspace id", async () => {
    const h = harness();
    const got: Array<[string, ExternalCommitNotice]> = [];
    const reg = createStoreRegistry({
      baseDir: tmp,
      installId: "i",
      loaders: h.loaders,
      onExternalCommit: (ws, n) => got.push([ws, n]),
    });
    await reg.backendFor(WS("ev1", "file:./ev"));
    const notice = { versionId: "v1", paths: ["a.md"], createdPaths: ["a.md"], deletedPaths: [] };
    h.calls[0]!.input.ctx.onExternalCommit!(notice);
    expect(got).toEqual([["ev1", notice]]);
  });

  it("storageFact gives durable flags and non-secret labels", () => {
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", env: { DRAFTMESH_POSTGRES_URL: "postgres://eu:epw@ehost:5432/edb" } });
    expect(reg.storageFact("temp:")).toEqual({ kind: "temp", durable: false, label: "temporary memory store" });
    expect(reg.storageFact("temp:/x")).toEqual({ kind: "temp", durable: false, label: "temporary folder" });
    const file = reg.storageFact("file:./docs");
    expect(file).toEqual({ kind: "file", durable: true, label: 'local folder "docs"' });
    expect(file.label).not.toContain(tmp);
    expect(reg.storageFact("file:./.draftmesh/workspaces/{id}").label).toBe(`managed folder inside "${path.basename(tmp)}"`);
    expect(reg.storageFact("file:./ws/{id}").label).not.toContain("{id}");
    expect(reg.storageFact("s3://bucket-1/p?endpoint=http://minio:9000")).toEqual({ kind: "s3", durable: true, label: "S3 bucket bucket-1/p" });
    const pg = reg.storageFact("postgres://alice:s3cret@db.example.com:5432/dm?sslmode=require");
    expect(pg).toEqual({ kind: "postgres", durable: true, label: "Postgres db.example.com/dm" });
    expect(reg.storageFact("postgres:").label).toBe("Postgres ehost/edb");
    expect(reg.storageFact("s3://bucket-1/p/.draftmesh/workspaces/{id}").label).toBe("managed folder inside S3 bucket bucket-1/p");
    expect(reg.storageFact("github://o/r/.draftmesh/workspaces/{id}#main").label).toBe("managed folder inside GitHub o/r (main)");
    expect(reg.storageFact("s3://bucket-1/ws/{id}").label).not.toContain("{id}");
    const gh = reg.storageFact("github://o/r/d#main?tokenEnv=SECRET_TOKEN");
    expect(gh).toEqual({ kind: "github", durable: true, label: "GitHub o/r/d (main)" });
    for (const f of [pg, gh, reg.storageFact("postgres:")]) {
      expect(f.label).not.toMatch(/alice|s3cret|eu:|epw|SECRET_TOKEN/);
    }
  });

  it("close() closes every opened store once, survives a failing close, and is idempotent", async () => {
    const h = harness({ closeFails: true });
    const reg = createStoreRegistry({ baseDir: tmp, installId: "i", loaders: h.loaders });
    await reg.backendFor(WS("k1", "file:./k1"));
    await reg.backendFor(WS("k2", "s3://bucket-1"));
    await reg.backendFor(WS("k3", "temp:"));
    await expect(reg.close()).resolves.toBeUndefined();
    expect([...h.closes].sort()).toEqual(["fs-1", "s3-2"]);
    await reg.close();
    expect(h.closes).toHaveLength(2);
    // Claims are released: the same location opens again.
    await expect(reg.backendFor(WS("k9", "file:./k1"))).resolves.toBeDefined();
  });
});
