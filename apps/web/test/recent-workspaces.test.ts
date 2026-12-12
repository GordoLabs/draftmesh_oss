// Recently opened workspaces (epic #406 Phase 2) — the switcher's Recent list.
//
// Every case runs against a FAKE storage rather than jsdom's localStorage, so
// the module's contract (order, dedupe, cap, and what it does when storage
// misbehaves) is asserted without a DOM and without cross-test bleed — the
// sibling recent-docs.test.ts's idiom, for the sibling module.

import { describe, expect, it } from "vitest";
import {
  RECENT_WORKSPACES_KEY,
  chooseWorkspaceOnBoot,
  readRecentWorkspaces,
  rememberWorkspaceOpened,
  type RecentWorkspacesStorage,
} from "../src/workspaces/recent-workspaces";

const A = "01WSAAAAAAAAAAAAAAAAAAAAAA";
const B = "01WSBBBBBBBBBBBBBBBBBBBBBB";
const C = "01WSCCCCCCCCCCCCCCCCCCCCCC";

/** An in-memory Storage slice, with hooks for the failure cases. */
function fakeStorage(opts?: {
  failWrite?: boolean;
  failRead?: boolean;
}): RecentWorkspacesStorage & { map: Map<string, string> } {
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

describe("recent workspaces", () => {
  it("returns newest first", () => {
    const store = fakeStorage();
    rememberWorkspaceOpened(A, 1000, store);
    rememberWorkspaceOpened(B, 2000, store);
    rememberWorkspaceOpened(C, 3000, store);
    expect(readRecentWorkspaces(10, store).map((r) => r.ws)).toEqual([C, B, A]);
  });

  it("moves a re-opened workspace to the front and keeps only the newer time", () => {
    const store = fakeStorage();
    rememberWorkspaceOpened(A, 1000, store);
    rememberWorkspaceOpened(B, 2000, store);
    rememberWorkspaceOpened(A, 3000, store);
    const rows = readRecentWorkspaces(10, store);
    expect(rows.map((r) => r.ws)).toEqual([A, B]);
    expect(rows[0]?.at).toBe(3000);
  });

  it("caps the list at 20", () => {
    const store = fakeStorage();
    for (let i = 0; i < 30; i += 1) {
      rememberWorkspaceOpened(`01WS${String(i).padStart(22, "0")}`, 1000 + i, store);
    }
    expect(readRecentWorkspaces(100, store)).toHaveLength(20);
  });

  it("honours a smaller limit and refuses a non-positive one", () => {
    const store = fakeStorage();
    rememberWorkspaceOpened(A, 1000, store);
    rememberWorkspaceOpened(B, 2000, store);
    expect(readRecentWorkspaces(1, store).map((r) => r.ws)).toEqual([B]);
    expect(readRecentWorkspaces(0, store)).toEqual([]);
  });

  it("writes one shared key, not one per workspace", () => {
    const store = fakeStorage();
    rememberWorkspaceOpened(A, 1000, store);
    rememberWorkspaceOpened(B, 2000, store);
    expect([...store.map.keys()]).toEqual([RECENT_WORKSPACES_KEY]);
  });

  it("re-sorts and dedupes a blob another tab wrote out of order", () => {
    const store = fakeStorage();
    store.map.set(
      RECENT_WORKSPACES_KEY,
      JSON.stringify([
        { ws: A, at: 1000 },
        { ws: B, at: 5000 },
        { ws: A, at: 9000 },
      ])
    );
    const rows = readRecentWorkspaces(10, store);
    expect(rows.map((r) => r.ws)).toEqual([A, B]);
    expect(rows[0]?.at).toBe(9000);
  });

  it("drops malformed rows rather than throwing", () => {
    const store = fakeStorage();
    store.map.set(
      RECENT_WORKSPACES_KEY,
      JSON.stringify([
        null,
        { ws: "", at: 1 },
        { ws: A, at: "soon" },
        { ws: B, at: 4000 },
        "nope",
      ])
    );
    expect(readRecentWorkspaces(10, store).map((r) => r.ws)).toEqual([B]);
  });

  it("reads an unparseable blob as empty", () => {
    const store = fakeStorage();
    store.map.set(RECENT_WORKSPACES_KEY, "{not json");
    expect(readRecentWorkspaces(10, store)).toEqual([]);
  });

  it("never throws when storage does", () => {
    const failsToWrite = fakeStorage({ failWrite: true });
    expect(() => rememberWorkspaceOpened(A, 1000, failsToWrite)).not.toThrow();
    const failsToRead = fakeStorage({ failRead: true });
    expect(readRecentWorkspaces(10, failsToRead)).toEqual([]);
  });

  it("records nothing with no storage, an empty id, or a non-finite time", () => {
    expect(() => rememberWorkspaceOpened(A, 1000, null)).not.toThrow();
    expect(readRecentWorkspaces(10, null)).toEqual([]);
    const store = fakeStorage();
    rememberWorkspaceOpened("", 1000, store);
    rememberWorkspaceOpened(A, Number.NaN, store);
    expect(store.map.size).toBe(0);
  });
});

describe("cold-start workspace selection (#447)", () => {
  const row = (ws: string, availability: "available" | "attaching" | "unavailable" = "available", reach?: "device" | "cloud") =>
    ({ ws, availability, ...(reach === undefined ? {} : { reach }) });

  it("chooses the newest eligible listed recent without probing missing, reach, or unavailable ids", () => {
    expect(chooseWorkspaceOnBoot(
      [row(A), row(B, "unavailable"), row(C, "available", "cloud")],
      [{ ws: "missing" }, { ws: C }, { ws: B }, { ws: A }],
      "desktop-sole"
    )).toEqual({ kind: "select", ws: A, reason: "recent" });
  });

  it("waits for the newest attaching recent instead of falling through", () => {
    expect(chooseWorkspaceOnBoot(
      [row(A, "available"), row(B, "attaching")],
      [{ ws: B }, { ws: A }],
      "phone-first"
    )).toEqual({ kind: "wait", ws: B, reason: "recent" });
  });

  it("re-evaluates the same snapshot when a preferred recent becomes unavailable", () => {
    const recents = [{ ws: B }, { ws: A }];
    expect(chooseWorkspaceOnBoot([row(A), row(B, "attaching")], recents, "desktop-sole").kind).toBe("wait");
    expect(chooseWorkspaceOnBoot([row(A), row(B, "unavailable")], recents, "desktop-sole")).toEqual(
      { kind: "select", ws: A, reason: "recent" }
    );
  });

  it("preserves desktop sole and phone first fallbacks, including availability gates", () => {
    expect(chooseWorkspaceOnBoot([row(A), row(B)], [], "desktop-sole")).toEqual({ kind: "none" });
    expect(chooseWorkspaceOnBoot([row(A), row(B)], [], "phone-first")).toEqual(
      { kind: "select", ws: A, reason: "first" }
    );
    expect(chooseWorkspaceOnBoot([row(A, "attaching")], [], "desktop-sole")).toEqual(
      { kind: "wait", ws: A, reason: "sole" }
    );
    expect(chooseWorkspaceOnBoot([row(A, "unavailable"), row(B)], [], "phone-first")).toEqual(
      { kind: "none" }
    );
  });
});
