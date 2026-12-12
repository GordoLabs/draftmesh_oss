// The document's verbs, named once (epic #406, Phase 0+1).
//
// The phase demotes controls out of the header: Export, the agent handoff,
// "View markdown source", "Ask for sign-off", version history. Demoting only
// works if the demoted verb LANDS somewhere, so every one of them becomes a
// `DocumentCommand` here — the overflow menu renders them, the command palette
// registers them, and a keyboard shortcut reaches them. One list, three
// surfaces, so a verb cannot exist in a menu and be missing from ⌘K.
//
// The commands a document offers are GATED: the registration carries only the
// ones the viewer can actually run right now, because a palette full of
// entries that explain why they are disabled is the clutter this phase is
// removing. The gate lives with the header (it has the capability and the
// document state); this module only fixes the vocabulary.

/** Every verb the document surface can offer. A new one is added here first —
 *  the id is what the overflow, the palette and the shortcut table agree on. */
export type DocumentCommandId =
  | "toggle-inspector"
  | "mode-view"
  | "mode-suggest"
  | "mode-edit"
  | "view-source"
  | "export-docx"
  | "export-pdf"
  | "ask-signoff"
  | "copy-handoff"
  | "version-history"
  | "connect-agent"
  | "copy-link"
  | "review";

export interface DocumentCommand {
  id: DocumentCommandId;
  label: string;
  /** In the `Mod+Shift+M` notation of `DOCUMENT_SHORTCUTS`; absent when the
   *  verb has no key. Carried on the command so a menu row and the palette
   *  print the same hint from the same source. */
  shortcut?: string;
  run: () => void;
}

/** What the header hands the shell: the document these commands belong to, and
 *  the gated set. The shell drops the whole registration on `null`. */
export interface DocumentCommandRegistration {
  ws: string;
  path: string;
  /** The document's display title, for the palette's section heading. */
  title: string;
  commands: readonly DocumentCommand[];
}

/**
 * The keys. `Mod` is ⌘ on a Mac and Ctrl elsewhere — one spelling, so a
 * shortcut is declared once and renders and matches correctly on both.
 *
 * Only the verbs that earn a key have one: the inspector, the three modes, the
 * source view (⌘⇧M, an owner decision) and Copy link. Everything else is a
 * menu row and a palette entry, which is the point of having a palette.
 *
 * The inspector's key is the BACKSLASH — written `"Mod+\\"` because a
 * backslash escapes in a TS string literal; the value is `Mod+\`.
 */
export const DOCUMENT_SHORTCUTS: Partial<Record<DocumentCommandId, string>> = {
  "toggle-inspector": "Mod+\\",
  "mode-view": "Mod+1",
  "mode-suggest": "Mod+2",
  "mode-edit": "Mod+3",
  "view-source": "Mod+Shift+M",
  "copy-link": "Mod+Shift+C",
};

/**
 * Is the host a Mac? Sniffed, because there is no other way to know which
 * physical key `Mod` means, and guarded for a non-browser host (this module is
 * imported by node-environment tests).
 *
 * `navigator.platform` is deprecated but still the most reliable of the two on
 * every browser this app supports; the user-agent is the fallback.
 */
export function detectMac(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const hint =
    nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent ?? "";
  return /mac|iphone|ipad|ipod/i.test(hint);
}

interface ParsedShortcut {
  mod: boolean;
  shift: boolean;
  key: string;
}

/** `"Mod+Shift+M"` → `{mod, shift, key}`. The LAST `+`-separated token is the
 *  key, so `Mod+\` parses as expected — the backslash is not a separator. */
function parseShortcut(shortcut: string): ParsedShortcut {
  const parts = shortcut.split("+");
  const key = parts.length > 0 ? (parts[parts.length - 1] as string) : "";
  const mods = parts.slice(0, -1);
  return { mod: mods.includes("Mod"), shift: mods.includes("Shift"), key };
}

/**
 * Does this keydown fire this shortcut?
 *
 * Every modifier is matched EXACTLY, in both directions. The opposite platform
 * modifier must be false — on a Mac, Ctrl+1 is not ⌘1, and a loose check makes
 * one shortcut answer to two chords. Alt must be false throughout: no command
 * here uses it, and ⌥ combinations produce different characters on a Mac
 * keyboard, so admitting them would fire a verb the user was typing an accent
 * for.
 *
 * The key compare is case-insensitive because `ev.key` for a shifted letter is
 * the uppercase character.
 */
export function matchesShortcut(
  ev: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  shortcut: string,
  isMac: boolean = detectMac()
): boolean {
  const want = parseShortcut(shortcut);
  if (want.key === "") return false;
  if (ev.altKey) return false;
  const modPressed = isMac ? ev.metaKey : ev.ctrlKey;
  const otherPressed = isMac ? ev.ctrlKey : ev.metaKey;
  if (otherPressed) return false;
  if (want.mod !== modPressed) return false;
  if (want.shift !== ev.shiftKey) return false;
  return ev.key.toLowerCase() === want.key.toLowerCase();
}

/**
 * The hint a menu row or a palette entry prints: `⌘⇧M` on a Mac,
 * `Ctrl+Shift+M` elsewhere.
 *
 * Mac order is Mod then Shift then the key — what the boards print (`⌘⇧M`) —
 * and the key is upper-cased, which leaves a digit and a backslash untouched.
 */
export function formatShortcut(shortcut: string, isMac: boolean = detectMac()): string {
  const parsed = parseShortcut(shortcut);
  if (parsed.key === "") return "";
  const key = parsed.key.toUpperCase();
  if (isMac) {
    return `${parsed.mod ? "⌘" : ""}${parsed.shift ? "⇧" : ""}${key}`;
  }
  const parts: string[] = [];
  if (parsed.mod) parts.push("Ctrl");
  if (parsed.shift) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}
