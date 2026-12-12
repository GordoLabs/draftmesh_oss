// The in-memory WorkspaceFactsStore double is what every later stage tests
// routes and renderers against, so its ownership and cycle rules are pinned
// here — a permissive double would let a test pass that Postgres refuses.
import { describe, it, expect } from "vitest";
import type { DocAccessContext } from "@draftmesh/engine/docs/doc-store";
import {
  createInMemoryWorkspaceFactsStore,
  isWorkspaceFactsError,
  WorkspaceFactsError,
} from "../src/workspaces/facts-store.js";

const ctx = (principalId: string | null): DocAccessContext => ({
  principalId,
  organizationId: null,
});

const alice = ctx("alice");
const bob = ctx("bob");

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    if (isWorkspaceFactsError(err)) return err.code;
    throw err;
  }
  throw new Error("expected a WorkspaceFactsError, but the call resolved");
}

describe("createInMemoryWorkspaceFactsStore — reads", () => {
  it("answers an unknown workspace with the untyped, unlinked facts", async () => {
    const store = createInMemoryWorkspaceFactsStore();
    expect(await store.get("ws-nope")).toEqual({ kind: null, partOf: [], related: [] });
  });

  it("getMany answers for every id asked, including unknown ones", async () => {
    const store = createInMemoryWorkspaceFactsStore({ seed: { a: { kind: "skill" } } });
    const map = await store.getMany(["a", "b"]);
    expect(map.get("a")).toEqual({ kind: "skill", partOf: [], related: [] });
    expect(map.get("b")).toEqual({ kind: null, partOf: [], related: [] });
  });

  it("hands back copies — a caller mutating the result cannot corrupt the store", async () => {
    const store = createInMemoryWorkspaceFactsStore({ seed: { a: { partOf: ["p"] } } });
    (await store.get("a")).partOf.push("injected");
    expect((await store.get("a")).partOf).toEqual(["p"]);
  });
});

describe("createInMemoryWorkspaceFactsStore — the local posture (no ownerOf)", () => {
  it("lets any caller set a kind and link, as the device user owns everything", async () => {
    const store = createInMemoryWorkspaceFactsStore();
    await store.setKind("child", "dashboard", alice);
    await store.link("child", "parent", bob);
    expect(await store.get("child")).toEqual({
      kind: "dashboard",
      partOf: ["parent"],
      related: [],
    });
    expect(await store.children("parent", alice)).toEqual(["child"]);
  });

  it("setKind(null) clears back to never-chosen", async () => {
    const store = createInMemoryWorkspaceFactsStore({ seed: { a: { kind: "skill" } } });
    await store.setKind("a", null, alice);
    expect((await store.get("a")).kind).toBeNull();
  });
});

describe("createInMemoryWorkspaceFactsStore — the cloud posture (ownerOf)", () => {
  const owners: Record<string, string> = { mine: "alice", also: "alice", theirs: "bob" };
  const store = () =>
    createInMemoryWorkspaceFactsStore({ ownerOf: (ws) => owners[ws] ?? null });

  it("refuses a retype of someone else's workspace with link_not_owner", async () => {
    expect(await codeOf(() => store().setKind("theirs", "skill", alice))).toBe("link_not_owner");
  });

  it("refuses a link when the caller owns only the CHILD — seeing the parent is not enough", async () => {
    expect(await codeOf(() => store().link("mine", "theirs", alice))).toBe("link_not_owner");
  });

  it("refuses a link when the caller owns only the PARENT", async () => {
    expect(await codeOf(() => store().link("theirs", "mine", alice))).toBe("link_not_owner");
  });

  it("refuses an unlink by a non-owner, so a link cannot be removed by the other side", async () => {
    const s = store();
    await s.link("mine", "also", alice);
    expect(await codeOf(() => s.unlink("mine", "also", bob))).toBe("link_not_owner");
    expect((await s.get("mine")).partOf).toEqual(["also"]);
  });

  it("allows the write when the caller owns both ends", async () => {
    const s = store();
    await s.link("mine", "also", alice);
    expect((await s.get("mine")).partOf).toEqual(["also"]);
  });

  it("treats a workspace with no recorded owner as unowned and refuses", async () => {
    expect(await codeOf(() => store().setKind("unknown-ws", "project", alice))).toBe(
      "link_not_owner"
    );
  });
});

describe("createInMemoryWorkspaceFactsStore — cycles", () => {
  it("refuses a self-link", async () => {
    expect(await codeOf(() => createInMemoryWorkspaceFactsStore().link("a", "a", alice))).toBe(
      "link_cycle"
    );
  });

  it("refuses a direct two-workspace cycle", async () => {
    const s = createInMemoryWorkspaceFactsStore();
    await s.link("a", "b", alice);
    expect(await codeOf(() => s.link("b", "a", alice))).toBe("link_cycle");
  });

  it("refuses a transitive cycle a → b → c → a", async () => {
    const s = createInMemoryWorkspaceFactsStore();
    await s.link("a", "b", alice);
    await s.link("b", "c", alice);
    expect(await codeOf(() => s.link("c", "a", alice))).toBe("link_cycle");
  });

  it("allows a diamond — many parents is legal, and the walk terminates", async () => {
    const s = createInMemoryWorkspaceFactsStore();
    await s.link("leaf", "left", alice);
    await s.link("leaf", "right", alice);
    await s.link("left", "top", alice);
    await s.link("right", "top", alice);
    expect((await s.get("leaf")).partOf).toEqual(["left", "right"]);
    expect(await codeOf(() => s.link("top", "leaf", alice))).toBe("link_cycle");
  });
});

