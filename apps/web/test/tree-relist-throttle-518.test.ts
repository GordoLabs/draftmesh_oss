// Issue #518 — tree re-lists are throttled per workspace (leading + trailing)
// on top of the #450 debounce, so an agent writing a doc every second no
// longer drains the whole listing each time — and the LAST event of a burst
// still produces a trailing re-list, so the tree ends fresh.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTreeRelistScheduler,
  TREE_RELIST_DEBOUNCE_MS,
  TREE_RELIST_THROTTLE_MS,
} from "../src/workspaces/tree-relist";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-25T10:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

function harness() {
  // The "listing": each refresh snapshots how many writes had landed.
  let written = 0;
  let listedThrough = 0;
  const refresh = vi.fn(async (_ws: string) => {
    listedThrough = written;
  });
  const store = { refresh };
  const onRelist = vi.fn((_ws: string) => {});
  const scheduler = createTreeRelistScheduler({
    treeStore: { getWorkspace: (ws: string) => (ws === "ws-a" ? store : undefined) } as never,
    onRelist,
  });
  return {
    scheduler,
    refresh,
    onRelist,
    write: () => {
      written += 1;
      scheduler.schedule("ws-a");
    },
    fresh: () => listedThrough === written,
  };
}

describe("the re-list hook (issue #633)", () => {
  it("fires once per re-list, with the same debounce and throttle as the tree", async () => {
    const h = harness();
    h.write();
    await vi.advanceTimersByTimeAsync(TREE_RELIST_DEBOUNCE_MS);
    expect(h.onRelist).toHaveBeenCalledTimes(1);
    expect(h.onRelist).toHaveBeenCalledWith("ws-a");
    for (let i = 0; i < 10; i += 1) {
      h.write();
      await vi.advanceTimersByTimeAsync(500);
    }
    await vi.advanceTimersByTimeAsync(TREE_RELIST_THROTTLE_MS + TREE_RELIST_DEBOUNCE_MS);
    expect(h.onRelist.mock.calls.length).toBe(h.refresh.mock.calls.length);
  });

  it("fires for a workspace the tree never expanded — the map may be showing it", async () => {
    const h = harness();
    h.scheduler.schedule("ws-b");
    await vi.advanceTimersByTimeAsync(TREE_RELIST_DEBOUNCE_MS);
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.onRelist).toHaveBeenCalledWith("ws-b");
  });
});

describe("tree re-list throttle (issue #518)", () => {
  it("10 paths.changed events over 5 s produce <= 3 re-lists and end fresh", async () => {
    const h = harness();
    for (let i = 0; i < 10; i += 1) {
      h.write();
      await vi.advanceTimersByTimeAsync(500);
    }
    await vi.advanceTimersByTimeAsync(TREE_RELIST_THROTTLE_MS + TREE_RELIST_DEBOUNCE_MS);
    expect(h.refresh.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(h.refresh.mock.calls.length).toBeLessThanOrEqual(3);
    expect(h.fresh()).toBe(true);
  });

  it("the first change re-lists after just the debounce (leading edge)", async () => {
    const h = harness();
    h.write();
    await vi.advanceTimersByTimeAsync(TREE_RELIST_DEBOUNCE_MS);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    // A second change inside the window waits for the window's end...
    h.write();
    await vi.advanceTimersByTimeAsync(TREE_RELIST_DEBOUNCE_MS);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    // ...and is then carried by one trailing re-list.
    await vi.advanceTimersByTimeAsync(TREE_RELIST_THROTTLE_MS);
    expect(h.refresh).toHaveBeenCalledTimes(2);
    expect(h.fresh()).toBe(true);
  });

  it("throttles per workspace — another workspace's re-list is not delayed", async () => {
    const refreshA = vi.fn(async () => {});
    const refreshB = vi.fn(async () => {});
    const scheduler = createTreeRelistScheduler({
      treeStore: {
        getWorkspace: (ws: string) =>
          ws === "ws-a" ? { refresh: refreshA } : ws === "ws-b" ? { refresh: refreshB } : undefined,
      } as never,
    });
    scheduler.schedule("ws-a");
    await vi.advanceTimersByTimeAsync(TREE_RELIST_DEBOUNCE_MS);
    scheduler.schedule("ws-b");
    await vi.advanceTimersByTimeAsync(TREE_RELIST_DEBOUNCE_MS);
    expect(refreshA).toHaveBeenCalledTimes(1);
    expect(refreshB).toHaveBeenCalledTimes(1);
  });
});
