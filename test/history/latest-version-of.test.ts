// Issue #206 — `latestVersionOf`: the newest version that changed ONE path.
//
// A doc read reports the workspace-global HEAD, which is frequently a commit
// that touched a different document. Sign-off records pin THIS document's own
// latest version instead, and this is the lookup that finds it.
//
// Both routes are covered: the fast path-oid route a real backend takes, and
// the full-diff fallback a backend without `pathOidAt` takes.

import { describe, expect, it } from "vitest";
import type { LogPage, VersionBackend, VersionEntry } from "@draftmesh/engine/version/backend";
import { latestVersionEntryOf, latestVersionOf } from "@draftmesh/engine/history/version-history";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";

const AUTHOR = { name: "Maya", email: "maya@draftmesh.test" };
const NOW = new Date(2026, 8, 5, 10, 31, 0).getTime();

/** A real (in-memory) version store, which has `pathOidAt`. */
function makeStore(): VersionBackend {
  return createTestVersionBackend();
}

/**
 * A log-only backend with NO `pathOidAt`, so the walk takes the full-diff
 * fallback. `changed` names, per commit id, the paths that commit changed
 * relative to its parent; `filesAt` says which paths a commit contains (only
 * consulted for the root, via `snapshot`).
 */
function fakeBackend(
  entries: VersionEntry[],
  changed: Record<string, string[]>,
  filesAt: Record<string, string[]> = {}
): VersionBackend & { logCalls: number } {
  const backend = {
    logCalls: 0,
    async log(opts?: { limit?: number; cursor?: string | null }): Promise<LogPage> {
      backend.logCalls += 1;
      const start =
        opts?.cursor == null ? 0 : entries.findIndex((e) => e.id === opts.cursor) + 1;
      const slice = entries.slice(start, start + (opts?.limit ?? entries.length));
      const last = slice[slice.length - 1];
      return { entries: slice, nextCursor: last === undefined ? null : last.id };
    },
    async diff(refA: string, refB: string) {
      void refA;
      return (changed[refB] ?? []).map((path) => ({ path, status: "modified" as const }));
    },
    async snapshot(ref: string) {
      return Object.fromEntries((filesAt[ref] ?? []).map((p) => [p, ""]));
    },
    async commit() {
      throw new Error("not used");
    },
    async head() {
      return null;
    },
    async parentOf() {
      return null;
    },
  };
  return backend as unknown as VersionBackend & { logCalls: number };
}

function entry(id: string): VersionEntry {
  return { id, message: "auto: save", createdAt: new Date(NOW).toISOString(), authorName: "Maya" };
}

