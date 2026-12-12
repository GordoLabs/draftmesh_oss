// #605 part 3: the Comment chord — ⌘⌥M on a Mac, Ctrl+Alt+M elsewhere — is
// matched exactly, and never answers to an AltGr layout that types a
// character or to the other platform's modifier.
import { afterEach, describe, expect, it } from "vitest";
import {
  commentShortcutAria,
  commentShortcutLabel,
  currentKeyboardLayout,
  isCommentShortcut,
  refreshKeyboardLayout,
  resetKeyboardLayoutForTest,
  type CommentShortcutEvent,
} from "../src/ui/comment-shortcut";

function ev(over: Partial<CommentShortcutEvent>): CommentShortcutEvent {
  return { key: "m", code: "KeyM", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over };
}

describe("isCommentShortcut", () => {
  it("Mac: ⌘⌥ with key 'µ' and code KeyM matches", () => {
    // ⌥ turns ev.key into "µ" on a Mac keyboard; the physical key decides.
    expect(isCommentShortcut(ev({ key: "µ", metaKey: true, altKey: true }), true)).toBe(true);
  });

  it("off-Mac: Ctrl+Alt+m matches (either case)", () => {
    expect(isCommentShortcut(ev({ key: "m", ctrlKey: true, altKey: true }), false)).toBe(true);
    expect(isCommentShortcut(ev({ key: "M", ctrlKey: true, altKey: true }), false)).toBe(true);
  });

  it("off-Mac: an AltGr layout whose Ctrl+Alt+M types 'µ' keeps its character", () => {
    expect(isCommentShortcut(ev({ key: "µ", ctrlKey: true, altKey: true }), false)).toBe(false);
  });

  it("rejects Shift and the other platform's modifier", () => {
    expect(isCommentShortcut(ev({ key: "µ", metaKey: true, altKey: true, shiftKey: true }), true)).toBe(false);
    expect(isCommentShortcut(ev({ key: "m", ctrlKey: true, altKey: true, shiftKey: true }), false)).toBe(false);
    // Mac with Ctrl instead of ⌘, and with both.
    expect(isCommentShortcut(ev({ key: "µ", ctrlKey: true, altKey: true }), true)).toBe(false);
    expect(isCommentShortcut(ev({ key: "µ", metaKey: true, ctrlKey: true, altKey: true }), true)).toBe(false);
    // Off-Mac with Meta instead of Ctrl, and with both.
    expect(isCommentShortcut(ev({ key: "m", metaKey: true, altKey: true }), false)).toBe(false);
    expect(isCommentShortcut(ev({ key: "m", metaKey: true, ctrlKey: true, altKey: true }), false)).toBe(false);
  });

  it("rejects the chord without Alt — ⌘M / Ctrl+M belong to the browser and OS", () => {
    expect(isCommentShortcut(ev({ key: "m", metaKey: true }), true)).toBe(false);
    expect(isCommentShortcut(ev({ key: "m", ctrlKey: true }), false)).toBe(false);
  });

  it("rejects another key under the same modifiers", () => {
    expect(isCommentShortcut(ev({ key: "∂", code: "KeyD", metaKey: true, altKey: true }), true)).toBe(false);
    expect(isCommentShortcut(ev({ key: "1", code: "Digit1", ctrlKey: true, altKey: true }), false)).toBe(false);
  });
});

// French AZERTY on a Mac: the key whose cap reads M reports code "Semicolon",
// and the "," key reports "KeyM".
const azerty = new Map<string, string>([
  ["Semicolon", "m"],
  ["KeyM", ","],
  ["KeyQ", "a"],
]);
const qwerty = new Map<string, string>([["KeyM", "m"], ["Semicolon", ";"]]);

describe("isCommentShortcut — the Mac chord follows the keyboard layout", () => {
  afterEach(() => resetKeyboardLayoutForTest());

  it("AZERTY: ⌘⌥ on the key labelled M (code Semicolon) matches", () => {
    expect(isCommentShortcut(ev({ key: "µ", code: "Semicolon", metaKey: true, altKey: true }), true, azerty)).toBe(true);
  });

  it("AZERTY: ⌘⌥ on the ',' key (code KeyM) does not comment", () => {
    expect(isCommentShortcut(ev({ key: "∞", code: "KeyM", metaKey: true, altKey: true }), true, azerty)).toBe(false);
  });

  it("QWERTY layout map: code KeyM still matches, Semicolon does not", () => {
    expect(isCommentShortcut(ev({ key: "µ", code: "KeyM", metaKey: true, altKey: true }), true, qwerty)).toBe(true);
    expect(isCommentShortcut(ev({ key: "…", code: "Semicolon", metaKey: true, altKey: true }), true, qwerty)).toBe(false);
  });

  it("falls back to the physical KeyM when the layout can't be read or doesn't name the key", () => {
    expect(isCommentShortcut(ev({ key: "µ", code: "KeyM", metaKey: true, altKey: true }), true, null)).toBe(true);
    expect(isCommentShortcut(ev({ key: "µ", code: "KeyM", metaKey: true, altKey: true }), true, new Map())).toBe(true);
    expect(isCommentShortcut(ev({ key: "µ", code: "Semicolon", metaKey: true, altKey: true }), true, null)).toBe(false);
  });

  it("the layout never loosens the modifiers", () => {
    expect(isCommentShortcut(ev({ key: "µ", code: "Semicolon", ctrlKey: true, altKey: true }), true, azerty)).toBe(false);
    expect(
      isCommentShortcut(ev({ key: "µ", code: "Semicolon", metaKey: true, altKey: true, shiftKey: true }), true, azerty),
    ).toBe(false);
  });

  it("refreshKeyboardLayout caches navigator.keyboard.getLayoutMap() for the default argument", async () => {
    expect(currentKeyboardLayout()).toBeNull();
    const keyboard = { getLayoutMap: () => Promise.resolve(azerty) };
    await refreshKeyboardLayout({ keyboard });
    expect(currentKeyboardLayout()).toBe(azerty);
    // No explicit layout: the cached AZERTY map decides.
    expect(isCommentShortcut(ev({ key: "µ", code: "Semicolon", metaKey: true, altKey: true }), true)).toBe(true);
    expect(isCommentShortcut(ev({ key: "∞", code: "KeyM", metaKey: true, altKey: true }), true)).toBe(false);
  });

  it("refreshKeyboardLayout is a no-op where the API is missing or rejects", async () => {
    await refreshKeyboardLayout({});
    await refreshKeyboardLayout(undefined);
    await refreshKeyboardLayout({ keyboard: { getLayoutMap: () => Promise.reject(new Error("SecurityError")) } });
    await refreshKeyboardLayout({
      keyboard: {
        getLayoutMap: () => {
          throw new Error("not allowed");
        },
      },
    });
    expect(currentKeyboardLayout()).toBeNull();
    expect(isCommentShortcut(ev({ key: "µ", code: "KeyM", metaKey: true, altKey: true }), true)).toBe(true);
  });
});

describe("commentShortcutLabel / commentShortcutAria", () => {
  it("reads per platform", () => {
    expect(commentShortcutLabel(true)).toBe("⌘⌥M");
    expect(commentShortcutLabel(false)).toBe("Ctrl+Alt+M");
    expect(commentShortcutAria(commentShortcutLabel(true))).toBe("Meta+Alt+M");
    expect(commentShortcutAria(commentShortcutLabel(false))).toBe("Control+Alt+M");
  });
});
