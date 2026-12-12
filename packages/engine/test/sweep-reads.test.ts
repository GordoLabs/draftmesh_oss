/**
 * Issues #514 / #506 — the pinned sweep-read seam and the derived per-document
 * cache the content sweeps (text search, marker sweep) share.
 *
 * Engine-level: a fake host seam with counters stands in for FsDocStore /
 * BackendDocStore (those are covered end-to-end in
 * test/server/sweep-reads-514.test.ts and
 * apps/daemon/test/docs/sweep-reads-514.test.ts). What is pinned here:
 *   - the cached path answers byte-for-byte what the per-document path does;
 *   - a repeat query over unchanged bytes derives NOTHING again;
 *   - a changed document (new content address) is re-derived, alone;
 *   - HEAD (`open`) is resolved once per sweep, never per document;
 *   - the seam is honored only for the `read` it vouches for (fail closed);
 *   - an aborted signal stops the sweep before the next document;
 *   - the cache's byte caps and one-entry-per-path rule.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import { searchDocs, type SearchSweepSource } from "../src/docs/search.js";
import { sweepMarkers } from "../src/docs/marker-query.js";
import { buildReadResult } from "../src/docs/read-result.js";
import { contentHash } from "../src/docs/content-hash.js";
import type { DocResult, ReadResult, SweepListItem } from "../src/docs/doc-store.js";
import {
  SWEEP_ABORTED_DETAIL,
  derivedDocCacheStats,
  derivedFor,
  resetDerivedDocCache,
  textContentKey,
  type PinnedSweepReader,
} from "../src/docs/sweep-reads.js";

beforeEach(() => resetDerivedDocCache());

function marker(json: Record<string, unknown>): string {
  return `<!-- @draftmesh${JSON.stringify(json)} -->`;
}

const DOCS: Record<string, string> = {
  "a.md": [
    "# Alpha",
    "",
    "The Widget pipeline ships on Friday. widget widget.",
    marker({ type: "comment", id: "m-a1", author: "A", status: "open",
      assignedTo: { name: "Bot", principalId: "01HBOT" }, payload: { text: "widget in a marker" } }),
    "Ünïcödé prose: straße and İstanbul mention widget too.",
  ].join("\n"),
  "b.md": [
    "# Beta",
    marker({ type: "question", id: "m-b1", author: "B", status: "open",
      mentions: [{ name: "Bot", principalId: "01HBOT" }], payload: { prompt: "Which widget?" } }),
    "No match here except in the marker.",
  ].join("\n"),
  "c.md": "# Gamma\n\nsource --> parse --> render widget <!-- a plain note -->\n",
  "notes/d.md": "# Delta\n\n" + "filler words ".repeat(40) + "the widget sits deep in a long line.\n",
};

interface Host {
  source: SearchSweepSource;
  docs: Record<string, string>;
  /** `open()` calls — one per sweep is the whole point. */
  opens: () => number;
  /** Per-document `load` calls. */
  loads: () => number;
  /** Full `read()` builds (the marker parse) through the pinned reader. */
  parses: () => number;
  /** Calls to the store's own per-document `read`. */
  plainReads: () => number;
}

/** A host with a pinned seam, keyed by a hash of each document's text. */
function makeHost(initial: Record<string, string>, opts: { onLoad?: (n: number) => void } = {}): Host {
  const docs = { ...initial };
  let opens = 0;
  let loads = 0;
  let parses = 0;
  let plainReads = 0;
  const listAll = async (): Promise<DocResult<SweepListItem[]>> => ({
    ok: true,
    value: Object.keys(docs)
      .sort()
      .map((path) => ({ path })),
  });
  const read = async (path: string): Promise<DocResult<ReadResult>> => {
    plainReads += 1;
    const content = docs[path];
    if (content === undefined) return { ok: false, error: { code: "not_found" } };
    return { ok: true, value: buildReadResult(path, content, "v1") };
  };
  const source: SearchSweepSource = {
    async list(): Promise<DocResult<DocListPage>> {
      const all = await listAll();
      if (!all.ok) return all;
      return { ok: true, value: { docs: all.value, nextCursor: null } };
    },
    listAll,
    read,
    sweepReads: {
      readsAs: read,
      listsAs: listAll,
      open: async (): Promise<PinnedSweepReader> => {
        opens += 1;
        const pinned = { ...docs };
        return {
          scope: "fake:ws1",
          listAll,
          async load(path) {
            loads += 1;
            opts.onLoad?.(loads);
            const content = pinned[path];
            if (content === undefined) return { ok: false, error: { code: "not_found" } };
            return {
              ok: true,
              value: {
                key: textContentKey(content),
                text: content,
                read: () => {
                  parses += 1;
                  return buildReadResult(path, content, "v1");
                },
              },
            };
          },
        };
      },
    },
  };
  return {
    source,
    docs,
    opens: () => opens,
    loads: () => loads,
    parses: () => parses,
    plainReads: () => plainReads,
  };
}

