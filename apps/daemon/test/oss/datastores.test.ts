// Named datastores: the catalog over one MetaStore kv row (create / list / get / remove, the
// case-insensitive name rule, the compare-and-swap retry, and a corrupt row).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MetaConflictError, type MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import {
  DATASTORE_CATALOG_CORRUPT,
  DATASTORES_KV_KEY,
  DATASTORES_KV_NAMESPACE,
  DatastoreCatalogError,
  MAX_DATASTORE_NAME,
  createDatastoreCatalog,
  normalizeDatastoreName,
  type DatastoreCatalog,
} from "../../src/oss/datastores.js";

const SECRET_URL = "postgres://dsuser:s3cr3t-pw@db.example.com/notes";

let meta: MetaStore;
let clock: number;
let catalog: DatastoreCatalog;

beforeEach(async () => {
  meta = await openSqliteMetaStore(":memory:");
  clock = 1_000;
  catalog = createDatastoreCatalog({ meta, now: () => clock++ });
});

afterEach(async () => {
  await meta.close();
});

async function rejection(p: Promise<unknown>): Promise<DatastoreCatalogError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(DatastoreCatalogError);
    return err as DatastoreCatalogError;
  }
  throw new Error("expected a rejection");
}

describe("datastore catalog", () => {
  it("starts empty, then creates, lists in createdAt order, gets and removes", async () => {
    expect(await catalog.list()).toEqual([]);
    const a = await catalog.create({ name: "  Archive  ", store: " file:./archive ", createdBy: "m1" });
    const b = await catalog.create({ name: "Scratch", store: "temp:", createdBy: null });
    expect(a).toMatchObject({ name: "Archive", store: "file:./archive", createdBy: "m1", createdAt: 1_000 });
    expect(a.id).toMatch(/^ds-[0-9a-z]{26}$/);
    expect(b.id).not.toBe(a.id);

    const listed = await catalog.list();
    expect(listed.map((r) => r.name)).toEqual(["Archive", "Scratch"]);
    expect(await catalog.get(a.id)).toEqual(a);
    expect(await catalog.get("ds-unknown")).toBeNull();
    expect(await catalog.get("default")).toBeNull();

    expect(await catalog.remove(a.id)).toEqual(a);
    expect(await catalog.remove(a.id)).toBeNull();
    expect(await catalog.remove("default")).toBeNull();
    expect((await catalog.list()).map((r) => r.id)).toEqual([b.id]);
  });

  it("persists one kv row of the documented shape", async () => {
    const a = await catalog.create({ name: "Archive", store: "file:./archive", createdBy: "m1" });
    const row = await meta.kv.get(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY);
    expect(DATASTORES_KV_NAMESPACE).toBe("instance");
    expect(DATASTORES_KV_KEY).toBe("datastores");
    expect(JSON.parse(row!.value)).toEqual({
      v: 1,
      datastores: [{ id: a.id, name: "Archive", store: "file:./archive", createdBy: "m1", createdAt: a.createdAt }],
    });
    // A second catalog over the same MetaStore (another request, a restart) sees it.
    expect(await createDatastoreCatalog({ meta }).get(a.id)).toEqual(a);
  });

  it("refuses a name that clashes case-insensitively", async () => {
    await catalog.create({ name: "Prod", store: "temp:", createdBy: null });
    const err = await rejection(catalog.create({ name: " prod ", store: "temp:x", createdBy: null }));
    expect(err.code).toBe("name_taken");
    expect((await catalog.list()).length).toBe(1);
  });

  it("validates names: trimmed, 1 to 80 characters, no control characters, not \"default\"", () => {
    expect(normalizeDatastoreName("  Team  ")).toBe("Team");
    expect(normalizeDatastoreName("é".repeat(MAX_DATASTORE_NAME))).toBe("é".repeat(MAX_DATASTORE_NAME));
    for (const bad of ["", "   ", "x".repeat(MAX_DATASTORE_NAME + 1), "a\nb", "a\u0007b", "Default", "DEFAULT", 3, null]) {
      expect(() => normalizeDatastoreName(bad), JSON.stringify(bad)).toThrow(DatastoreCatalogError);
    }
  });

  it("retries the compare-and-swap when another writer got in first, keeping both entries", async () => {
    const other = createDatastoreCatalog({ meta, now: () => 5 });
    let raced = false;
    const racing: MetaStore["kv"] = {
      get: (ns, key) => meta.kv.get(ns, key),
      delete: (ns, key) => meta.kv.delete(ns, key),
      put: async (ns, key, value, expected) => {
        if (!raced) {
          raced = true;
          // A concurrent create lands between this writer's read and its put.
          await other.create({ name: "Theirs", store: "temp:theirs", createdBy: null });
        }
        return meta.kv.put(ns, key, value, expected);
      },
    };
    const mine = createDatastoreCatalog({ meta: { kv: racing }, now: () => 10 });
    await mine.create({ name: "Mine", store: "temp:mine", createdBy: null });
    expect(raced).toBe(true);
    expect((await catalog.list()).map((r) => r.name)).toEqual(["Theirs", "Mine"]);
  });

  it("re-checks the name on every retry: a concurrent create of the same name wins once", async () => {
    const other = createDatastoreCatalog({ meta });
    let raced = false;
    const racing: MetaStore["kv"] = {
      get: (ns, key) => meta.kv.get(ns, key),
      delete: (ns, key) => meta.kv.delete(ns, key),
      put: async (ns, key, value, expected) => {
        if (!raced) {
          raced = true;
          await other.create({ name: "prod", store: "temp:a", createdBy: null });
        }
        return meta.kv.put(ns, key, value, expected);
      },
    };
    const mine = createDatastoreCatalog({ meta: { kv: racing } });
    expect((await rejection(mine.create({ name: "Prod", store: "temp:b", createdBy: null }))).code).toBe("name_taken");
    expect((await catalog.list()).map((r) => r.name)).toEqual(["prod"]);
  });

  it("gives up with busy after a bounded number of conflicts", async () => {
    let puts = 0;
    const alwaysStale: MetaStore["kv"] = {
      get: (ns, key) => meta.kv.get(ns, key),
      delete: (ns, key) => meta.kv.delete(ns, key),
      put: async () => {
        puts++;
        throw new MetaConflictError("kv_version");
      },
    };
    const stuck = createDatastoreCatalog({ meta: { kv: alwaysStale } });
    expect((await rejection(stuck.create({ name: "X", store: "temp:", createdBy: null }))).code).toBe("busy");
    expect(puts).toBeGreaterThan(1);
    expect(puts).toBeLessThan(20);
  });

  it("a corrupt row reads as empty for readers and fails closed for writes, never quoting the value", async () => {
    const logs: string[] = [];
    const c = createDatastoreCatalog({ meta, log: (l) => logs.push(l) });
    for (const bad of [
      `{"v":1,"datastores":[{"id":"ds-1","name":"Prod","store":"${SECRET_URL}"`, // truncated JSON
      JSON.stringify({ v: 2, datastores: [] }),
      JSON.stringify({ v: 1, datastores: [{ id: "ds-1", name: "Prod", store: SECRET_URL }] }), // missing fields
      JSON.stringify({ v: 1, datastores: [{ id: "default", name: "Prod", store: SECRET_URL, createdBy: null, createdAt: 1 }] }),
      JSON.stringify([SECRET_URL]),
    ]) {
      const existing = await meta.kv.get(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY);
      await meta.kv.put(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY, bad, existing?.version ?? null);

      expect(await c.list(), bad).toEqual([]);
      expect(await c.get("ds-1"), bad).toBeNull();

      const created = await rejection(c.create({ name: "New", store: "temp:", createdBy: null }));
      expect(created.code).toBe("corrupt");
      expect(created.message).toBe(DATASTORE_CATALOG_CORRUPT);
      expect(created.message).not.toContain("s3cr3t");
      const removed = await rejection(c.remove("ds-1"));
      expect(removed.code).toBe("corrupt");

      // The row was not overwritten.
      expect((await meta.kv.get(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY))!.value).toBe(bad);
    }
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("\n")).not.toContain("s3cr3t");
  });
});
