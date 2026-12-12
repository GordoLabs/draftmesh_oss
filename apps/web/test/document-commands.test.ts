// @vitest-environment jsdom
//
// Epic #406 Phase 0+1: the document's verb vocabulary and its keys. jsdom so
// the platform sniff has a `navigator` to look at — the default argument is
// part of the contract, not an implementation detail.
import { describe, expect, it } from "vitest";
import {
  DOCUMENT_SHORTCUTS,
  formatShortcut,
  matchesShortcut,
  type DocumentCommand,
  type DocumentCommandRegistration,
} from "../src/ui/document-commands";

/** A keydown, with every modifier false unless named. */
function key(
  k: string,
  mods?: { meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean }
): { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean } {
  return {
    key: k,
    metaKey: mods?.meta === true,
    ctrlKey: mods?.ctrl === true,
    shiftKey: mods?.shift === true,
    altKey: mods?.alt === true,
  };
}

describe("DOCUMENT_SHORTCUTS", () => {
  it("binds the inspector to the backslash and the source view to Mod+Shift+M", () => {
    expect(DOCUMENT_SHORTCUTS["toggle-inspector"]).toBe("Mod+\\");
    expect(DOCUMENT_SHORTCUTS["view-source"]).toBe("Mod+Shift+M");
    expect(DOCUMENT_SHORTCUTS["mode-view"]).toBe("Mod+1");
    expect(DOCUMENT_SHORTCUTS["copy-link"]).toBe("Mod+Shift+C");
  });

  it("gives the demoted verbs no key — they live in the overflow and ⌘K", () => {
    expect(DOCUMENT_SHORTCUTS["export-pdf"]).toBeUndefined();
    expect(DOCUMENT_SHORTCUTS["ask-signoff"]).toBeUndefined();
    expect(DOCUMENT_SHORTCUTS["copy-handoff"]).toBeUndefined();
  });
});

describe("matchesShortcut", () => {
  it("reads Mod as ⌘ on a Mac and Ctrl elsewhere", () => {
    expect(matchesShortcut(key("1", { meta: true }), "Mod+1", true)).toBe(true);
    expect(matchesShortcut(key("1", { ctrl: true }), "Mod+1", true)).toBe(false);
    expect(matchesShortcut(key("1", { ctrl: true }), "Mod+1", false)).toBe(true);
    expect(matchesShortcut(key("1", { meta: true }), "Mod+1", false)).toBe(false);
  });

  it("requires Shift to match exactly, in both directions", () => {
    expect(matchesShortcut(key("M", { meta: true, shift: true }), "Mod+Shift+M", true)).toBe(true);
    expect(matchesShortcut(key("m", { meta: true }), "Mod+Shift+M", true)).toBe(false);
    expect(matchesShortcut(key("1", { meta: true, shift: true }), "Mod+1", true)).toBe(false);
  });

  it("never fires with Alt held — ⌥ produces other characters", () => {
    expect(matchesShortcut(key("1", { meta: true, alt: true }), "Mod+1", true)).toBe(false);
    expect(
      matchesShortcut(key("M", { meta: true, shift: true, alt: true }), "Mod+Shift+M", true)
    ).toBe(false);
  });

  it("matches the backslash key", () => {
    expect(matchesShortcut(key("\\", { meta: true }), "Mod+\\", true)).toBe(true);
    expect(matchesShortcut(key("\\", { ctrl: true }), "Mod+\\", false)).toBe(true);
    expect(matchesShortcut(key("\\"), "Mod+\\", true)).toBe(false);
  });

  it("compares the key case-insensitively — a shifted letter arrives uppercase", () => {
    expect(matchesShortcut(key("C", { meta: true, shift: true }), "Mod+Shift+C", true)).toBe(true);
    expect(matchesShortcut(key("c", { meta: true, shift: true }), "Mod+Shift+C", true)).toBe(true);
  });

  it("defaults the platform from the host, which jsdom reports as non-Mac", () => {
    expect(matchesShortcut(key("1", { ctrl: true }), "Mod+1")).toBe(true);
    expect(matchesShortcut(key("1", { meta: true }), "Mod+1")).toBe(false);
  });
});

describe("formatShortcut", () => {
  it("prints the Mac glyphs in the boards' order", () => {
    expect(formatShortcut("Mod+Shift+M", true)).toBe("⌘⇧M");
    expect(formatShortcut("Mod+1", true)).toBe("⌘1");
    expect(formatShortcut("Mod+\\", true)).toBe("⌘\\");
  });

  it("spells the chord out elsewhere", () => {
    expect(formatShortcut("Mod+Shift+M", false)).toBe("Ctrl+Shift+M");
    expect(formatShortcut("Mod+1", false)).toBe("Ctrl+1");
    expect(formatShortcut("Mod+\\", false)).toBe("Ctrl+\\");
  });
});

describe("the registration shape", () => {
  it("carries the document it belongs to alongside its gated commands", () => {
    const run = (): void => {};
    const commands: DocumentCommand[] = [
      { id: "view-source", label: "View markdown source", shortcut: "Mod+Shift+M", run },
      { id: "ask-signoff", label: "Ask for sign-off", run },
    ];
    const reg: DocumentCommandRegistration = {
      ws: "01HXXXXXXXXXXXXXXXXXXXXXXA",
      path: "plans/x.md",
      title: "UI simplification",
      commands,
    };
    expect(reg.commands.map((c) => c.id)).toEqual(["view-source", "ask-signoff"]);
    expect(formatShortcut(reg.commands[0]?.shortcut ?? "", true)).toBe("⌘⇧M");
  });
});
