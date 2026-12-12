// An outside editor writing a file in the window between DraftMesh's folder write and its index record:
// the editor's bytes must not be hidden behind DraftMesh's sha (and then overwritten by the next save).
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenedStore } from "@draftmesh/store-kit";

const seam = vi.hoisted(() => ({ target: "", beforeStat: null as null | (() => Promise<void>) }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    stat: async (...args: Parameters<typeof real.stat>) => {
      if (seam.beforeStat !== null && String(args[0]) === seam.target) {
        const run = seam.beforeStat;
        seam.beforeStat = null;
        await run();
      }
      return real.stat(...args);
    },
  };
});

const { openFsStoreForTest } = await import("../src/index.js");
const { createWorkingTreeScanner } = await import("../src/scan.js");

const AUTHOR = { name: "Web User", email: "web@draftmesh.internal" };
const dirs: string[] = [];
const stores: OpenedStore[] = [];

afterEach(async () => {
  seam.beforeStat = null;
  seam.target = "";
  for (const s of stores.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("fs store — an editor save during DraftMesh's folder write", () => {
  it("is adopted by the next scan, and the next save does not overwrite it unversioned", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "dm-fs-races-")));
    dirs.push(root);
    const store = await openFsStoreForTest(
      { root, durable: true, watch: false, ctx: { workspaceId: "ws", workspaceName: "T", env: {}, log: () => {} } },
      { scanner: createWorkingTreeScanner(), adoptThrottleMs: 0 }
    );
    stores.push(store);
    const b = store.backend;
    await b.commit({ files: { "a.md": "v1" }, message: "v1", author: AUTHOR });

    const target = join(root, "a.md");
    seam.target = target;
    seam.beforeStat = () => writeFile(target, "EDITOR BYTES");
    await b.commit({ files: { "a.md": "v2" }, message: "v2", author: AUTHOR });
    expect(seam.beforeStat).toBeNull(); // the editor's write landed in the window
    expect(await readFile(target, "utf8")).toBe("EDITOR BYTES");

    const { entries } = await b.log();
    expect(entries[0]).toMatchObject({ authorName: "filesystem", message: "Changed outside DraftMesh: 1 file(s)" });
    expect(await b.readFile!("main", "a.md")).toBe("EDITOR BYTES");

    await b.commit({ files: { "a.md": "v3" }, message: "v3", author: AUTHOR });
    const after = (await b.log()).entries.map((e) => e.message);
    expect(after.slice(0, 2)).toEqual(["v3", "Changed outside DraftMesh: 1 file(s)"]);
  });
});