describe("createInMemoryWorkspaceFactsStore — idempotence", () => {
  it("re-linking does not duplicate the parent", async () => {
    const s = createInMemoryWorkspaceFactsStore();
    await s.link("a", "b", alice);
    await s.link("a", "b", alice);
    expect((await s.get("a")).partOf).toEqual(["b"]);
  });

  it("unlinking what was never linked is a no-op, not a failure", async () => {
    const s = createInMemoryWorkspaceFactsStore();
    await s.unlink("a", "b", alice);
    expect((await s.get("a")).partOf).toEqual([]);
  });
});

describe("createInMemoryWorkspaceFactsStore — related", () => {
  it("restores a preexisting legacy degree-65 edge without permitting normal growth", async () => {
    const peers = Array.from({ length: 65 }, (_, i) => `peer-${i}`);
    const s = createInMemoryWorkspaceFactsStore({
      seed: { hub: { related: peers }, "peer-0": {} },
    });
    await s.unrelate("hub", "peer-0", alice);
    expect(await codeOf(() => s.relate("hub", "peer-0", alice))).toBe("bad_request");
    await s.restoreRelated!("hub", "peer-0", alice);
    expect((await s.get("hub")).related).toHaveLength(65);
    expect((await s.get("peer-0")).related).toEqual(["hub"]);
    expect(await codeOf(() => s.relate("hub", "new-peer", alice))).toBe("bad_request");
  });

  it("keeps ownership, existence, and self checks on the private restoration seam", async () => {
    const s = createInMemoryWorkspaceFactsStore({
      ownerOf: (ws) => ws === "theirs" ? "bob" : "alice",
      seed: { mine: {}, theirs: {} },
    });
    expect(await codeOf(() => s.restoreRelated!("mine", "theirs", alice))).toBe("link_not_owner");
    expect(await codeOf(() => s.restoreRelated!("missing", "missing", alice))).toBe("not_found");
    expect(await codeOf(() => s.restoreRelated!("mine", "missing", alice))).toBe("not_found");
    expect(await codeOf(() => s.restoreRelated!("mine", "mine", alice))).toBe("link_cycle");
    expect((await s.get("mine")).related).toEqual([]);
    expect((await s.get("theirs")).related).toEqual([]);
  });

  it("accepts degree 64 but refuses peer 65 before changing either endpoint", async () => {
    const s = createInMemoryWorkspaceFactsStore();
    for (let i = 0; i < 64; i++) await s.relate("hub", `peer-${i}`, alice);
    expect((await s.get("hub")).related).toHaveLength(64);
    await expect(s.relate("hub", "peer-0", alice)).resolves.toBeUndefined();

    expect(await codeOf(() => s.relate("overflow", "hub", alice))).toBe("bad_request");
    expect(await codeOf(() => s.relate("hub", "overflow", alice))).toBe("bad_request");
    expect((await s.get("hub")).related).toHaveLength(64);
    expect((await s.get("overflow")).related).toEqual([]);
  });

  it("treats known self-unrelate as an idempotent no-op", async () => {
    const s = createInMemoryWorkspaceFactsStore({ seed: { a: {} } });
    await expect(s.unrelate("a", "a", alice)).resolves.toBeUndefined();
    expect((await s.get("a")).related).toEqual([]);
  });

  it("adds and removes the peer on both endpoints", async () => {
    const s = createInMemoryWorkspaceFactsStore();
    await s.relate("a", "b", alice);
    expect((await s.get("a")).related).toEqual(["b"]);
    expect((await s.get("b")).related).toEqual(["a"]);

    await s.unrelate("b", "a", alice);
    expect((await s.get("a")).related).toEqual([]);
    expect((await s.get("b")).related).toEqual([]);
  });

  it("is idempotent in either endpoint order", async () => {
    const s = createInMemoryWorkspaceFactsStore();
    await s.relate("a", "b", alice);
    await s.relate("b", "a", alice);
    expect((await s.get("a")).related).toEqual(["b"]);
    expect((await s.get("b")).related).toEqual(["a"]);
  });

  it("normalizes a one-sided seed when both endpoints are present", async () => {
    const s = createInMemoryWorkspaceFactsStore({
      seed: { a: { related: ["b"] }, b: {} },
    });
    expect((await s.get("a")).related).toEqual(["b"]);
    expect((await s.get("b")).related).toEqual(["a"]);
  });

  it("refuses self-relation with link_cycle", async () => {
    expect(await codeOf(() => createInMemoryWorkspaceFactsStore().relate("a", "a", alice))).toBe(
      "link_cycle"
    );
  });

  it("requires ownership of both endpoints in the cloud posture", async () => {
    const owners: Record<string, string> = { mine: "alice", theirs: "bob" };
    const s = createInMemoryWorkspaceFactsStore({ ownerOf: (ws) => owners[ws] ?? null });
    expect(await codeOf(() => s.relate("mine", "theirs", alice))).toBe("link_not_owner");
    expect((await s.get("mine")).related).toEqual([]);
    expect((await s.get("theirs")).related).toEqual([]);
  });
});

describe("WorkspaceFactsError", () => {
  it("carries the wire code, and the guard narrows only its own instances", () => {
    const err = new WorkspaceFactsError("link_cycle", "nope");
    expect(err.code).toBe("link_cycle");
    expect(isWorkspaceFactsError(err)).toBe(true);
    expect(isWorkspaceFactsError(new Error("nope"))).toBe(false);
    expect(isWorkspaceFactsError(null)).toBe(false);
  });
});