/** The pre-#514 shape: list + read only, no seam — the reference answer. */
function plainSource(docs: Record<string, string>): SearchSweepSource {
  const host = makeHost(docs);
  return { list: host.source.list, read: host.source.read };
}

const QUERIES = ["widget", "WIDGET pipeline", "straße", "parse render", "deep", "nothing-matches", "which"];
const PRINCIPAL = { principalId: "01HBOT", displayName: "Bot", email: null, principalKind: "user" as const };

describe("text search through the pinned seam (#514)", () => {
  it("answers exactly what the per-document path answers — hits, order, offsets, snippets", async () => {
    const host = makeHost(DOCS);
    for (const query of QUERIES) {
      const reference = await searchDocs(plainSource(DOCS), { query, mode: "text" });
      const cold = await searchDocs(host.source, { query, mode: "text" });
      const warm = await searchDocs(host.source, { query, mode: "text" });
      expect(cold).toEqual(reference);
      expect(warm).toEqual(reference);
    }
    // And with truncation in play.
    const refLimited = await searchDocs(plainSource(DOCS), { query: "widget", mode: "text", limit: 2 });
    expect(await searchDocs(host.source, { query: "widget", mode: "text", limit: 2 })).toEqual(refLimited);
  });

  it("a repeat query over an unchanged workspace derives nothing and resolves HEAD once per sweep", async () => {
    const host = makeHost(DOCS);
    await searchDocs(host.source, { query: "widget", mode: "text" });
    const afterFirst = derivedDocCacheStats();
    expect(afterFirst.misses).toBe(Object.keys(DOCS).length);
    expect(host.opens()).toBe(1);

    await searchDocs(host.source, { query: "widget", mode: "text" });
    await searchDocs(host.source, { query: "pipeline", mode: "text" });
    const afterRepeat = derivedDocCacheStats();
    expect(afterRepeat.misses - afterFirst.misses).toBe(0);
    expect(afterRepeat.hits - afterFirst.hits).toBe(2 * Object.keys(DOCS).length);
    // One open per sweep, never one per document; the store's own
    // per-document read (HEAD resolve + parse) is never reached.
    expect(host.opens()).toBe(3);
    expect(host.plainReads()).toBe(0);
    // The plain text arm never needs the full read (the marker parse).
    expect(host.parses()).toBe(0);
  });

  it("re-derives a changed document, and only that one", async () => {
    const host = makeHost(DOCS);
    await searchDocs(host.source, { query: "widget", mode: "text" });
    const before = derivedDocCacheStats();

    host.docs["c.md"] = "# Gamma\n\nrewritten: the gizmo replaced it\n";
    const after = await searchDocs(host.source, { query: "gizmo", mode: "text" });
    expect(derivedDocCacheStats().misses - before.misses).toBe(1);
    expect(after.ok && after.value.hits.map((h) => h.path)).toEqual(["c.md"]);
    // The stale haystack is REPLACED, not kept alongside.
    expect(await searchDocs(host.source, { query: "widget", mode: "text" })).toEqual(
      await searchDocs(plainSource(host.docs), { query: "widget", mode: "text" })
    );
  });

  it("an aborted signal stops the sweep before the next document", async () => {
    const controller = new AbortController();
    const host = makeHost(DOCS, {
      onLoad: (n) => {
        if (n === 2) controller.abort();
      },
    });
    const result = await searchDocs(host.source, { query: "widget", mode: "text" }, { signal: controller.signal });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.detail).toBe(SWEEP_ABORTED_DETAIL);
    expect(host.loads()).toBe(2);

    // Already aborted: nothing is opened or read at all.
    const early = await searchDocs(host.source, { query: "widget", mode: "text" }, { signal: controller.signal });
    expect(early.ok).toBe(false);
    expect(host.opens()).toBe(1);

    // And an abort never poisons the next request.
    expect(await searchDocs(host.source, { query: "widget", mode: "text" })).toEqual(
      await searchDocs(plainSource(DOCS), { query: "widget", mode: "text" })
    );
  });

  it("is ignored for any read it does not vouch for (a decorator that replaces read fails CLOSED)", async () => {
    const host = makeHost(DOCS);
    // The section-scope / view-wrapper shape: spread the store, override read.
    const narrowed: SearchSweepSource = {
      ...host.source,
      read: async (path) =>
        path === "a.md" ? host.source.read(path) : { ok: false, error: { code: "not_found" } },
    };
    const result = await searchDocs(narrowed, { query: "widget", mode: "text" });
    expect(result.ok && result.value.hits.map((h) => h.path)).toEqual(["a.md"]);
    expect(host.opens()).toBe(0);
  });
});

