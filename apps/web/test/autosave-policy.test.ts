import { describe, expect, it } from "vitest";
import {
  CLOUD_AUTOSAVE_FLOOR_MS,
  FOREIGN_EDIT_FALLBACK_MS,
  nextAutosaveDelay,
} from "../src/ui/autosave-policy";

describe("autosave timing", () => {
  const base = {
    now: 1_000,
    lastEditAt: 1_000,
    firstUnsavedEditAt: 1_000,
    lastSaveStartedAt: null,
    foreignChangeAt: null,
  } as const;

  it("saves an isolated edit after the familiar idle window", () => {
    expect(nextAutosaveDelay(base)).toBe(1_500);
  });

  it("enforces a cloud rate floor while bounding the oldest unsaved edit", () => {
    expect(nextAutosaveDelay({
      ...base,
      now: 10_000,
      lastEditAt: 10_000,
      firstUnsavedEditAt: 2_000,
      lastSaveStartedAt: 1_000,
    })).toBe(51_000);
    expect(nextAutosaveDelay({
      ...base,
      now: 61_000,
      lastEditAt: 61_000,
      firstUnsavedEditAt: 2_000,
      lastSaveStartedAt: 1_000,
    })).toBe(1_000);
    expect(CLOUD_AUTOSAVE_FLOOR_MS).toBe(60_000);
  });

  it("uses fast saves for five minutes after a foreign change, then restores the floor", () => {
    const recent = { ...base, now: 20_000, lastEditAt: 20_000,
      firstUnsavedEditAt: 20_000, lastSaveStartedAt: 19_000,
      foreignChangeAt: 19_000 } as const;
    expect(nextAutosaveDelay(recent)).toBe(1_500);
    expect(nextAutosaveDelay({
      ...recent,
      now: 19_000 + FOREIGN_EDIT_FALLBACK_MS,
      lastEditAt: 19_000 + FOREIGN_EDIT_FALLBACK_MS,
      firstUnsavedEditAt: 19_000 + FOREIGN_EDIT_FALLBACK_MS,
      lastSaveStartedAt: 19_000 + FOREIGN_EDIT_FALLBACK_MS - 1_000,
    })).toBe(59_000);
  });
});
