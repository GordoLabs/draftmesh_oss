// Per-workspace recent documents (epic #406) — the palette's empty-query list.
//
// Every case runs against a FAKE storage rather than jsdom's localStorage, so
// the module's contract (order, dedupe, cap, and what it does when storage
// misbehaves) is asserted without a DOM and without cross-test bleed.

import { describe, expect, it } from "vitest";
import {
  rememberRecentDoc,
  readRecentDocs,
  renameRecentDoc,
  type RecentDocsStorage,
} from "../src/workspaces/recent-docs";

const WS = "01WSRECENT0000000000000001";

/** An in-memory Storage slice, with hooks for the failure cases. */
function fakeStorage(opts?: {
  failWrite?: boolean;
  failRead?: boolean;
}): RecentDocsStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string): string | null {
      if (opts?.failRead === true) throw new Error("storage disabled");
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      if (opts?.failWrite === true) throw new Error("quota exceeded");
      map.set(key, value);
    },
  };
}

describe("recent documents", () => {
  it("returns the most recently opened document first", () => {
    const storage = fakeStorage();
    rememberRecentDoc(WS, "a.md", 1000, storage);
    rememberRecentDoc(WS, "b.md", 2000, storage);
    rememberRecentDoc(WS, "c.md", 3000, storage);

    expect(readRecentDocs(WS, 5, storage).map((r) => r.path)).toEqual([
      "c.md",
      "b.md",
      "a.md",
    ]);
  });

  it("moves a re-opened document to the front rather than listing it twice", () => {
    const storage = fakeStorage();
    rememberRecentDoc(WS, "a.md", 1000, storage);
    rememberRecentDoc(WS, "b.md", 2000, storage);
    rememberRecentDoc(WS, "a.md", 3000, storage);

    const rows = readRecentDocs(WS, 5, storage);
    expect(rows.map((r) => r.path)).toEqual(["a.md", "b.md"]);
    // The printed age is the LAST open, not the first.
    expect(rows[0]?.at).toBe(3000);
  });

  it("caps the stored list at 20 per workspace", () => {
    const storage = fakeStorage();
    for (let i = 0; i < 30; i += 1) {
      rememberRecentDoc(WS, `doc-${i}.md`, 1000 + i, storage);
    }

    // The cap is on what is STORED, not merely on what is read back.
    const stored = JSON.parse(storage.map.get(`dm.recentDocs.${WS}`) ?? "[]") as unknown[];
    expect(stored).toHaveLength(20);
    const rows = readRecentDocs(WS, 100, storage);
    expect(rows).toHaveLength(20);
    expect(rows[0]?.path).toBe("doc-29.md");
    expect(rows.some((r) => r.path === "doc-0.md")).toBe(false);
  });

  it("honours the requested limit", () => {
    const storage = fakeStorage();
    rememberRecentDoc(WS, "a.md", 1000, storage);
    rememberRecentDoc(WS, "b.md", 2000, storage);
    rememberRecentDoc(WS, "c.md", 3000, storage);

    expect(readRecentDocs(WS, 2, storage).map((r) => r.path)).toEqual(["c.md", "b.md"]);
  });

  it("keeps workspaces apart under their own keys", () => {
    const storage = fakeStorage();
    const other = "01WSRECENT0000000000000002";
    rememberRecentDoc(WS, "a.md", 1000, storage);
    rememberRecentDoc(other, "b.md", 2000, storage);

    expect(readRecentDocs(WS, 5, storage).map((r) => r.path)).toEqual(["a.md"]);
    expect(readRecentDocs(other, 5, storage).map((r) => r.path)).toEqual(["b.md"]);
    expect(storage.map.has(`dm.recentDocs.${WS}`)).toBe(true);
    expect(storage.map.has(`dm.recentDocs.${other}`)).toBe(true);
  });

  it("tolerates a storage that throws on write", () => {
    const storage = fakeStorage({ failWrite: true });
    expect(() => rememberRecentDoc(WS, "a.md", 1000, storage)).not.toThrow();
    expect(readRecentDocs(WS, 5, storage)).toEqual([]);
  });

  it("tolerates a storage that throws on read", () => {
    const storage = fakeStorage({ failRead: true });
    expect(() => rememberRecentDoc(WS, "a.md", 1000, storage)).not.toThrow();
    expect(readRecentDocs(WS, 5, storage)).toEqual([]);
  });

  it("reads nothing at all when there is no storage", () => {
    expect(readRecentDocs(WS, 5, null)).toEqual([]);
    expect(() => rememberRecentDoc(WS, "a.md", 1000, null)).not.toThrow();
  });

  it("ignores a malformed blob instead of throwing", () => {
    const storage = fakeStorage();
    storage.map.set(`dm.recentDocs.${WS}`, "{not json");
    expect(readRecentDocs(WS, 5, storage)).toEqual([]);

    storage.map.set(`dm.recentDocs.${WS}`, JSON.stringify([{ path: 1 }, null, { at: 5 }, "x"]));
    expect(readRecentDocs(WS, 5, storage)).toEqual([]);
  });

  it("re-orders a blob that was written out of order by another tab", () => {
    const storage = fakeStorage();
    storage.map.set(
      `dm.recentDocs.${WS}`,
      JSON.stringify([
        { path: "old.md", at: 1000 },
        { path: "new.md", at: 5000 },
      ])
    );
    expect(readRecentDocs(WS, 5, storage).map((r) => r.path)).toEqual(["new.md", "old.md"]);
  });
});

describe("renameRecentDoc (#1734)", () => {
  it("moves the old path's row to the new path, keeping its time and place", () => {
    const storage = fakeStorage();
    rememberRecentDoc(WS, "a.md", 1, storage);
    rememberRecentDoc(WS, "plan.md", 2, storage);
    rememberRecentDoc(WS, "b.md", 3, storage);
    renameRecentDoc(WS, "plan.md", "roadmap.md", storage);
    expect(readRecentDocs(WS, 5, storage)).toEqual([
      { path: "b.md", at: 3 },
      { path: "roadmap.md", at: 2 },
      { path: "a.md", at: 1 },
    ]);
  });

  it("merges with a row already at the new path, keeping the newer time", () => {
    const storage = fakeStorage();
    rememberRecentDoc(WS, "roadmap.md", 1, storage);
    rememberRecentDoc(WS, "plan.md", 5, storage);
    renameRecentDoc(WS, "plan.md", "roadmap.md", storage);
    expect(readRecentDocs(WS, 5, storage)).toEqual([{ path: "roadmap.md", at: 5 }]);
  });

  it("writes nothing when no row names the old path, and never throws", () => {
    const storage = fakeStorage();
    rememberRecentDoc(WS, "a.md", 1, storage);
    const before = storage.map.get([...storage.map.keys()][0]!);
    renameRecentDoc(WS, "nope.md", "z.md", storage);
    expect(storage.map.get([...storage.map.keys()][0]!)).toBe(before);
    expect(() => renameRecentDoc(WS, "a.md", "z.md", fakeStorage({ failRead: true }))).not.toThrow();
  });
});
