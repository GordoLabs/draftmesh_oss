// The daemon's store registry with its REAL loaders (no `loaders` override):
// each adapter package is reached through the registry's dynamic import by a
// non-literal specifier, exactly as `draftmesh start` reaches it. `file:` and
// `temp:/…` open @draftmesh/store-fs and commit real files; `temp:` stays in
// memory; `prepare` loads @draftmesh/store-s3 and @draftmesh/store-github
// without touching the network; the Docker block opens bare `postgres:` from
// DRAFTMESH_POSTGRES_URL through @draftmesh/store-postgres.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { readFileAt } from "@draftmesh/engine/version/read-file";
import { createStoreRegistry, tempStoreBase } from "../../apps/daemon/src/oss/store-url.js";
import type { StoreRegistry } from "../../apps/daemon/src/oss/types.js";
import { dockerAvailable } from "../helpers/docker.js";
import { startPostgres } from "../helpers/pg.js";

const docker = await dockerAvailable();

const AUTHOR = { name: "Registry Tester", email: "registry@draftmesh.internal" };

async function commitAndRead(backend: VersionBackend, path: string, text: string): Promise<string> {
  const id = await backend.commit({ files: { [path]: text }, message: `write ${path}`, author: AUTHOR });
  expect((await backend.head())).toBe(id);
  const content = await readFileAt(backend, "main", path);
  return typeof content === "string" ? content : Buffer.from(content as Uint8Array).toString("utf8");
}

const dirs: string[] = [];
const registries: StoreRegistry[] = [];

function registry(env: Record<string, string | undefined> = {}): { reg: StoreRegistry; baseDir: string; logs: string[] } {
  const baseDir = mkdtempSync(join(tmpdir(), "dm-registry-real-"));
  dirs.push(baseDir);
  const logs: string[] = [];
  const reg = createStoreRegistry({ baseDir, installId: ulid(), env, log: (l) => logs.push(l) });
  registries.push(reg);
  return { reg, baseDir, logs };
}

afterEach(async () => {
  for (const r of registries.splice(0)) await r.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("createStoreRegistry with its real loaders", () => {
  it("file:./a opens @draftmesh/store-fs and a commit lands as a real file under <baseDir>/a", async () => {
    const { reg, baseDir } = registry();
    const backend = await reg.backendFor({ id: ulid(), name: "a", store: "file:./a" });
    expect(await commitAndRead(backend, "notes/hello.md", "# Hello\n")).toBe("# Hello\n");
    expect(readFileSync(join(baseDir, "a", "notes", "hello.md"), "utf8")).toBe("# Hello\n");
    expect(existsSync(join(baseDir, "a", ".draftmesh", "versions", "log.jsonl"))).toBe(true);
  });

  it("temp:/rl-<rand> opens @draftmesh/store-fs under the OS temp dir", async () => {
    const rel = `rl-${ulid().toLowerCase()}`;
    const root = join(tempStoreBase(), rel);
    dirs.push(root);
    const { reg } = registry();
    const backend = await reg.backendFor({ id: ulid(), name: "t", store: `temp:/${rel}` });
    expect(await commitAndRead(backend, "t.md", "temporary\n")).toBe("temporary\n");
    expect(readFileSync(join(root, "t.md"), "utf8")).toBe("temporary\n");
    expect(reg.storageFact(`temp:/${rel}`)).toEqual({ kind: "temp", durable: false, label: "temporary folder" });
  });

  it("temp: opens the in-memory store and commits without touching the disk", async () => {
    const { reg, baseDir } = registry();
    const backend = await reg.backendFor({ id: ulid(), name: "m", store: "temp:" });
    expect(await commitAndRead(backend, "m.md", "in memory\n")).toBe("in memory\n");
    expect(existsSync(join(baseDir, "m.md"))).toBe(false);
  });

  // The brief's `s3://b/p` is refused by parseStoreUrl (an S3 bucket name is 3-63 characters), so the
  // bucket here is `bkt`.
  it("prepare loads @draftmesh/store-s3 and @draftmesh/store-github without a network call", async () => {
    const { reg, logs } = registry();
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      fetched++;
      return realFetch(...args);
    }) as typeof fetch;
    try {
      await expect(reg.prepare("s3://bkt/p", "s3ws")).resolves.toBeUndefined();
      await expect(reg.prepare("github://o/r", "ghws")).resolves.toBeUndefined();
      await expect(reg.prepare("file:./x", "fsws")).resolves.toBeUndefined();
      await expect(reg.prepare("temp:", "memws")).resolves.toBeUndefined();
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(fetched).toBe(0);
    expect(logs.filter((l) => l.includes("failed to load"))).toEqual([]);
  });

  describe.skipIf(!docker)("postgres: (Docker)", () => {
    let connectionString = "";
    let stop: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      const started = await startPostgres();
      connectionString = started.connectionString;
      stop = started.stop;
    }, 180_000);
    afterAll(async () => {
      await stop?.();
    });

    it("bare postgres: opens @draftmesh/store-postgres from DRAFTMESH_POSTGRES_URL and commits", async () => {
      const { reg } = registry({ DRAFTMESH_POSTGRES_URL: connectionString });
      await expect(reg.prepare("postgres:", "pgws")).resolves.toBeUndefined();
      const id = ulid();
      const backend = await reg.backendFor({ id, name: "pgws", store: "postgres:" });
      expect(await commitAndRead(backend, "pg.md", "# In Postgres\n")).toBe("# In Postgres\n");
      expect(reg.storageFact("postgres:").kind).toBe("postgres");
      expect(JSON.stringify(reg.storageFact("postgres:"))).not.toContain(connectionString);
    });
  });
});
