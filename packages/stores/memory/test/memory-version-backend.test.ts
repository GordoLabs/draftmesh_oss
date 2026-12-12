// `@draftmesh/store-memory`: the package wiring (the old test-helper path is a
// shim onto the SAME module), the error-class move (the server path re-exports
// the engine classes, so identity holds for every `instanceof`), and a smoke
// round trip of the backend itself. The full behavioural contract runs in
// test/helpers/version-store-fixture.test.ts.

import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import * as pkg from "@draftmesh/store-memory";
import * as pkgModule from "@draftmesh/store-memory/memory-version-backend";
import * as engineBackend from "@draftmesh/engine/version/backend";
import * as serverBackend from "@draftmesh/server/store/postgres-version-backend";
import * as shim from "../../../../test/helpers/memory-version-backend.js";

const AUTHOR = { name: "Ada", email: "ada@example.com" };

describe("@draftmesh/store-memory wiring", () => {
  it("the package root, its subpath and the old test-helper path are the same module", () => {
    expect(typeof pkg.createMemoryVersionStore).toBe("function");
    expect(shim.createMemoryVersionStore).toBe(pkg.createMemoryVersionStore);
    expect(pkgModule.createMemoryVersionStore).toBe(pkg.createMemoryVersionStore);
  });

  it("the server path re-exports the engine's error classes (one identity each)", () => {
    expect(serverBackend.HeadMovedError).toBe(engineBackend.HeadMovedError);
    expect(serverBackend.VersionNotFoundError).toBe(engineBackend.VersionNotFoundError);
  });

  it("the classes keep their codes, names and constructor shapes", () => {
    const moved = new engineBackend.HeadMovedError("a", null);
    expect(moved.code).toBe("head_moved");
    expect(moved.name).toBe("HeadMovedError");
    expect(moved.expected).toBe("a");
    expect(moved.actual).toBeNull();
    expect(moved).toBeInstanceOf(Error);
    const missing = new engineBackend.VersionNotFoundError("nope");
    expect(missing.code).toBe("NotFoundError");
    expect(missing.name).toBe("VersionNotFoundError");
    expect(missing.message).toContain('"nope"');
  });
});

describe("memory version backend", () => {
  it("a stale expectedHead throws the head-moved error the server path names", async () => {
    const backend = pkg.createMemoryVersionStore().backendFor("tenant", ulid());
    const first = await backend.commit({ files: { "a.md": "one" }, message: "1", author: AUTHOR });
    await backend.commit({ files: { "a.md": "two" }, message: "2", author: AUTHOR });

    let thrown: unknown;
    try {
      await backend.commit({ files: { "a.md": "three" }, message: "3", author: AUTHOR, expectedHead: first });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(serverBackend.HeadMovedError);
    expect(thrown).toBeInstanceOf(engineBackend.HeadMovedError);
    expect((thrown as { code?: unknown }).code).toBe("head_moved");
    const tip = await backend.head();
    expect(tip).not.toBeNull();
    expect(await backend.snapshot(tip as string)).toEqual({ "a.md": "two" });
  });

  it("commit -> head -> snapshot round trips", async () => {
    const backend = pkg.createMemoryVersionStore().backendFor("tenant", "01JZZZZZZZZZZZZZZZZZZZZZZZ");
    expect(await backend.head()).toBeNull();
    const id = await backend.commit({
      files: { "notes/a.md": "# A\n", "b.md": "bee" },
      message: "seed",
      author: AUTHOR,
    });
    expect(await backend.head()).toBe(id);
    expect(await backend.snapshot(id)).toEqual({ "notes/a.md": "# A\n", "b.md": "bee" });

    const second = await backend.commit({
      files: { "b.md": "bee 2" },
      deletePaths: ["notes/a.md"],
      message: "edit",
      author: AUTHOR,
    });
    expect(await backend.head()).toBe(second);
    expect(await backend.snapshot(second)).toEqual({ "b.md": "bee 2" });
    // The older commit still reads as of its own seq.
    expect(await backend.snapshot(id)).toEqual({ "notes/a.md": "# A\n", "b.md": "bee" });
  });

  it("two workspaces in one store are isolated", async () => {
    const store = pkg.createMemoryVersionStore();
    const one = store.backendFor("tenant", ulid());
    const two = store.backendFor("tenant", ulid());
    const id = await one.commit({ files: { "a.md": "only in one" }, message: "1", author: AUTHOR });
    expect(await two.head()).toBeNull();
    const id2 = await two.commit({ files: { "z.md": "only in two" }, message: "1", author: AUTHOR });
    expect(await one.snapshot(id)).toEqual({ "a.md": "only in one" });
    expect(await two.snapshot(id2)).toEqual({ "z.md": "only in two" });
    expect(await one.head()).toBe(id);
    expect(await two.head()).toBe(id2);
  });

  it("backendFor returns the same object for the same tenant/workspace pair", () => {
    const store = pkg.createMemoryVersionStore();
    const ws = ulid();
    const a = store.backendFor("tenant", ws);
    expect(store.backendFor("tenant", ws)).toBe(a);
    expect(store.backendFor("other-tenant", ws)).not.toBe(a);
    expect(store.backendFor("tenant", ulid())).not.toBe(a);
    expect(a.tenantId).toBe("tenant");
    expect(a.workspaceId).toBe(ws);
    expect(a.commitHook).toBeNull();
  });
});