describe("latestVersionOf — against the version store (fast path-oid route)", () => {
  it("skips commits that touched OTHER documents and names this document's own latest", async () => {
    const backend = makeStore();

    await backend.commit({ files: { "a.md": "a v1\n" }, message: "add a", author: { ...AUTHOR, timestampMs: NOW } });
    const aLatest = await backend.commit({
      files: { "a.md": "a v2\n" },
      message: "edit a",
      author: { ...AUTHOR, timestampMs: NOW },
    });
    // Three commits that never touch a.md — exactly the shape that made a
    // read's workspace-global versionId unfindable in a.md's own history.
    await backend.commit({ files: { "b.md": "b v1\n" }, message: "add b", author: { ...AUTHOR, timestampMs: NOW } });
    await backend.commit({ files: { "b.md": "b v2\n" }, message: "edit b", author: { ...AUTHOR, timestampMs: NOW } });
    const head = await backend.commit({
      files: { "c.md": "c v1\n" },
      message: "add c",
      author: { ...AUTHOR, timestampMs: NOW },
    });

    expect(await latestVersionOf(backend, { path: "a.md" })).toBe(aLatest);
    // Sanity: the tip is NOT the answer, which is the whole point.
    expect(await latestVersionOf(backend, { path: "a.md" })).not.toBe(head);
    expect(await latestVersionOf(backend, { path: "c.md" })).toBe(head);
  });

  it("matches a ROOT commit that introduced the document (no parent to diff against)", async () => {
    const backend = makeStore();

    const root = await backend.commit({
      files: { "a.md": "a v1\n" },
      message: "root",
      author: { ...AUTHOR, timestampMs: NOW },
    });
    await backend.commit({ files: { "b.md": "b\n" }, message: "add b", author: { ...AUTHOR, timestampMs: NOW } });

    expect(await latestVersionOf(backend, { path: "a.md" })).toBe(root);
  });

  it("is null for a path the repo never held, and for an empty log", async () => {
    const backend = makeStore();

    expect(await latestVersionOf(backend, { path: "a.md" })).toBeNull();

    await backend.commit({ files: { "a.md": "a\n" }, message: "root", author: { ...AUTHOR, timestampMs: NOW } });
    expect(await latestVersionOf(backend, { path: "nope.md" })).toBeNull();
  });

  it("finds the match across a log-chunk boundary (the pending-entry handoff)", async () => {
    const backend = makeStore();

    const aLatest = await backend.commit({
      files: { "a.md": "a v1\n" },
      message: "add a",
      author: { ...AUTHOR, timestampMs: NOW },
    });
    for (let i = 0; i < 6; i++) {
      await backend.commit({
        files: { "b.md": `b v${i}\n` },
        message: "edit b",
        author: { ...AUTHOR, timestampMs: NOW },
      });
    }

    // Chunk size 2 puts the match several chunks in, and forces the case where
    // a chunk's LAST entry can only be judged once the next chunk supplies its
    // parent.
    expect(await latestVersionOf(backend, { path: "a.md", _chunkSize: 2 })).toBe(aLatest);
    expect(await latestVersionOf(backend, { path: "a.md", _chunkSize: 3 })).toBe(aLatest);
  });

  it("gives up honestly when the scan budget runs out before the match", async () => {
    const backend = makeStore();

    const aLatest = await backend.commit({
      files: { "a.md": "a v1\n" },
      message: "add a",
      author: { ...AUTHOR, timestampMs: NOW },
    });
    for (let i = 0; i < 5; i++) {
      await backend.commit({
        files: { "b.md": `b v${i}\n` },
        message: "edit b",
        author: { ...AUTHOR, timestampMs: NOW },
      });
    }

    // Two commits examined is not far enough back to reach a.md's own version.
    expect(await latestVersionOf(backend, { path: "a.md", scanBudget: 2 })).toBeNull();
    // A budget that does reach it still returns it — the null above is the
    // budget, not a broken walk.
    expect(await latestVersionOf(backend, { path: "a.md", scanBudget: 100 })).toBe(aLatest);
  });
});

