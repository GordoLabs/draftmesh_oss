// #740 review fixes: the shared text-flag cache behind every version number.
// One classified walk serves every later page of a document's history; a
// document longer than the per-request budget numbers once its flags are
// cached; a failed read omits the number and is never cached; one backend's
// flags never answer for another's; and the cache is bounded.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LogPage, VersionBackend, VersionEntry } from "@draftmesh/engine/version/backend";
import type { DocVersionIndex, DocVersionIndexHit } from "@draftmesh/engine/history/version-index";
import {
  _textFlagCache,
  docCurrentVersionOrdinal,
  docVersionIds,
  docVersionOrdinal,
  loadVersionHistory,
  VERSION_NUMBERING_BUDGET,
} from "@draftmesh/engine/history/version-history";

const comment = (id: number): string =>
  `<!-- @draftmesh{"type":"comment","id":"m${id}","author":"Raj","principalKind":"user","timestamp":"2026-10-24T10:00:00.000Z","status":"open","payload":{"text":"note ${id}"}} -->`;

/** a.md at its k-th version (1 = oldest): the text changes on k = 1, 4, 7, …; the two between add a comment each. */
function contentAt(k: number, word = "Para"): string {
  const comments = Array.from({ length: (k - 1) % 3 }, (_, i) => comment(k - 1 - i));
  return `${word} ${Math.ceil(k / 3)}\n${comments.map((c) => `${c}\n`).join("")}`;
}
const ordinalAt = (k: number): number => Math.ceil(k / 3);

interface Counting {
  backend: VersionBackend;
  index: DocVersionIndex;
  reads(): number;
  /** Refs whose blob read throws until removed. */
  failing: Set<string>;
}

/**
 * `n` commits, newest first `v{n}` … `v1`, every one changing a.md (and
 * `alsoChanged`, so a row's label needs no blob read). Counts `readFile`.
 */
function countingBackend(n: number, opts: { alsoChanged?: string[]; word?: string } = {}): Counting {
  const entries: VersionEntry[] = Array.from({ length: n }, (_, i) => ({
    id: `v${n - i}`,
    message: null,
    createdAt: "2026-09-05T00:00:00.000Z",
    authorName: "Maya",
  }));
  const paths = ["a.md", ...(opts.alsoChanged ?? [])];
  const failing = new Set<string>();
  let reads = 0;
  const backend = {
    async log(o?: { limit?: number; cursor?: string | null; ref?: string }): Promise<LogPage> {
      const start =
        o?.cursor == null
          ? o?.ref === undefined
            ? 0
            : entries.findIndex((e) => e.id === o.ref)
          : entries.findIndex((e) => e.id === o.cursor) + 1;
      const slice = entries.slice(start, start + (o?.limit ?? entries.length));
      const last = slice[slice.length - 1];
      return { entries: slice, nextCursor: last === undefined ? null : last.id };
    },
    async diff() {
      return paths.map((path) => ({ path, status: "modified" as const }));
    },
    async readFile(ref: string, path: string) {
      reads += 1;
      if (failing.has(ref)) throw new Error("read failed");
      return path === "a.md" ? contentAt(Number(ref.slice(1)), opts.word) : null;
    },
    async snapshot() {
      return Object.fromEntries(paths.map((p) => [p, ""]));
    },
    async head() {
      return entries[0]?.id ?? null;
    },
  };
  const hits: DocVersionIndexHit[] = entries.map((e, i) => ({ id: e.id, parentId: entries[i + 1]?.id ?? null }));
  const index: DocVersionIndex = {
    async versionsOf(q) {
      if (q.path !== "a.md") return null;
      const from = entries.findIndex((e) => e.id === q.from);
      const eligible = hits.slice(q.inclusive ? from : from + 1);
      const versions = eligible.slice(0, q.limit);
      return { versions, exhausted: versions.length === eligible.length };
    },
  };
  return { backend: backend as unknown as VersionBackend, index, reads: () => reads, failing };
}

async function pageThrough(c: Counting, pageSize: number, index?: DocVersionIndex) {
  const rows: Array<{ versionId: string; versionOrdinal?: number; textChange?: boolean }> = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page = await loadVersionHistory(c.backend, {
      pageSize,
      path: "a.md",
      cursor,
      ...(index !== undefined ? { index } : {}),
    });
    rows.push(...page.items);
    cursor = page.nextCursor;
    pages += 1;
  } while (cursor !== null);
  return { rows, pages };
}

beforeEach(() => _textFlagCache.clear());
afterEach(() => {
  _textFlagCache.setMax();
  _textFlagCache.clear();
});

describe("paging a document's history classifies each version once (#740)", () => {
  const N = 250;

  it("pages of 50 over 250 versions cost about one classified walk, not one per page", async () => {
    const walk = countingBackend(N, { alsoChanged: ["b.md"] });
    const whole = await docVersionIds(walk.backend, { path: "a.md", classifyText: true });
    expect(whole.text).toHaveLength(N);
    const oneWalk = walk.reads();
    expect(oneWalk).toBe(N);

    const paged = countingBackend(N, { alsoChanged: ["b.md"] });
    const { rows, pages } = await pageThrough(paged, 50);
    expect(pages).toBe(5);
    expect(paged.reads()).toBeLessThanOrEqual(Math.ceil(oneWalk * 1.2));
    // Every row of every page is numbered, and by the one rule.
    expect(rows.map((r) => r.versionId)).toEqual(whole.ids);
    expect(rows.map((r) => r.versionOrdinal)).toEqual(whole.ids.map((id) => ordinalAt(Number(id.slice(1)))));
    expect(rows.map((r) => r.textChange)).toEqual(whole.text);

    // Paging it again reads nothing: the flags are already known.
    const before = paged.reads();
    await pageThrough(paged, 50);
    expect(paged.reads()).toBe(before);
  });

  it("where each row's label reads its own two sides, that is the only cost added to the walk", async () => {
    const paged = countingBackend(N);
    const { rows, pages } = await pageThrough(paged, 50);
    expect(rows.map((r) => r.versionOrdinal)).toEqual(rows.map((r) => ordinalAt(Number(r.versionId.slice(1)))));
    // One classified walk, plus the labeller's per-page chain of row blobs.
    expect(paged.reads()).toBeLessThanOrEqual(N + N + pages);
  });
});