describe("marker sweep through the pinned seam (#506)", () => {
  it("reports approval freshness from pinned prose, refreshes changed blobs, and preserves annotations (#741)", async () => {
    const prose = "# Signed document\n\nThe delivery is Friday.\n";
    const decision = (id: string, value: string, hash: unknown) => marker({
      type: "approval", id, author: "Raj", principalId: `p-${id}`, status: "open",
      timestamp: "2026-09-28T12:00:00.000Z",
      payload: { decision: value, contentHash: hash },
    }) + "\n";
    const notes = marker({ type: "comment", id: "note", status: "open", payload: { text: "Review" } }) + "\n";
    const envelopes = decision("approved", "approved", contentHash(prose))
      + decision("changes", "changes_requested", contentHash(prose))
      + decision("old", "approved", contentHash("An older draft.\n")) + notes;
    const host = makeHost({ "signed.md": prose + envelopes, "other.md": "Unaffected.\n" });
    const rows = async () => {
      const result = await sweepMarkers(host.source, { status: "open" }, PRINCIPAL);
      if (!result.ok) throw new Error("sweep failed");
      return result.value.items;
    };
    const first = await rows();
    expect(first.map(row => [row.marker.id, row.stale])).toEqual([
      ["approved", false], ["changes", false], ["old", true], ["note", undefined],
    ]);
    const parses = host.parses();
    // The cached hash is reused with the parsed markers, and response fields
    // never become persisted annotation fields or poison the cache.
    first[0]!.stale = true;
    first[0]!.marker.payload = {};
    const warm = await rows();
    expect(warm[0]?.stale).toBe(false);
    expect(warm[0]?.marker).not.toHaveProperty("stale");
    expect(host.parses()).toBe(parses);
    // Another annotation changes the blob, but not approval freshness.
    host.docs["signed.md"] += marker({ type: "comment", id: "second-note", status: "open", payload: { text: "Another note" } }) + "\n";
    expect((await rows())[0]?.stale).toBe(false);
    expect(host.parses()).toBe(parses + 1);
    // Prose changes stale both decisions; the unchanged sibling stays cached.
    host.docs["signed.md"] = host.docs["signed.md"]!.replace("Friday", "Monday");
    const stale = await rows();
    expect(stale.slice(0, 3).every(row => row.stale === true)).toBe(true);
    expect(host.parses()).toBe(parses + 2);
    expect(await sweepMarkers(host.source, {}, PRINCIPAL)).toEqual(
      await sweepMarkers(plainSource(host.docs), {}, PRINCIPAL)
    );
    host.docs["signed.md"] = prose + envelopes;
    expect((await rows())[0]?.stale).toBe(false);
  });

  it("answers the identical payload, parses each unchanged document once, and hands out copies", async () => {
    const host = makeHost(DOCS);
    for (const q of [{}, { status: "open" as const }, { assignedTo: "01HBOT" }, { mentions: "me" }]) {
      const reference = await sweepMarkers(plainSource(DOCS), q, PRINCIPAL);
      expect(await sweepMarkers(host.source, q, PRINCIPAL)).toEqual(reference);
    }
    // a.md and b.md carry markers; c.md and notes/d.md parse to none. Every
    // text document is parsed exactly once across the four sweeps.
    expect(host.parses()).toBe(Object.keys(DOCS).length);
    expect(host.opens()).toBe(4);
    expect(host.plainReads()).toBe(0);

    const first = await sweepMarkers(host.source, {}, PRINCIPAL);
    if (!first.ok) throw new Error("sweep failed");
    (first.value.items[0]!.marker as { status: string }).status = "resolved";
    const second = await sweepMarkers(host.source, {}, PRINCIPAL);
    expect(second).toEqual(await sweepMarkers(plainSource(DOCS), {}, PRINCIPAL));
  });

  it("stops early on an aborted signal", async () => {
    const controller = new AbortController();
    const host = makeHost(DOCS, {
      onLoad: (n) => {
        if (n === 1) controller.abort();
      },
    });
    const result = await sweepMarkers(host.source, {}, PRINCIPAL, { signal: controller.signal });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.detail).toBe(SWEEP_ABORTED_DETAIL);
    expect(host.loads()).toBe(1);
  });
});

