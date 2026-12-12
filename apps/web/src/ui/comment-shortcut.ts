// Issue #605 part 3: the keyboard way to Comment on a selection.
//
// ⌘⌥M on a Mac, Ctrl+Alt+M elsewhere — the chord Google Docs and Word already
// taught people. It lives here rather than in document-commands.ts on purpose:
// `matchesShortcut` rejects Alt outright (⌥ combinations type characters on a
// Mac keyboard, so no palette command may use one), and that rule stays. This
// one chord is admitted by an exact check instead:
//
//   • Mac: ⌥ turns `ev.key` into "µ", so `ev.key` can't name the letter. The
//     layout's own letter for the pressed key does: where the browser exposes
//     it (`navigator.keyboard.getLayoutMap()`, cached by
//     `refreshKeyboardLayout`), the chord is whichever physical key the layout
//     labels "m". On a French AZERTY Mac that key reports `code` "Semicolon",
//     and "KeyM" is the "," key — matching the code alone left the advertised
//     ⌘⌥M dead and made ⌘⌥, comment instead. Only where the layout can't be
//     read (Safari, Firefox, before the first read resolves) does the physical
//     `ev.code === "KeyM"` decide. With ⌘ held, ⌥M types nothing, so nothing
//     is hijacked.
//   • Elsewhere: Ctrl+Alt is also AltGr on many layouts, where it types a
//     character (Polish AltGr+M, for one). Matching on `ev.key === "m"` means
//     a layout whose AltGr+M produces a character keeps its character.
//
// Every other modifier must be up; Shift in particular, so ⌘⇧M (view source)
// and Ctrl+Alt+Shift+M stay someone else's.

export interface CommentShortcutEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** What `navigator.keyboard.getLayoutMap()` resolves to: physical `code` →
 *  the character that key's cap carries on the active layout. */
export interface KeyboardLayoutLookup {
  get(code: string): string | undefined;
}

interface KeyboardLayoutSource {
  keyboard?: { getLayoutMap?: () => Promise<KeyboardLayoutLookup> };
}

let cachedLayout: KeyboardLayoutLookup | null = null;

/** The last layout map read, or null where the browser exposes none. */
export function currentKeyboardLayout(): KeyboardLayoutLookup | null {
  return cachedLayout;
}

/** Read the active keyboard layout into the cache `isCommentShortcut`
 *  consults. Asynchronous and best-effort: where the API is missing or refuses
 *  (Safari, Firefox, an insecure context) the cache keeps what it had and the
 *  chord falls back to the physical key. Call it early (mount) and again when
 *  the layout may have changed (window focus). */
export function refreshKeyboardLayout(
  source: KeyboardLayoutSource | undefined = typeof navigator === "undefined"
    ? undefined
    : (navigator as unknown as KeyboardLayoutSource),
): Promise<void> {
  const getLayoutMap = source?.keyboard?.getLayoutMap;
  if (typeof getLayoutMap !== "function") return Promise.resolve();
  let pending: Promise<KeyboardLayoutLookup>;
  try {
    pending = getLayoutMap.call(source?.keyboard);
  } catch {
    return Promise.resolve();
  }
  return Promise.resolve(pending).then(
    (map) => {
      if (map !== null && typeof map === "object" && typeof map.get === "function") cachedLayout = map;
    },
    () => undefined,
  );
}

/** Test seam: forget the cached layout. */
export function resetKeyboardLayoutForTest(): void {
  cachedLayout = null;
}

export function isCommentShortcut(
  ev: CommentShortcutEvent,
  isMac: boolean,
  layout: KeyboardLayoutLookup | null = cachedLayout,
): boolean {
  if (ev.shiftKey || !ev.altKey) return false;
  if (isMac) {
    if (!ev.metaKey || ev.ctrlKey) return false;
    const letter = ev.code !== undefined && layout !== null ? layout.get(ev.code) : undefined;
    // The layout names this key: it is the chord exactly when its cap is M.
    if (letter !== undefined) return letter.toLowerCase() === "m";
    return ev.code === "KeyM";
  }
  return ev.ctrlKey && !ev.metaKey && ev.key.toLowerCase() === "m";
}

/** The chord as people read it — in the button tooltip and the empty
 *  Comments panel. */
export function commentShortcutLabel(isMac: boolean): string {
  return isMac ? "⌘⌥M" : "Ctrl+Alt+M";
}

/** The chord in `aria-keyshortcuts` syntax, for a label `commentShortcutLabel`
 *  produced (components receive the label alone). */
export function commentShortcutAria(label: string): string {
  return label === commentShortcutLabel(true) ? "Meta+Alt+M" : "Control+Alt+M";
}