describe("a document longer than the per-request budget still numbers (#740)", () => {
  const N = 450;

  it("the first call classifies up to the budget and omits the number; the next numbers it", async () => {
    const c = countingBackend(N);
    const first = await docVersionIds(c.backend, { path: "a.md", classifyText: true, index: c.index });
    expect(first.complete).toBe(true);
    expect(first.ids).toHaveLength(N);
    expect(first.text).toBeNull();
    expect(docCurrentVersionOrdinal(first, "v450")).toBeNull();
    expect(c.reads()).toBeLessThanOrEqual(VERSION_NUMBERING_BUDGET + 1);

    const second = await docVersionIds(c.backend, { path: "a.md", classifyText: true, index: c.index });
    expect(second.text).toHaveLength(N);
    expect(docCurrentVersionOrdinal(second, "v450")).toBe(ordinalAt(450));
    expect(docVersionOrdinal(second, "v2")).toBe(1);
    expect(c.reads()).toBeLessThanOrEqual(N + 1);
  });

  it("its history pages carry a number on every row once the flags are cached", async () => {
    const c = countingBackend(N, { alsoChanged: ["b.md"] });
    const cold = await pageThrough(c, 100, c.index);
    // The first page ran out of budget and omits; no row is ever mis-numbered.
    for (const r of cold.rows) {
      if (r.versionOrdinal !== undefined) expect(r.versionOrdinal).toBe(ordinalAt(Number(r.versionId.slice(1))));
    }
    expect(cold.rows.slice(0, 100).every((r) => r.versionOrdinal === undefined)).toBe(true);
    expect(cold.rows.slice(100).every((r) => r.versionOrdinal !== undefined)).toBe(true);
    const warm = await pageThrough(c, 100, c.index);
    expect(warm.rows).toHaveLength(N);
    expect(warm.rows.map((r) => r.versionOrdinal)).toEqual(warm.rows.map((r) => ordinalAt(Number(r.versionId.slice(1)))));
  });
});

describe("an uncertain read numbers nothing and is never cached (#740)", () => {
  it("a failed blob read omits the ordinal and the row's flag, and heals on the next read", async () => {
    const c = countingBackend(9);
    c.failing.add("v5");
    const broken = await docVersionIds(c.backend, { path: "a.md", classifyText: true });
    expect(broken.complete).toBe(true);
    expect(broken.text).toBeNull();
    expect(docVersionOrdinal(broken, "v9")).toBeNull();
    expect(docCurrentVersionOrdinal(broken, null)).toBeNull();

    const page = await loadVersionHistory(c.backend, { pageSize: 20, path: "a.md" });
    expect(page.items).toHaveLength(9);
    expect(page.items.every((i) => i.versionOrdinal === undefined)).toBe(true);
    const flags = Object.fromEntries(page.items.map((i) => [i.versionId, i.textChange]));
    // v5 against v4, and v6 against v5, could not be judged; the rest could.
    expect(flags["v5"]).toBeUndefined();
    expect(flags["v6"]).toBeUndefined();
    expect(flags["v7"]).toBe(true);
    expect(flags["v8"]).toBe(false);

    c.failing.clear();
    const healed = await docVersionIds(c.backend, { path: "a.md", classifyText: true });
    expect(healed.text).toEqual([false, false, true, false, false, true, false, false, true]);
    expect(docVersionOrdinal(healed, "v9")).toBe(3);
    const again = await loadVersionHistory(c.backend, { pageSize: 20, path: "a.md" });
    expect(again.items.map((i) => i.versionOrdinal)).toEqual([3, 3, 3, 2, 2, 2, 1, 1, 1]);
    expect(again.items.map((i) => i.textChange)).toEqual(healed.text);
  });
});

describe("the text-flag cache is per backend and bounded (#740)", () => {
  it("one backend's flags never answer for another with the same ids and path", async () => {
    const a = countingBackend(6);
    // Same ids, same path; here every version rewrites the text.
    const b = countingBackend(6);
    (b.backend as unknown as { readFile: (ref: string) => Promise<string> }).readFile = async (ref) =>
      `Other ${ref}\n`;
    const ha = await docVersionIds(a.backend, { path: "a.md", classifyText: true });
    const hb = await docVersionIds(b.backend, { path: "a.md", classifyText: true });
    expect(ha.text).toEqual([false, false, true, false, false, true]);
    expect(hb.text).toEqual([true, true, true, true, true, true]);
    expect(docVersionOrdinal(ha, "v6")).toBe(2);
    expect(docVersionOrdinal(hb, "v6")).toBe(6);
  });

  it("drops the least recently used flags past its cap, and still answers correctly", async () => {
    _textFlagCache.setMax(10);
    const c = countingBackend(40);
    const h = await docVersionIds(c.backend, { path: "a.md", classifyText: true });
    expect(h.text).toHaveLength(40);
    expect(_textFlagCache.size()).toBe(10);
    const again = await docVersionIds(c.backend, { path: "a.md", classifyText: true });
    expect(again).toEqual(h);
    expect(_textFlagCache.size()).toBe(10);
  });
});
