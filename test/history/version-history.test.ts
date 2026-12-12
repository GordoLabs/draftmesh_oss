import { afterEach, describe, expect, it } from "vitest";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { InvalidCursorError } from "@draftmesh/engine/version/backend";
import {
  loadVersionHistory,
  deriveAttribution,
  derivePrincipalKind,
  type VersionHistoryPage,
} from "@draftmesh/engine/history/version-history";
import { DISK_CAPTURE_EMAIL_DOMAIN } from "@draftmesh/engine/version/commit-audit";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";
import type { FixtureBackend } from "../helpers/version-store-fixture.js";
import { formatWhen } from "@draftmesh/engine/history/labels";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const AUTHOR = { name: "Maya", email: "maya@draftmesh.test" };

/** The retired disk-capture author (#1407 Wave E): history written before then still carries it. */
const DISK_CAPTURE_AUTHOR = { name: "Changed on disk", email: `capture${DISK_CAPTURE_EMAIL_DOMAIN}` } as const;

// Fixed "now" so formatWhen deterministically returns "Today ..."
const NOW = new Date(2026, 4, 31, 14, 30, 0).getTime();

/** A fresh in-memory version store. Nothing to clean up; `cleanup` is kept so each case reads as before. */
async function makeStore(): Promise<{ backend: FixtureBackend; cleanup: () => Promise<void> }> {
  return { backend: createTestVersionBackend(), cleanup: async () => {} };
}