describe("derivedFor", () => {
  it("keeps ONE entry per (kind, scope, path): a new address replaces the old", () => {
    let derives = 0;
    const derive = (v: string) => () => {
      derives += 1;
      return { value: v, bytes: 100 };
    };
    expect(derivedFor("k", "s", "p", "a1", derive("one"))).toBe("one");
    expect(derivedFor("k", "s", "p", "a1", derive("x"))).toBe("one");
    expect(derivedFor("k", "s", "p", "a2", derive("two"))).toBe("two");
    expect(derivedFor("k", "s", "p", "a1", derive("one-again"))).toBe("one-again");
    expect(derives).toBe(3);
    expect(derivedDocCacheStats().scopes).toBe(1);
  });

  it("never caches without an address or a scope", () => {
    let derives = 0;
    const derive = () => {
      derives += 1;
      return { value: 1, bytes: 1 };
    };
    derivedFor("k", "s", "p", undefined, derive);
    derivedFor("k", "s", "p", undefined, derive);
    derivedFor("k", "", "p", "a", derive);
    derivedFor("k", "", "p", "a", derive);
    expect(derives).toBe(4);
    expect(derivedDocCacheStats().bytes).toBe(0);
  });

  it("holds each scope under its cap and the process under the total", () => {
    resetDerivedDocCache({ maxBytesPerScope: 1_000, maxBytesTotal: 1_500 });
    for (let i = 0; i < 20; i += 1) derivedFor("k", "ws-a", `p${i}`, "a", () => ({ value: i, bytes: 100 }));
    expect(derivedDocCacheStats().bytes).toBeLessThanOrEqual(1_000);
    for (let i = 0; i < 20; i += 1) derivedFor("k", "ws-b", `p${i}`, "a", () => ({ value: i, bytes: 100 }));
    expect(derivedDocCacheStats().bytes).toBeLessThanOrEqual(1_500);
    // Oversized entries are computed, never stored.
    expect(derivedFor("k", "ws-c", "big", "a", () => ({ value: "big", bytes: 5_000 }))).toBe("big");
    expect(derivedDocCacheStats().bytes).toBeLessThanOrEqual(1_500);
    // The newest entries of the most recent scope survive.
    let derived = false;
    derivedFor("k", "ws-b", "p19", "a", () => {
      derived = true;
      return { value: 0, bytes: 100 };
    });
    expect(derived).toBe(false);
  });
});
