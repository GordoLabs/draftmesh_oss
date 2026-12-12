// Issue #212 D2 — `docVersionIds` / `docVersionOrdinal`: the server-side twin
// of the web's approvalVersionOrdinal, gathered by ONE bounded path-filtered
// walk. Since #740 D1 the number counts TEXT versions, so a walk must be
// classified (`classifyText`) to number anything. The fake backend below has
// no readable blobs, so every version of it counts as a text change (D3). Same fake backend shape as latest-version-of.test.ts (no `pathOidAt`,
// so the full-diff fallback route is what runs).

import { describe, expect, it } from "vitest";
import type { LogPage, VersionBackend, VersionEntry } from "@draftmesh/engine/version/backend";
import type { DocVersionIndex, DocVersionIndexHit } from "@draftmesh/engine/history/version-index";
import {
  docCurrentVersionOrdinal,
  docVersionIds,
  docVersionOrdinal,
  loadVersionHistory,
  VERSION_NUMBERING_BUDGET,
} from "@draftmesh/engine/history/version-history";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";

function entry(id: string): VersionEntry {
  return { id, message: null, createdAt: "2026-09-05T00:00:00.000Z", authorName: "Maya" };
}

function fakeBackend(
  entries: VersionEntry[],
  changed: Record<string, string[]>,
  filesAt: Record<string, string[]> = {}
): VersionBackend {
  const backend = {
    async log(opts?: { limit?: number; cursor?: string | null; ref?: string }): Promise<LogPage> {
      // Like gitLog: `ref` starts a cursor-less walk at that commit (issue #233).
      const start =
        opts?.cursor == null
          ? opts?.ref === undefined
            ? 0
            : entries.findIndex((e) => e.id === opts.ref)
          : entries.findIndex((e) => e.id === opts.cursor) + 1;
      const slice = entries.slice(start, start + (opts?.limit ?? entries.length));
      const last = slice[slice.length - 1];
      return { entries: slice, nextCursor: last === undefined ? null : last.id };
    },
    async diff(_a: string, refB: string) {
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
  return backend as unknown as VersionBackend;
}

// Newest first: v6 touched only b.md; v5, v3 and the root v1 touched a.md.
const ENTRIES = ["v6", "v5", "v4", "v3", "v2", "v1"].map(entry);
const CHANGED = { v6: ["b.md"], v5: ["a.md"], v4: ["b.md"], v3: ["a.md"], v2: ["b.md"] };
const ROOT = { v1: ["a.md", "b.md"] };

describe("docVersionIds", () => {
  it("lists every version that changed the path, newest first, root included", async () => {
    const h = await docVersionIds(fakeBackend(ENTRIES, CHANGED, ROOT), { path: "a.md" });
    expect(h).toEqual({ ids: ["v5", "v3", "v1"], complete: true });
  });

  it("an unclassified walk numbers nothing: a version number counts text versions (#740 D1)", async () => {
    const h = await docVersionIds(fakeBackend(ENTRIES, CHANGED, ROOT), { path: "a.md" });
    expect(h.text).toBeUndefined();
    expect(docVersionOrdinal(h, "v5")).toBeNull();
    expect(docCurrentVersionOrdinal(h, "v6")).toBeNull();
  });

  it("numbers from the oldest exactly as the web's approvalVersionOrdinal does", async () => {
    const h = await docVersionIds(fakeBackend(ENTRIES, CHANGED, ROOT), { path: "a.md", classifyText: true });
    expect(docVersionOrdinal(h, "v5")).toBe(3);
    expect(docVersionOrdinal(h, "v3")).toBe(2);
    expect(docVersionOrdinal(h, "v1")).toBe(1);
    // A version that never touched this document is not in its history.
    expect(docVersionOrdinal(h, "v6")).toBeNull();
    expect(docVersionOrdinal(h, undefined)).toBeNull();
    expect(docVersionOrdinal(h, "")).toBeNull();
  });

  it("numbers the document as read at a sibling's head by its own newest capture (#443 item 4)", async () => {
    const h = await docVersionIds(fakeBackend(ENTRIES, CHANGED, ROOT), { path: "a.md", classifyText: true });
    // v6 touched another document: the workspace head is not in a.md's
    // history, yet a.md's bytes at v6 are its v5 capture, the 3rd version.
    expect(docVersionOrdinal(h, "v6")).toBeNull();
    expect(docCurrentVersionOrdinal(h, "v6")).toBe(3);
    // A direct hit still wins.
    expect(docCurrentVersionOrdinal(h, "v3")).toBe(2);
    expect(docCurrentVersionOrdinal(h, "v5")).toBe(3);
    // An incomplete walk or an empty history still answers null.
    const partial = await docVersionIds(fakeBackend(ENTRIES, CHANGED, ROOT), {
      path: "a.md",
      classifyText: true,
      scanBudget: 2,
    });
    expect(docCurrentVersionOrdinal(partial, "v6")).toBeNull();
    expect(docCurrentVersionOrdinal({ ids: [], complete: true, text: [] }, "v6")).toBeNull();
  });

  it("walks from `ref` when given, so a document commit landing after the read's tip is not numbered (#443 item 4)", async () => {
    // v7 touched a.md AFTER a read resolved the workspace tip at v6 (a sibling's commit).
    const later = [entry("v7"), ...ENTRIES];
    const changed = { ...CHANGED, v7: ["a.md"] };
    const fromHead = await docVersionIds(fakeBackend(later, changed, ROOT), { path: "a.md" });
    expect(fromHead.ids).toEqual(["v7", "v5", "v3", "v1"]);
    const atTip = await docVersionIds(fakeBackend(later, changed, ROOT), { path: "a.md", ref: "v6", classifyText: true });
    expect(atTip).toEqual({ ids: ["v5", "v3", "v1"], complete: true, text: [true, true, true] });
    // The bytes served at v6 are a.md's v5 capture: the 3rd version, not the 4th.
    expect(docCurrentVersionOrdinal(atTip, "v6")).toBe(3);
    for (const chunk of [1, 2, 3]) {
      const h = await docVersionIds(fakeBackend(later, changed, ROOT), { path: "a.md", ref: "v6", _chunkSize: chunk });
      expect(h.ids).toEqual(["v5", "v3", "v1"]);
    }
  });

  it("walks across chunk boundaries without losing the handed-over entry", async () => {
    for (const chunk of [1, 2, 3, 4, 5, 6, 7]) {
      const h = await docVersionIds(fakeBackend(ENTRIES, CHANGED, ROOT), { path: "a.md", _chunkSize: chunk });
      expect(h, `chunk ${chunk}`).toEqual({ ids: ["v5", "v3", "v1"], complete: true });
    }
  });

  it("stops at the scan budget and says so — an incomplete walk never numbers", async () => {
    const h = await docVersionIds(fakeBackend(ENTRIES, CHANGED, ROOT), { path: "a.md", classifyText: true, scanBudget: 2 });
    expect(h.complete).toBe(false);
    expect(h.ids).toEqual(["v5"]);
    expect(docVersionOrdinal(h, "v5")).toBeNull();
  });

  it("a root that does not hold the path is not one of its versions", async () => {
    const h = await docVersionIds(fakeBackend(ENTRIES, CHANGED, { v1: ["b.md"] }), { path: "a.md" });
    expect(h).toEqual({ ids: ["v5", "v3"], complete: true });
  });

  it("an empty log is a complete, empty history", async () => {
    expect(await docVersionIds(fakeBackend([], {}), { path: "a.md" })).toEqual({ ids: [], complete: true });
  });
});

describe("docVersionIds text flags (#740 D2/D3)", () => {
  const AUTHOR = { name: "Maya", email: "maya@draftmesh.local" };
  const COMMENT =
    '<!-- @draftmesh{"type":"comment","id":"m1","author":"Raj","principalKind":"user","timestamp":"2026-10-24T10:00:00.000Z","status":"open","payload":{"text":"which number?"}} -->';
  /** v1 create · sibling · v2 comment · v3 prose edit · sibling · v4 comment, newest last. */
  async function seeded() {
    const b = createTestVersionBackend();
    await b.commit({ files: { "prd.md": "Ship it.\n" }, message: "create", author: AUTHOR });
    await b.commit({ files: { "notes.md": "Notes\n" }, message: "sibling", author: AUTHOR });
    await b.commit({ files: { "prd.md": `Ship it.\n${COMMENT}\n` }, message: "comment", author: AUTHOR });
    await b.commit({ files: { "prd.md": `Ship it today.\n${COMMENT}\n` }, message: "edit", author: AUTHOR });
    await b.commit({ files: { "notes.md": "Notes, revised\n" }, message: "sibling", author: AUTHOR });
    await b.commit({
      files: { "prd.md": `Ship it today.\n${COMMENT}\n${COMMENT.replace('"id":"m1"', '"id":"m2"')}\n` },
      message: "comment",
      author: AUTHOR,
    });
    return b;
  }

  /** An index that answers exactly what the scan would, from the real log. */
  async function exactIndex(backend: VersionBackend, path: string): Promise<DocVersionIndex> {
    const log = (await backend.log({ limit: 10_000 })).entries.map((e) => e.id);
    const walked = await docVersionIds(backend, { path });
    const hits: DocVersionIndexHit[] = walked.ids.map((id) => ({ id, parentId: log[log.indexOf(id) + 1] ?? null }));
    return {
      async versionsOf(q) {
        if (q.path !== path) return null;
        const fromAt = log.indexOf(q.from);
        const eligible = hits.filter((h) => (q.inclusive ? log.indexOf(h.id) >= fromAt : log.indexOf(h.id) > fromAt));
        const versions = eligible.slice(0, q.limit);
        return { versions, exhausted: versions.length === eligible.length };
      },
    };
  }

  it("returns a text flag per id only when asked", async () => {
    const b = await seeded();
    const plain = await docVersionIds(b, { path: "prd.md" });
    expect(plain.text).toBeUndefined();
    const h = await docVersionIds(b, { path: "prd.md", classifyText: true });
    expect(h.ids).toHaveLength(4);
    expect(h.complete).toBe(true);
    // Newest first: comment, prose edit, comment, create.
    expect(h.text).toEqual([false, true, false, true]);
  });

  it("classifies the same way across chunk boundaries", async () => {
    const b = await seeded();
    for (const chunk of [1, 2, 3, 7]) {
      const h = await docVersionIds(b, { path: "prd.md", classifyText: true, _chunkSize: chunk });
      expect(h.text, `chunk ${chunk}`).toEqual([false, true, false, true]);
    }
  });

  it("an incomplete walk still classifies what it found, against each version's own parent", async () => {
    const b = await seeded();
    const h = await docVersionIds(b, { path: "prd.md", classifyText: true, scanBudget: 3 });
    expect(h.complete).toBe(false);
    expect(h.text).toEqual(h.ids.map((_, i) => [false, true, false, true][i]));
  });

  it("the index branch classifies consecutive ids, matching the walk", async () => {
    const b = await seeded();
    const index = await exactIndex(b, "prd.md");
    const viaIndex = await docVersionIds(b, { path: "prd.md", classifyText: true, index });
    const viaWalk = await docVersionIds(b, { path: "prd.md", classifyText: true });
    expect(viaIndex).toEqual(viaWalk);
    // The version store's own per-document index answers the same.
    const viaStoreIndex = await docVersionIds(b, { path: "prd.md", classifyText: true, index: b });
    expect(viaStoreIndex).toEqual(viaWalk);
  });

  it("a call needing more fresh classifications than the budget answers text null; cached flags do not count", async () => {
    const n = VERSION_NUMBERING_BUDGET + 1;
    const entries = Array.from({ length: n + 1 }, (_, i) => entry(`v${n + 1 - i}`));
    const changed = Object.fromEntries(entries.map((e) => [e.id, ["a.md"]]));
    const backend = fakeBackend(entries, changed, { v1: ["a.md"] });
    const hits: DocVersionIndexHit[] = entries.map((e, i) => ({ id: e.id, parentId: entries[i + 1]?.id ?? null }));
    const index: DocVersionIndex = { async versionsOf() { return { versions: hits, exhausted: true }; } };
    const viaIndex = await docVersionIds(backend, { path: "a.md", classifyText: true, index });
    expect(viaIndex.complete).toBe(true);
    expect(viaIndex.ids).toHaveLength(n + 1);
    expect(viaIndex.text).toBeNull();
    // Unclassified means unnumbered (I4): no version of it gets a number.
    expect(docVersionOrdinal(viaIndex, "v1")).toBeNull();
    expect(docCurrentVersionOrdinal(viaIndex, null)).toBeNull();
    // The walk is bounded the same way, on a backend with nothing cached.
    const cold = fakeBackend(entries, changed, { v1: ["a.md"] });
    expect((await docVersionIds(cold, { path: "a.md", classifyText: true })).text).toBeNull();
    // What the first call classified is kept, so the next one finishes the list.
    const next = await docVersionIds(backend, { path: "a.md", classifyText: true });
    expect(next.text).toHaveLength(n + 1);
    expect(docVersionOrdinal(next, "v1")).toBe(1);
  });

  it("docVersionOrdinal counts text versions only (#740 D1)", async () => {
    const b = await seeded();
    const h = await docVersionIds(b, { path: "prd.md", classifyText: true });
    // Newest first: comment (on v2), prose edit (v2), comment (on v1), create (v1).
    expect(h.ids.map((id) => docVersionOrdinal(h, id))).toEqual([2, 2, 1, 1]);
  });

  it("a marker-only tip has the ordinal of the text it annotates", async () => {
    const b = await seeded();
    const h = await docVersionIds(b, { path: "prd.md", classifyText: true });
    expect(docCurrentVersionOrdinal(h, h.ids[0])).toBe(2);
    // Read at a sibling's head: still the newest capture's number.
    expect(docCurrentVersionOrdinal(h, "not-in-this-history")).toBe(2);
    // One more comment does not move it.
    await b.commit({
      files: { "prd.md": `Ship it today.\n${COMMENT}\n` },
      message: "comment resolved",
      author: AUTHOR,
    });
    const after = await docVersionIds(b, { path: "prd.md", classifyText: true });
    expect(after.ids).toHaveLength(5);
    expect(docCurrentVersionOrdinal(after, after.ids[0])).toBe(2);
  });

  it("versionOrdinal equals docVersionOrdinal for every item, on every page", async () => {
    const b = await seeded();
    const h = await docVersionIds(b, { path: "prd.md", classifyText: true });
    const seen: Array<[string, number | undefined]> = [];
    let cursor: string | null = null;
    do {
      const page = await loadVersionHistory(b, { pageSize: 1, path: "prd.md", cursor });
      for (const item of page.items) seen.push([item.versionId, item.versionOrdinal]);
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(h.ids.map((id) => [id, docVersionOrdinal(h, id)!]));
    // Two texts, each with a comment on it: the comment rows share the number.
    expect(seen.map(([, o]) => o)).toEqual([2, 2, 1, 1]);
  });

  it("an index-served page carries the same versionOrdinal and textChange as the walk", async () => {
    const b = await seeded();
    const index = await exactIndex(b, "prd.md");
    const pick = (items: Array<{ versionId: string; versionOrdinal?: number; textChange?: boolean }>) =>
      items.map(({ versionId, versionOrdinal, textChange }) => ({ versionId, versionOrdinal, textChange }));
    for (const pageSize of [1, 2, 10]) {
      const walked = await loadVersionHistory(b, { pageSize, path: "prd.md" });
      const indexed = await loadVersionHistory(b, { pageSize, path: "prd.md", index });
      expect(pick(indexed.items), `pageSize ${pageSize}`).toEqual(pick(walked.items));
    }
  });

  it("versionOrdinal is emitted only when the whole history was walked within the budget", async () => {
    // a.md changed at the tip and at the root, with the budget's worth of sibling commits between.
    const n = VERSION_NUMBERING_BUDGET + 5;
    const entries = Array.from({ length: n }, (_, i) => entry(`v${n - i}`));
    const changed: Record<string, string[]> = Object.fromEntries(entries.map((e) => [e.id, ["b.md"]]));
    changed[`v${n}`] = ["a.md"];
    const backend = fakeBackend(entries, changed, { v1: ["a.md", "b.md"] });
    const page = await loadVersionHistory(backend, { pageSize: 1, path: "a.md" });
    expect(page.items.map((i) => i.versionId)).toEqual([`v${n}`]);
    expect(page.items[0]!.versionOrdinal).toBeUndefined();
    // A budget-truncated page is not numbered either.
    const truncated = await loadVersionHistory(backend, { pageSize: 5, path: "a.md", scanBudget: 10 });
    expect(truncated.searchTruncated).toBe(true);
    expect(truncated.items.map((i) => i.versionOrdinal)).toEqual([undefined]);
    // The page that reaches the root numbers itself without a second walk.
    const whole = await loadVersionHistory(backend, { pageSize: 10, path: "a.md" });
    expect(whole.items.map((i) => [i.versionId, i.versionOrdinal])).toEqual([[`v${n}`, 2], ["v1", 1]]);
  });
});