describe("latestVersionOf — backend without pathOidAt (full-diff fallback)", () => {
  it("uses diff() to decide, and stops at the FIRST match", async () => {
    const entries = [entry("v5"), entry("v4"), entry("v3"), entry("v2"), entry("v1")];
    const backend = fakeBackend(
      entries,
      // v3 and v1 both changed a.md; only v3 may be returned.
      { v5: ["b.md"], v4: ["b.md"], v3: ["a.md"], v2: ["b.md"] },
      { v1: ["a.md"] }
    );

    expect(await latestVersionOf(backend, { path: "a.md" })).toBe("v3");
  });

  it("falls through to the root commit's snapshot when no diff matched", async () => {
    const entries = [entry("v3"), entry("v2"), entry("v1")];
    const withPath = fakeBackend(entries, { v3: ["b.md"], v2: ["b.md"] }, { v1: ["a.md", "b.md"] });
    expect(await latestVersionOf(withPath, { path: "a.md" })).toBe("v1");

    const withoutPath = fakeBackend(entries, { v3: ["b.md"], v2: ["b.md"] }, { v1: ["b.md"] });
    expect(await latestVersionOf(withoutPath, { path: "a.md" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Issue #233 — `latestVersionEntryOf`: the same walk, returning the ENTRY (for
// its `createdAt`) and able to start from an explicit ref or a pinned version
// id. (The sync conflict store that dated a `remote` tracking ref with it went
// with the sync wire, #1407; a pinned version id is the ref that survives.)
//
// These run against a REAL version store on purpose. A fake that merely
// accepts `ref` proves nothing about whether the backend honours it, and a
// backend that silently ignored `ref` would answer with the head's walk — a
// plausible, WRONG timestamp rather than an absent one.
// ---------------------------------------------------------------------------
describe("latestVersionEntryOf — ref-scoped walks (issue #233)", () => {
  const OURS_MS = new Date(2026, 8, 5, 9, 0, 0).getTime();
  const THEIRS_MS = new Date(2026, 8, 4, 8, 0, 0).getTime();

  it("returns the matching entry, whose id is exactly latestVersionOf's answer", async () => {
    const backend = makeStore();

    await backend.commit({ files: { "a.md": "a v1\n" }, message: "add a", author: { ...AUTHOR, timestampMs: OURS_MS } });
    const aLatest = await backend.commit({
      files: { "a.md": "a v2\n" },
      message: "edit a",
      author: { ...AUTHOR, timestampMs: OURS_MS },
    });
    await backend.commit({ files: { "b.md": "b\n" }, message: "add b", author: { ...AUTHOR, timestampMs: OURS_MS } });

    const found = await latestVersionEntryOf(backend, { path: "a.md" });
    expect(found?.id).toBe(aLatest);
    expect(found?.id).toBe(await latestVersionOf(backend, { path: "a.md" }));
    // The commit's own author time is what dates a side of a conflict.
    expect(Date.parse(found!.createdAt)).toBe(OURS_MS);
  });

  it("walks the ref it is given, not the head — each pinned version gets ITS OWN time", async () => {
    const backend = makeStore();

    // "Theirs": a.md as it stood at an earlier, pinned version.
    const theirsCommit = await backend.commit({
      files: { "a.md": "their a\n" },
      message: "earlier edit",
      author: { name: "Raj", email: "raj@draftmesh.test", timestampMs: THEIRS_MS },
    });
    // "Ours": a later edit at the head.
    const oursCommit = await backend.commit({
      files: { "a.md": "our a\n" },
      message: "local edit",
      author: { ...AUTHOR, timestampMs: OURS_MS },
    });

    const ours = await latestVersionEntryOf(backend, { path: "a.md", ref: "main" });
    const theirs = await latestVersionEntryOf(backend, { path: "a.md", ref: theirsCommit });

    expect(ours?.id).toBe(oursCommit);
    expect(Date.parse(ours!.createdAt)).toBe(OURS_MS);
    expect(theirs?.id).not.toBe(oursCommit);
    expect(theirs?.id).toBe(theirsCommit);
    expect(Date.parse(theirs!.createdAt)).toBe(THEIRS_MS);
  });

  it("accepts a bare commit oid as the ref, so a caller can pin a captured tip", async () => {
    const backend = makeStore();

    const pinned = await backend.commit({
      files: { "a.md": "a v1\n" },
      message: "add a",
      author: { ...AUTHOR, timestampMs: THEIRS_MS },
    });
    // main moves on; the pinned oid must not absorb this newer edit.
    await backend.commit({ files: { "a.md": "a v2\n" }, message: "edit a", author: { ...AUTHOR, timestampMs: OURS_MS } });

    const found = await latestVersionEntryOf(backend, { path: "a.md", ref: pinned });
    expect(found?.id).toBe(pinned);
    expect(Date.parse(found!.createdAt)).toBe(THEIRS_MS);
  });

  it("is null for a ref that does not resolve — an unknown side is unknown, never the default branch's answer", async () => {
    const backend = makeStore();

    await backend.commit({ files: { "a.md": "a\n" }, message: "add a", author: { ...AUTHOR, timestampMs: OURS_MS } });

    expect(await latestVersionEntryOf(backend, { path: "a.md", ref: "no-such-ref" })).toBeNull();
  });

  it("honours the ref across a log-chunk boundary (only the FIRST fetch is seeded with it)", async () => {
    const backend = makeStore();

    const theirsCommit = await backend.commit({
      files: { "a.md": "their a\n" },
      message: "earlier edit",
      author: { name: "Raj", email: "raj@draftmesh.test", timestampMs: THEIRS_MS },
    });
    // Five more commits that never touch a.md, so a walk from the last of them
    // has to page past the first chunk rather than restarting.
    let pinned = theirsCommit;
    for (let i = 0; i < 5; i++) {
      pinned = await backend.commit({
        files: { "b.md": `b v${i}\n` },
        message: `edit b ${i}`,
        author: { name: "Raj", email: "raj@draftmesh.test", timestampMs: THEIRS_MS },
      });
    }
    // The head then moves on with a newer a.md the pinned walk must not see.
    await backend.commit({ files: { "a.md": "our a\n" }, message: "local edit", author: { ...AUTHOR, timestampMs: OURS_MS } });

    const found = await latestVersionEntryOf(backend, { path: "a.md", ref: pinned, _chunkSize: 2 });
    expect(found).not.toBeNull();
    expect(found?.id).toBe(theirsCommit);
    expect(Date.parse(found!.createdAt)).toBe(THEIRS_MS);
  });
});
