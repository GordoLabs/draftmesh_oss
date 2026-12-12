import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createSaveScheduler } from "../../src/editor/save-orchestration";
import type { DocSaveStore } from "../../src/workspaces/doc-save-store";

function fakeStore(): DocSaveStore & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    getState: () => ({ status: "idle" }),
    subscribe: () => () => {},
    save: async (_ws, _p, buffer) => {
      calls.push(buffer);
    },
    reset: () => {},
  } as DocSaveStore & { calls: string[] };
}

describe("createSaveScheduler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("debounces edits and coalesces to the latest buffer", async () => {
    const store = fakeStore();
    const s = createSaveScheduler({ store, ws: "w", path: "p", baseVersionId: () => "V0", debounceMs: 800 });
    s.onEdit("a");
    s.onEdit("ab");
    s.onEdit("abc");
    await vi.advanceTimersByTimeAsync(800);
    expect(store.calls).toEqual(["abc"]); // one coalesced save with newest bytes
  });

  it("flush() saves immediately (lifecycle-edge)", async () => {
    const store = fakeStore();
    const s = createSaveScheduler({ store, ws: "w", path: "p", baseVersionId: () => "V0" });
    s.onEdit("x");
    s.flush("navigate");
    await Promise.resolve();
    expect(store.calls).toEqual(["x"]);
  });
});
