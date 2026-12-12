// The shell's document-level keyboard dispatch (epic #406).
//
// Two families of key reach this one function:
//
//   - the OPEN DOCUMENT's own verbs, which arrive as a
//     `DocumentCommandRegistration` the header publishes. The shell knows
//     nothing about what they do — it only knows that a registered command
//     carrying a shortcut should run when that shortcut is pressed. That is
//     the whole point of the registration: the header gates the verbs, and the
//     keyboard, the overflow menu and the palette all reach the same gated
//     list (see `document-commands.ts`).
//   - the SHELL's own two, which no document owns: New document and Switch
//     workspace.
//
// Pure, and exported, because the alternative is an untestable closure inside
// a 2900-line component: the DOM facts (is another modal open?) are passed in
// as a boolean, and the caller does the `preventDefault` when this returns
// true. It never reads `document` or `window` itself.
//
// Document commands are matched BEFORE the shell's own. A document's verbs are
// the more specific claim on a key, and today's two sets do not collide
// (`DOCUMENT_SHORTCUTS` has no `Mod+N` / `Mod+Shift+O`) — the ordering is here
// so that a future collision resolves toward what the user is looking at
// rather than at random.

import {
  matchesShortcut,
  type DocumentCommandRegistration,
} from "./document-commands";

export type ShellShortcutId = "new-document" | "switch-workspace" | "nav-back" | "nav-forward";

/**
 * The shell's own keys, in `document-commands.ts`'s `Mod+` notation so one
 * matcher serves both families.
 */
export const SHELL_SHORTCUTS: Record<ShellShortcutId, string> = {
  "new-document": "Mod+N",
  "switch-workspace": "Mod+Shift+O",
  // Issue #883 Part B: the navigation trail. NOT `Mod+`-chorded — Alt alone —
  // so they are matched by `matchesNavShortcut`, never `matchesShortcut`
  // (which refuses any Alt chord). On macOS Option+Arrow is word movement in
  // a text field, which is why these yield whenever an editable has focus.
  "nav-back": "Alt+ArrowLeft",
  "nav-forward": "Alt+ArrowRight",
};

/** What the shell can do in response. Absent = that key does nothing (there is
 *  no workspace to create a document in, say), never a no-op that still
 *  swallows the browser's own binding. */
export interface ShellShortcutHandlers {
  newDocument?: () => void;
  switchWorkspace?: () => void;
  /** Issue #883: present only while the trail can move back — absent, Alt+←
   *  keeps the browser's own meaning. */
  navBack?: () => void;
  /** Issue #883: present only while there is something to go forward to. */
  navForward?: () => void;
}

/** The fields of a KeyboardEvent this dispatch reads — nothing more, so a test
 *  can pass an object literal. */
export interface ShortcutKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export interface ShellShortcutContext {
  /** The open document's gated verbs, or null when no document is open. */
  registration: DocumentCommandRegistration | null;
  handlers: ShellShortcutHandlers;
  /**
   * A modal OTHER than the palette is open.
   *
   * True suppresses everything. A dialog owns the keyboard while it is up —
   * running "New document" from behind an open unregister confirmation would
   * act on a shell the user cannot see, and the `preventDefault` that comes
   * with it would steal the key from the dialog's own handling.
   */
  blocked: boolean;
  /**
   * Issue #883: focus is in an editable (input, textarea, select, or a
   * contenteditable — the CM6 and ProseMirror surfaces). True leaves the
   * Alt+Arrow trail keys to the field (word movement on macOS). Optional so the
   * Mod-chorded callers that predate it need not pass it; absent reads false.
   */
  editableFocused?: boolean;
}

/** Alt (and only Alt) plus exactly the named key — the trail's notation. */
function matchesNavShortcut(ev: ShortcutKeyEvent, shortcut: string): boolean {
  const key = shortcut.startsWith("Alt+") ? shortcut.slice(4) : "";
  if (key === "") return false;
  if (!ev.altKey || ev.metaKey || ev.ctrlKey || ev.shiftKey) return false;
  return ev.key === key;
}

/**
 * Run whatever this keydown means, and report whether anything ran.
 *
 * `true` is the caller's signal to `preventDefault()`. `false` means the key
 * was not ours and must keep whatever meaning the browser gives it — which is
 * why every shortcut here carries `Mod` or `Alt`: plain typing can never reach
 * this and come back `true`.
 */
export function dispatchShellShortcut(
  ev: ShortcutKeyEvent,
  ctx: ShellShortcutContext,
  isMac?: boolean
): boolean {
  if (ctx.blocked) return false;

  // Issue #883: the trail keys, before the Mod gate below (they carry Alt, not
  // Mod). Handled — and so preventDefault-ed by the caller — only when the
  // handler is present and no editable has focus.
  if (ev.altKey && !(ev.metaKey || ev.ctrlKey)) {
    if (ctx.editableFocused === true) return false;
    const navRuns: { id: ShellShortcutId; run: (() => void) | undefined }[] = [
      { id: "nav-back", run: ctx.handlers.navBack },
      { id: "nav-forward", run: ctx.handlers.navForward },
    ];
    for (const { id, run } of navRuns) {
      if (run === undefined) continue;
      if (matchesNavShortcut(ev, SHELL_SHORTCUTS[id])) {
        run();
        return true;
      }
    }
    return false;
  }

  // A bare modifier press (`ev.key === "Meta"`) is not a shortcut; matches-
  // Shortcut would reject it anyway, but leaving early keeps the hot path
  // honest about how often this runs — every keystroke in the app.
  if (!(ev.metaKey || ev.ctrlKey)) return false;

  for (const command of ctx.registration?.commands ?? []) {
    const shortcut = command.shortcut;
    if (shortcut === undefined) continue;
    if (isMac === undefined ? matchesShortcut(ev, shortcut) : matchesShortcut(ev, shortcut, isMac)) {
      command.run();
      return true;
    }
  }

  const shellRuns: { id: ShellShortcutId; run: (() => void) | undefined }[] = [
    { id: "new-document", run: ctx.handlers.newDocument },
    { id: "switch-workspace", run: ctx.handlers.switchWorkspace },
  ];
  for (const { id, run } of shellRuns) {
    if (run === undefined) continue;
    const shortcut = SHELL_SHORTCUTS[id];
    if (isMac === undefined ? matchesShortcut(ev, shortcut) : matchesShortcut(ev, shortcut, isMac)) {
      run();
      return true;
    }
  }
  return false;
}