/** A hand-written fake: the seam without the sync-only members the version store rejects (#1407). */
type FakeBackend = Omit<VersionBackend, "branch" | "threeWayMerge" | "setRef" | "stageSnapshot">;
const asBackend = (fake: FakeBackend): VersionBackend => fake as VersionBackend;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("loadVersionHistory", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it("lists versions newest-first with human when + whatChanged labels and an opaque versionId", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    // Commit 1: create plan.md
    await backend.commit({
      files: { "plan.md": "initial plan\n" },
      message: "init",
      author: { ...AUTHOR, timestampMs: NOW },
    });
    // Commit 2: edit plan.md
    await backend.commit({
      files: { "plan.md": "updated plan\n" },
      message: "update plan",
      author: { ...AUTHOR, timestampMs: NOW },
    });
    // Commit 3: add notes.md
    await backend.commit({
      files: { "notes.md": "meeting notes\n" },
      message: "add notes",
      author: { ...AUTHOR, timestampMs: NOW },
    });

    const page = await loadVersionHistory(backend, { pageSize: 10, now: NOW });

    expect(page.items.length).toBe(3);

    // Newest first: commit 3 → commit 2 → commit 1
    expect(page.items[0]!.whatChanged).toBe("Added notes.md");
    expect(page.items[1]!.whatChanged).toBe("Edited plan.md");
    expect(page.items[2]!.whatChanged).toBe("Saved version"); // root — no parent

    // All timestamps are from the same day as NOW, so "Today ..."
    for (const item of page.items) {
      expect(item.when).toMatch(/^Today /);
      expect(item.createdAt).toBe(new Date(NOW).toISOString());
      // The compatibility label is explicitly server-local. Current clients
      // use createdAt; older clients at least see which zone produced `when`.
      expect(item.when.startsWith(`${formatWhen(NOW, NOW)} `)).toBe(true);
    }

    // versionId must be non-empty opaque strings
    for (const item of page.items) {
      expect(typeof item.versionId).toBe("string");
      expect(item.versionId.length).toBeGreaterThan(0);
    }
  });

  it("renders no git terminology and no hash-shaped token in any human label", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    await backend.commit({ files: { "plan.md": "v1\n" }, message: "first", author: AUTHOR });
    await backend.commit({ files: { "plan.md": "v2\n" }, message: "second", author: AUTHOR });
    await backend.commit({ files: { "notes.md": "hi\n" }, message: "third", author: AUTHOR });

    const page = await loadVersionHistory(backend, { pageSize: 10, now: NOW });

    const gitTermRe = /\b(git|commit|branch|head)\b/i;
    const hashRe = /\b[0-9a-f]{7,40}\b/i;

    for (const item of page.items) {
      // when and whatChanged must be human labels — NOT versionId (which is opaque)
      expect(item.when).not.toMatch(gitTermRe);
      expect(item.when).not.toMatch(hashRe);
      expect(item.whatChanged).not.toMatch(gitTermRe);
      expect(item.whatChanged).not.toMatch(hashRe);
    }
  });

  it("caps the first page and reports hasMore + a cursor when older versions remain", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    for (let i = 1; i <= 5; i++) {
      await backend.commit({
        files: { [`doc-${i}.md`]: `content ${i}\n` },
        message: `version ${i}`,
        author: AUTHOR,
      });
    }

    const page = await loadVersionHistory(backend, { pageSize: 2, now: NOW });

    expect(page.items.length).toBe(2);
    expect(page.hasMore).toBe(true);
    expect(typeof page.nextCursor).toBe("string");
    expect(page.nextCursor).not.toBeNull();
  });

  it("load-more appends older versions without overlap and exhausts cleanly", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    for (let i = 1; i <= 5; i++) {
      await backend.commit({
        files: { [`doc-${i}.md`]: `content ${i}\n` },
        message: `version ${i}`,
        author: AUTHOR,
      });
    }

    const page1 = await loadVersionHistory(backend, { pageSize: 2, now: NOW });
    const page2 = await loadVersionHistory(backend, {
      pageSize: 2,
      cursor: page1.nextCursor,
      now: NOW,
    });
    const page3 = await loadVersionHistory(backend, {
      pageSize: 2,
      cursor: page2.nextCursor,
      now: NOW,
    });

    expect(page2.items.length).toBe(2);
    expect(page3.items.length).toBe(1);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextCursor).toBeNull();

    // All 5 versionIds across pages must be distinct and match a full load
    const allIds = [
      ...page1.items.map((i) => i.versionId),
      ...page2.items.map((i) => i.versionId),
      ...page3.items.map((i) => i.versionId),
    ];
    expect(new Set(allIds).size).toBe(5);

    const full = await loadVersionHistory(backend, { pageSize: 10, now: NOW });
    const fullIds = full.items.map((i) => i.versionId);
    expect(allIds).toEqual(fullIds);
  });

  it("a single-version document returns one item and hasMore false (minimal state)", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    await backend.commit({
      files: { "doc.md": "hello\n" },
      message: "first and only",
      author: AUTHOR,
    });

    const page = await loadVersionHistory(backend, { pageSize: 10, now: NOW });

    expect(page.items.length).toBe(1);
    expect(page.items[0]!.whatChanged).toBe("Saved version");
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
  });

  it("a zero-version document returns an empty page, not an error (empty state)", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    const page = await loadVersionHistory(backend, { pageSize: 10, now: NOW });

    expect(page).toEqual({ items: [], hasMore: false, nextCursor: null });
  });

  it("path filter returns only versions that touched the given document, newest-first, root-commit included when present", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    // Interleaved commits: a.md and b.md take turns being touched.
    // c1 (root): a.md created
    await backend.commit({ files: { "a.md": "a v1\n" }, message: "c1 a", author: { ...AUTHOR, timestampMs: NOW } });
    // c2: b.md created (a.md untouched)
    await backend.commit({ files: { "b.md": "b v1\n" }, message: "c2 b", author: { ...AUTHOR, timestampMs: NOW } });
    // c3: a.md edited
    await backend.commit({ files: { "a.md": "a v2\n" }, message: "c3 a", author: { ...AUTHOR, timestampMs: NOW } });
    // c4: b.md edited (a.md untouched)
    await backend.commit({ files: { "b.md": "b v2\n" }, message: "c4 b", author: { ...AUTHOR, timestampMs: NOW } });
    // c5: a.md edited again
    await backend.commit({ files: { "a.md": "a v3\n" }, message: "c5 a", author: { ...AUTHOR, timestampMs: NOW } });

    const page = await loadVersionHistory(backend, { pageSize: 10, path: "a.md", now: NOW });

    // c5, c3, c1 touched a.md; c2/c4 did not
    expect(page.items.length).toBe(3);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();

    // Newest-first; c5 and c3 have parents so should produce Edited; c1 is root → Saved version
    expect(page.items[0]!.whatChanged).toBe("Edited a.md");
    expect(page.items[1]!.whatChanged).toBe("Edited a.md");
    expect(page.items[2]!.whatChanged).toBe("Saved version");

    // All 3 returned version IDs are distinct
    const ids = page.items.map((i) => i.versionId);
    expect(new Set(ids).size).toBe(3);
  });

  it("path filter: root commit excluded when path absent in root tree", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    // root has only b.md; a.md appears later
    await backend.commit({ files: { "b.md": "b v1\n" }, message: "root b", author: { ...AUTHOR, timestampMs: NOW } });
    await backend.commit({ files: { "a.md": "a v1\n" }, message: "add a", author: { ...AUTHOR, timestampMs: NOW } });

    const page = await loadVersionHistory(backend, { pageSize: 10, path: "a.md", now: NOW });

    // Only the second commit (which added a.md) should appear; root commit has no a.md
    expect(page.items.length).toBe(1);
    expect(page.items[0]!.whatChanged).toBe("Added a.md");
  });

  it("path filter pagination: walk via nextCursor exhausts with no gaps or dups, chunk boundary exercised", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    // Create 6 a.md-touching commits interleaved with 9 b.md-only commits
    // so the total walk is 15 commits — more than a chunk size of 5, exercising
    // the chunk boundary parent-carry logic.
    let aVersion = 0;
    let bVersion = 0;
    const aTouchIndices = new Set([0, 2, 5, 8, 11, 14]); // 6 a.md commits
    for (let i = 0; i < 15; i++) {
      if (aTouchIndices.has(i)) {
        aVersion++;
        await backend.commit({
          files: { "a.md": `a v${aVersion}\n` },
          message: `a touch ${aVersion}`,
          author: { ...AUTHOR, timestampMs: NOW },
        });
      } else {
        bVersion++;
        await backend.commit({
          files: { "b.md": `b v${bVersion}\n` },
          message: `b touch ${bVersion}`,
          author: { ...AUTHOR, timestampMs: NOW },
        });
      }
    }

    // Collect all matching versions via pageSize=2, using _filterChunkSize=5
    // to force multiple chunk fetches and chunk-boundary parent handling.
    const allItems: { versionId: string; whatChanged: string }[] = [];
    let cursor: string | null | undefined = undefined;
    let pageCount = 0;
    while (true) {
      const page = await loadVersionHistory(backend, {
        pageSize: 2,
        cursor,
        path: "a.md",
        now: NOW,
        _filterChunkSize: 5,
      });
      allItems.push(...page.items);
      pageCount++;
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(typeof page.nextCursor).toBe("string");
      cursor = page.nextCursor;
    }

    // Exactly 6 a.md-touching versions collected
    expect(allItems.length).toBe(6);
    // No duplicates — each versionId should appear exactly once
    expect(new Set(allItems.map((i) => i.versionId)).size).toBe(6);
    // More than one page was needed
    expect(pageCount).toBeGreaterThan(1);

    // Compare against a single full-page fetch without chunks
    const full = await loadVersionHistory(backend, { pageSize: 20, path: "a.md", now: NOW });
    expect(full.items.map((i) => i.versionId)).toEqual(allItems.map((i) => i.versionId));
  });

  it("path filter with zero matching versions returns empty page", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    await backend.commit({ files: { "b.md": "only b\n" }, message: "b only", author: AUTHOR });
    await backend.commit({ files: { "b.md": "b updated\n" }, message: "b edit", author: AUTHOR });

    const page = await loadVersionHistory(backend, { pageSize: 10, path: "a.md", now: NOW });

    expect(page).toEqual({ items: [], hasMore: false, nextCursor: null });
  });

  it("garbage caller cursor rejects with InvalidCursorError", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    await backend.commit({ files: { "doc.md": "content\n" }, message: "first", author: AUTHOR });

    // Unfiltered path
    await expect(
      loadVersionHistory(backend, { pageSize: 10, cursor: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", now: NOW })
    ).rejects.toBeInstanceOf(InvalidCursorError);

    // Filtered path — the same guarantee must hold when a path filter is active
    await expect(
      loadVersionHistory(backend, { pageSize: 5, cursor: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", path: "a.md", now: NOW })
    ).rejects.toBeInstanceOf(InvalidCursorError);

    // A version id's own shape (a ULID) that names no version is the same caller fault.
    for (const path of [undefined, "a.md"]) {
      await expect(
        loadVersionHistory(backend, { pageSize: 5, cursor: "01ZZZZZZZZZZZZZZZZZZZZZZZZ", now: NOW, ...(path ? { path } : {}) })
      ).rejects.toBeInstanceOf(InvalidCursorError);
    }
  });

  it("a real read error propagates (and is retryable on the same cursor), never silently treated as empty", async () => {
    let callCount = 0;

    // The error has a not-found-ish message (the OLD message-regex would have
    // matched "could not find HEAD" and swallowed it as empty-repo) but its
    // code is "InternalError", NOT "NotFoundError". The structural fix must
    // propagate it rather than treat it as an empty-repo condition.
    const notFoundMessageButWrongCode = Object.assign(
      new Error("could not find HEAD"),
      { code: "InternalError" }
    );

    const fakeBackend: VersionBackend = asBackend({
      async log() {
        callCount++;
        if (callCount === 1) {
          throw notFoundMessageButWrongCode;
        }
        return {
          entries: [
            {
              id: "v1",
              message: null,
              createdAt: new Date().toISOString(),
              authorName: "Maya",
            },
          ],
          nextCursor: null,
        };
      },
      async diff() {
        return [];
      },
      async commit() {
        return "v1";
      },
      async head() {
        return null;
      },
      async snapshot() {
        return {};
      },
      async parentOf() {
        return null;
      },
    });

    const opts = { pageSize: 10, now: NOW };

    // First call must reject — not-found-message error must NOT be swallowed
    await expect(loadVersionHistory(fakeBackend, opts)).rejects.toThrow(
      "could not find HEAD"
    );

    // Second call with same opts must succeed — proves retry on same cursor works
    const page = await loadVersionHistory(fakeBackend, opts);
    expect(page.items.length).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // New tests for cursor precision and single-diff walk correctness
  // ---------------------------------------------------------------------------

  it("continuation cursor InvalidCursorError is wrapped as a plain Error (filtered path, engine-internal cursor)", async () => {
    // Fake backend: log succeeds on call 1 (first chunk), throws InvalidCursorError
    // on call 2 (continuation fetch after the first chunk is processed).
    // The filtered walk should NOT propagate InvalidCursorError — it wraps it as a
    // plain Error because the continuation cursor is engine-generated, not caller-supplied.
    let callCount = 0;
    const originalCursorError = new InvalidCursorError("fake-oid-continuation");

    const fakeBackend: VersionBackend = asBackend({
      async log(opts) {
        callCount++;
        if (callCount === 1) {
          // Return a full chunk so the walk tries to fetch more.
          // chunk.length === _filterChunkSize means logExhausted=false.
          return {
            entries: [
              { id: "v3", message: "c3", createdAt: new Date().toISOString(), authorName: "Maya" },
              { id: "v2", message: "c2", createdAt: new Date().toISOString(), authorName: "Maya" },
              { id: "v1", message: "c1", createdAt: new Date().toISOString(), authorName: "Maya" },
            ],
            nextCursor: null,
          };
        }
        // Second fetch (continuation) — simulate engine cursor unresolvable
        throw originalCursorError;
      },
      async diff() {
        // No entries match filterPath — force the walk to exhaust the first chunk
        // and request a continuation fetch.
        return [];
      },
      async commit() { return "v1"; },
      async head() { return null; },
      async snapshot() { return {}; },
      async parentOf() { return null; },
    });

    // pageSize=1, _filterChunkSize=3 so the first chunk is exactly 3 entries,
    // logExhausted=false, and the walk tries to fetch a continuation.
    const rejection = loadVersionHistory(fakeBackend, {
      pageSize: 1,
      path: "a.md",
      now: NOW,
      _filterChunkSize: 3,
    });

    // Must reject, but NOT as InvalidCursorError
    await expect(rejection).rejects.not.toBeInstanceOf(InvalidCursorError);
    // The cause must be the original InvalidCursorError
    const err = await rejection.catch((e: unknown) => e);
    expect((err as { cause?: unknown }).cause).toBe(originalCursorError);
  });

  // What this pins is the history layer: it passes a backend fault through unchanged. The backend's own
  // split between "no such version" and a store fault is the version-backend contract's to prove.
  it("a backend fault while reading the cursor version is passed through, never turned into InvalidCursorError", async () => {
    // The cursor names a real version, but the store fails reading from it
    // (on git this was a corrupted loose object; on the version store, a read
    // error). Only an unknown cursor is a caller fault: this must reject with
    // the store's own error, never InvalidCursorError.
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    await backend.commit({
      files: { "doc.md": "v1\n" },
      message: "first",
      author: AUTHOR,
    });
    // v2 is the cursor version whose read fails.
    const v2 = await backend.commit({
      files: { "doc.md": "v2\n" },
      message: "second",
      author: AUTHOR,
    });
    const storeFault = Object.assign(new Error("version store: read failed"), { code: "ECONNRESET" });
    const failing: VersionBackend = {
      ...backend,
      log: async (opts) => {
        if (opts?.cursor === v2) throw storeFault;
        return backend.log(opts);
      },
    };

    // Calling with that version as cursor must reject.
    const rejection = loadVersionHistory(failing, {
      pageSize: 10,
      cursor: v2,
      now: NOW,
    });
    await expect(rejection).rejects.toBeDefined();
    // Must NOT be InvalidCursorError — the version exists but is unreadable.
    await expect(rejection).rejects.not.toBeInstanceOf(InvalidCursorError);
    await expect(rejection).rejects.toBe(storeFault);
  });

  it("all-miss chunks: two a.md commits separated by 12 b.md-only commits, _filterChunkSize=5", async () => {
    // Two a.md-touching commits (root = c0, then c13) flanked by 12 b.md-only commits.
    // With _filterChunkSize=5, the walk must cross multiple all-miss chunks before
    // finding the older match; no dup/gap/hang is permitted.
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    // c0: a.md root commit (oldest)
    const c0id = await backend.commit({
      files: { "a.md": "a v1\n" },
      message: "a root",
      author: { ...AUTHOR, timestampMs: NOW },
    });

    // 12 b.md-only commits in between
    for (let i = 1; i <= 12; i++) {
      await backend.commit({
        files: { "b.md": `b v${i}\n` },
        message: `b only ${i}`,
        author: { ...AUTHOR, timestampMs: NOW },
      });
    }

    // c13: a.md touched again (newest)
    const c13id = await backend.commit({
      files: { "a.md": "a v2\n" },
      message: "a edit",
      author: { ...AUTHOR, timestampMs: NOW },
    });

    // First page: pageSize=1 should return only c13 (newest a.md match).
    const page1 = await loadVersionHistory(backend, {
      pageSize: 1,
      path: "a.md",
      now: NOW,
      _filterChunkSize: 5,
    });
    expect(page1.items.length).toBe(1);
    expect(page1.items[0]!.versionId).toBe(c13id);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(c13id);

    // Resume from c13's cursor — must cross the 12-commit all-miss run and find c0.
    const page2 = await loadVersionHistory(backend, {
      pageSize: 1,
      cursor: page1.nextCursor,
      path: "a.md",
      now: NOW,
      _filterChunkSize: 5,
    });
    expect(page2.items.length).toBe(1);
    expect(page2.items[0]!.versionId).toBe(c0id);
    expect(page2.items[0]!.whatChanged).toBe("Saved version"); // root match
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
  });

  it("path filter: cursor at second-oldest match yields final page [root match] only", async () => {
    // Three a.md-touching commits: newest, middle, oldest (root).
    // Cursor at the middle match → final page must be exactly [root match] with
    // hasMore=false, nextCursor=null, and root label "Saved version".
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    // c1 (root): a.md created
    const c1id = await backend.commit({
      files: { "a.md": "a v1\n" },
      message: "a root",
      author: { ...AUTHOR, timestampMs: NOW },
    });
    // c2: b.md (irrelevant)
    await backend.commit({
      files: { "b.md": "b v1\n" },
      message: "b only",
      author: { ...AUTHOR, timestampMs: NOW },
    });
    // c3: a.md edited (middle match)
    const c3id = await backend.commit({
      files: { "a.md": "a v2\n" },
      message: "a edit",
      author: { ...AUTHOR, timestampMs: NOW },
    });
    // c4: a.md edited again (newest match)
    await backend.commit({
      files: { "a.md": "a v3\n" },
      message: "a edit 2",
      author: { ...AUTHOR, timestampMs: NOW },
    });

    // cursor at c3 (second-oldest match) → only the root c1 should be on this page
    const finalPage = await loadVersionHistory(backend, {
      pageSize: 10,
      cursor: c3id,
      path: "a.md",
      now: NOW,
    });

    expect(finalPage.items.length).toBe(1);
    expect(finalPage.items[0]!.versionId).toBe(c1id);
    expect(finalPage.items[0]!.whatChanged).toBe("Saved version");
    expect(finalPage.hasMore).toBe(false);
    expect(finalPage.nextCursor).toBeNull();
  });

  // A content address is 64 hex: it is refused on its shape, as a caller fault, before any lookup.
  it("a cursor that is a document's content address, not a version token, throws InvalidCursorError", async () => {
    // A cursor that points at something the store really holds but that is NOT
    // a version (on git a tree oid; on the version store a blob's content
    // address) must be classified as a caller fault (InvalidCursorError), not a
    // server error.
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    const versionId = await backend.commit({
      files: { "doc.md": "hello\n" },
      message: "first",
      author: AUTHOR,
    });

    // The document's content address at that version — a real stored object that is NOT a version.
    const blobAddress = await backend.pathOidAt(versionId, "doc.md");
    expect(blobAddress).not.toBeNull();
    expect(await backend.readBlob(blobAddress!)).toBe("hello\n");

    // Passing the content address as a cursor must reject with InvalidCursorError.
    for (const path of [undefined, "doc.md"]) {
      const rejection = loadVersionHistory(backend, {
        pageSize: 10,
        cursor: blobAddress,
        now: NOW,
        ...(path ? { path } : {}),
      });
      await expect(rejection).rejects.toBeInstanceOf(InvalidCursorError);
    }
  });

  it("stops at the scan budget rather than walking a long history, and says the search was cut short", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    // One version of target.md, then a long tail of versions that touch only
    // other files — the real shape of a capture repo, where a document's own
    // versions are rare among thousands of unrelated saves.
    await backend.commit({
      files: { "target.md": "the one edit\n" },
      message: "target",
      author: { ...AUTHOR, timestampMs: NOW },
    });
    for (let i = 0; i < 12; i++) {
      await backend.commit({
        files: { "noise.md": `noise ${i}\n` },
        message: `noise ${i}`,
        author: { ...AUTHOR, timestampMs: NOW },
      });
    }

    // Budget smaller than the noise tail: the walk cannot reach target.md.
    const cut = await loadVersionHistory(backend, {
      pageSize: 10,
      path: "target.md",
      now: NOW,
      scanBudget: 4,
      _filterChunkSize: 3,
    });
    expect(cut.items).toHaveLength(0);
    expect(cut.searchTruncated).toBe(true);
    // Truncation must offer a way to continue — it is "not finished looking",
    // not "no more versions".
    expect(cut.hasMore).toBe(true);
    expect(cut.nextCursor).not.toBeNull();

    // Continuing from that cursor eventually reaches the version, without ever
    // re-reporting one already seen.
    const seen = new Set<string>();
    let cursor: string | null = cut.nextCursor;
    let page: VersionHistoryPage = cut;
    for (let guard = 0; guard < 20 && cursor !== null; guard++) {
      page = await loadVersionHistory(backend, {
        pageSize: 10,
        path: "target.md",
        now: NOW,
        scanBudget: 4,
        _filterChunkSize: 3,
        cursor,
      });
      for (const item of page.items) {
        expect(seen.has(item.versionId)).toBe(false);
        seen.add(item.versionId);
      }
      if (!page.hasMore) break;
      cursor = page.nextCursor;
    }
    expect(seen.size).toBe(1);

    // A budget the walk never exhausts returns a complete answer, with no
    // truncation flag at all.
    const whole = await loadVersionHistory(backend, {
      pageSize: 10,
      path: "target.md",
      now: NOW,
      scanBudget: 1000,
    });
    expect(whole.items).toHaveLength(1);
    expect(whole.searchTruncated).toBeUndefined();
    expect(whole.hasMore).toBe(false);
    expect(whole.nextCursor).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Per-row attribution derivation (issue #207 B/C)
//
// ONE case per MINTING SITE, not per domain: `@draftmesh.local` alone is minted
// in two different shapes by author-stamp.ts, and a rule that only handles one
// of them silently drops the guest treatment for the other.
// ---------------------------------------------------------------------------

describe("deriveAttribution", () => {
  it("maps the disk-capture sentinel to an unattributed disk change", () => {
    // apps/daemon/src/local/attach.ts — a bare change on disk. NOT a principal:
    // no id to look up and no badge to render.
    expect(deriveAttribution(DISK_CAPTURE_AUTHOR.email)).toEqual({ attribution: "disk" });
  });

  it("maps DraftMesh's own commit identities to 'system', never to an account", () => {
    // Sync/merge/pull applies (app-bridge/engine.ts, sync/*.ts) and internal
    // repairs (version/git-ops.ts) share the @draftmesh.internal domain with
    // real cloud principals. Reading them as principals would credit a merge
    // to a verified account, so they are pulled out FIRST.
    expect(deriveAttribution("sync@draftmesh.internal")).toEqual({ attribution: "system" });
    expect(deriveAttribution("system@draftmesh.internal")).toEqual({ attribution: "system" });
  });

  it("maps a cloud principal to a verified account with a human kind", () => {
    // apps/server/src/docs/cloud-doc-access.ts / backend-doc-store.ts /
    // sync-service.ts: `${principalRowId}@draftmesh.internal`.
    expect(deriveAttribution("01M0PRINCIPALROWID0000000A@draftmesh.internal")).toEqual({
      attribution: "account",
      principalKind: "user",
      principalId: "01M0PRINCIPALROWID0000000A",
    });
  });

  it("recovers the guest id from BOTH minted @draftmesh.local shapes", () => {
    // Shape 1 — supplied-author path with principalKind "user"
    // (author-stamp.ts: `${principalId}@draftmesh.local`). This is the shape a
    // guest-link write actually takes (guest-service.ts).
    const guestId = "gl_01LINK00000000000000000000_n0nce";
    expect(deriveAttribution(`${guestId}@draftmesh.local`)).toEqual({
      attribution: "guest",
      principalKind: "user",
      principalId: guestId,
    });
    // Shape 2 — principal-fallback path (`local-${principalId}@draftmesh.local`).
    // The `local-` prefix must be stripped or isGuestPrincipalId misses and the
    // row silently renders as an ordinary human.
    expect(deriveAttribution(`local-${guestId}@draftmesh.local`)).toEqual({
      attribution: "guest",
      principalKind: "user",
      principalId: guestId,
    });
  });

  it("maps a non-guest local principal to self-asserted, keeping the human kind", () => {
    expect(deriveAttribution("local-01LOCALPRINCIPAL0000000AA@draftmesh.local")).toEqual({
      attribution: "self-asserted",
      principalKind: "user",
      principalId: "01LOCALPRINCIPAL0000000AA",
    });
  });

  it("maps an agent write to the agent kind", () => {
    // packages/mcp/src/server.ts and author-stamp.ts's supplied-author path.
    expect(deriveAttribution("agent-aria-01@draftmesh.agent")).toEqual({
      attribution: "agent",
      principalKind: "agent",
      principalId: "agent-aria-01",
    });
  });

  it("never manufactures a kind or an id for a real git email or a legacy commit", () => {
    // A real-email human badged as anything is bug 869f172a012f's failure mode.
    expect(deriveAttribution("someone@gmail.com")).toEqual({ attribution: "self-asserted" });
    expect(deriveAttribution("maya@draftmesh.test")).toEqual({ attribution: "self-asserted" });
    expect(deriveAttribution(undefined)).toEqual({ attribution: "self-asserted" });
    expect(deriveAttribution("")).toEqual({ attribution: "self-asserted" });
    // Malformed: no local part, or no "@" at all.
    expect(deriveAttribution("@draftmesh.local")).toEqual({ attribution: "self-asserted" });
    expect(deriveAttribution("draftmesh.local")).toEqual({ attribution: "self-asserted" });
  });

  it("does not treat a lookalike domain as DraftMesh-minted", () => {
    // Suffix matching would let evil-draftmesh.local, or a subdomain, mint a
    // badge. The rule is whole-domain equality.
    expect(deriveAttribution("x@evil-draftmesh.local")).toEqual({ attribution: "self-asserted" });
    expect(deriveAttribution("x@sub.draftmesh.internal")).toEqual({ attribution: "self-asserted" });
  });

  it("keeps derivePrincipalKind as the same rule, so its callers cannot drift", () => {
    expect(derivePrincipalKind("agent-aria-01@draftmesh.agent")).toBe("agent");
    expect(derivePrincipalKind("local-x@draftmesh.local")).toBe("user");
    expect(derivePrincipalKind("01ROW@draftmesh.internal")).toBe("user");
    expect(derivePrincipalKind("sync@draftmesh.internal")).toBeUndefined();
    expect(derivePrincipalKind(DISK_CAPTURE_AUTHOR.email)).toBeUndefined();
    expect(derivePrincipalKind("someone@gmail.com")).toBeUndefined();
  });
});

describe("loadVersionHistory — attribution rides on every item", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it("stamps each row from its own commit author, mixing kinds within one history", async () => {
    const { backend, cleanup: c } = await makeStore();
    cleanup = c;

    const guestId = "gl_01LINK00000000000000000000_n0nce";

    await backend.commit({
      files: { "plan.md": "one\n" },
      message: "baseline: initial workspace snapshot",
      author: { ...DISK_CAPTURE_AUTHOR, timestampMs: NOW },
    });
    await backend.commit({
      files: { "plan.md": "two\n" },
      message: "auto: save",
      author: {
        name: "Dana",
        email: "01M0DANA000000000000000AA@draftmesh.internal",
        timestampMs: NOW,
      },
    });
    await backend.commit({
      files: { "plan.md": "three\n" },
      message: "auto: save",
      author: { name: "A visitor", email: `${guestId}@draftmesh.local`, timestampMs: NOW },
    });

    const page = await loadVersionHistory(backend, { pageSize: 10, now: NOW });
    expect(page.items).toHaveLength(3);

    const guest = page.items[0]!;
    const account = page.items[1]!;
    const disk = page.items[2]!;

    expect(guest.attribution).toBe("guest");
    expect(guest.principalId).toBe(guestId);
    expect(guest.principalKind).toBe("user");
    expect(guest.principal).toBe("A visitor");

    expect(account.attribution).toBe("account");
    expect(account.principalKind).toBe("user");
    expect(account.principal).toBe("Dana");

    // The regression this issue names: a version DraftMesh only ever saw as new
    // bytes on disk must not be credited to whoever runs the daemon.
    expect(disk.attribution).toBe("disk");
    expect(disk.principalKind).toBeUndefined();
    expect(disk.principalId).toBeUndefined();
    expect(disk.principal).toBe(DISK_CAPTURE_AUTHOR.name);
  });
});
