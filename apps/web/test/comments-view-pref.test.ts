// @vitest-environment node
//
// Unit tests for comments-view-pref.ts.
// Node environment — no DOM needed; localStorage is stubbed per test via
// vi.stubGlobal so each test gets a clean, controlled implementation.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readCommentsViewPref,
  writeCommentsViewPref,
  COMMENTS_VIEW_STORAGE_KEY,
} from "../src/workspaces/comments-view-pref";

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Stub global localStorage with a simple in-memory Map. */
function stubLocalStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  });
  return store;
}

/** Stub global localStorage whose getItem always throws. */
function stubThrowingGetItem(): void {
  vi.stubGlobal("localStorage", {
    getItem: (_key: string): never => {
      throw new Error("storage blocked");
    },
    setItem: (_key: string, _value: string): void => {},
    removeItem: (_key: string): void => {},
    clear: (): void => {},
  });
}

/** Stub global localStorage whose setItem always throws. */
function stubThrowingSetItem(initial: Record<string, string> = {}): void {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (_key: string, _value: string): never => {
      throw new Error("quota exceeded");
    },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  });
}

// ---------------------------------------------------------------------------
// readCommentsViewPref
// ---------------------------------------------------------------------------

describe("readCommentsViewPref — key unset", () => {
  it("returns 'list' when the key is absent from localStorage", () => {
    stubLocalStorage();
    expect(readCommentsViewPref()).toBe("list");
  });
});

describe("readCommentsViewPref — exact 'inplace' value", () => {
  it("returns 'inplace' when the stored value is exactly 'inplace'", () => {
    stubLocalStorage({ [COMMENTS_VIEW_STORAGE_KEY]: "inplace" });
    expect(readCommentsViewPref()).toBe("inplace");
  });
});

describe("readCommentsViewPref — malformed / unrecognised values", () => {
  it("returns 'list' for 'INPLACE' (wrong case)", () => {
    stubLocalStorage({ [COMMENTS_VIEW_STORAGE_KEY]: "INPLACE" });
    expect(readCommentsViewPref()).toBe("list");
  });

  it("returns 'list' for a garbage string", () => {
    stubLocalStorage({ [COMMENTS_VIEW_STORAGE_KEY]: "garbage" });
    expect(readCommentsViewPref()).toBe("list");
  });

  it("returns 'list' for an empty string", () => {
    stubLocalStorage({ [COMMENTS_VIEW_STORAGE_KEY]: "" });
    expect(readCommentsViewPref()).toBe("list");
  });

  it("returns 'list' for 'list' (not 'inplace', so fallback)", () => {
    stubLocalStorage({ [COMMENTS_VIEW_STORAGE_KEY]: "list" });
    expect(readCommentsViewPref()).toBe("list");
  });
});

describe("readCommentsViewPref — throwing localStorage", () => {
  it("returns 'list' and does not throw when getItem throws", () => {
    stubThrowingGetItem();
    expect(() => readCommentsViewPref()).not.toThrow();
    expect(readCommentsViewPref()).toBe("list");
  });
});

// ---------------------------------------------------------------------------
// writeCommentsViewPref
// ---------------------------------------------------------------------------

describe("writeCommentsViewPref — persist and read back", () => {
  it("persists 'inplace' and reads back 'inplace'", () => {
    stubLocalStorage();
    writeCommentsViewPref("inplace");
    expect(readCommentsViewPref()).toBe("inplace");
  });

  it("persists 'list' and reads back 'list'", () => {
    // Seed with 'inplace', then overwrite with 'list' to confirm round-trip.
    stubLocalStorage({ [COMMENTS_VIEW_STORAGE_KEY]: "inplace" });
    writeCommentsViewPref("list");
    expect(readCommentsViewPref()).toBe("list");
  });
});

describe("writeCommentsViewPref — throwing setItem", () => {
  it("swallows a throwing setItem and does not throw", () => {
    stubThrowingSetItem();
    expect(() => writeCommentsViewPref("inplace")).not.toThrow();
  });

  it("does not corrupt the existing stored value when setItem throws", () => {
    // If the key was already 'inplace', a failed write should leave it 'inplace'.
    stubThrowingSetItem({ [COMMENTS_VIEW_STORAGE_KEY]: "inplace" });
    expect(() => writeCommentsViewPref("list")).not.toThrow();
    // getItem still works (only setItem throws), so the value is unchanged.
    expect(readCommentsViewPref()).toBe("inplace");
  });
});
