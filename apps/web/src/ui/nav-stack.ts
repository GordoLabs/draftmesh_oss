// Issue #883 Part B (spec `specs/autodetect-links-design.md`, D6/D7): the
// desktop shell's navigation trail.
//
// `back[back.length - 1]` is the CURRENT document; everything below it is the
// Back trail. `forward` holds what Back (or a trail jump) stepped off, nearest
// first — `forward[0]` is what Forward reopens. A new open pushes onto `back`
// and clears `forward`, exactly as a browser's history does.
//
// History stays `replaceState`-only (D7): this stack is the app's one
// navigator, never mirrored into `pushState`/`popstate`.
//
// Pure — every function returns a fresh state, or the SAME state object when
// nothing changes, so callers can compare by identity.

export type NavEntry = { ws: string; path: string };

export type NavState = {
  /** Oldest first; the last entry is the current document. */
  back: NavEntry[];
  /** Nearest first: `forward[0]` is what Forward reopens. */
  forward: NavEntry[];
};

/** The bound on the Back trail (D6): oldest entries drop past this. */
export const NAV_STACK_MAX = 50;

/** The trail menu's default length (spec Part B item 4). */
export const NAV_TRAIL_MAX = 10;

function sameEntry(a: NavEntry | undefined, b: NavEntry): boolean {
  return a !== undefined && a.ws === b.ws && a.path === b.path;
}

/** A fresh stack: one root entry, or nothing open at all. Used when the
 *  workspace changes and for a boot deep link — never for an ordinary open. */
export function navReset(entry: NavEntry | null): NavState {
  return { back: entry === null ? [] : [entry], forward: [] };
}

/** Every document open pushes (D6). Re-opening the current document is a no-op
 *  (same state returned); otherwise Forward is cleared and the trail is capped
 *  at NAV_STACK_MAX, dropping the oldest. */
export function navPushEntry(state: NavState, entry: NavEntry): NavState {
  if (sameEntry(state.back[state.back.length - 1], entry)) return state;
  const back = [...state.back, entry];
  return {
    back: back.length > NAV_STACK_MAX ? back.slice(back.length - NAV_STACK_MAX) : back,
    forward: [],
  };
}

/** Back: the current entry moves onto Forward. No-op with nothing behind it. */
export function navGoBack(state: NavState): NavState {
  if (state.back.length < 2) return state;
  const current = state.back[state.back.length - 1]!;
  return { back: state.back.slice(0, -1), forward: [current, ...state.forward] };
}

/** Forward: the nearest forward entry becomes current. No-op when empty. */
export function navGoForward(state: NavState): NavState {
  const [next, ...rest] = state.forward;
  if (next === undefined) return state;
  return { back: [...state.back, next], forward: rest };
}

/**
 * Trail jump: `back[index]` becomes current; every entry above it moves onto
 * Forward, nearest first — so Forward then walks back up the trail in order.
 * `index` is an index into `back` (what `navTrail` reports), not a trail
 * position. Out of range, or already current, is a no-op.
 */
export function navJumpTo(state: NavState, index: number): NavState {
  if (!Number.isInteger(index) || index < 0 || index >= state.back.length - 1) return state;
  const above = state.back.slice(index + 1);
  return { back: state.back.slice(0, index + 1), forward: [...above, ...state.forward] };
}

/** Replace the current entry in place (issue #602's "Open <new name>": Back
 *  must never return to the dead path). With nothing open, it becomes the root. */
export function navReplaceCurrent(state: NavState, entry: NavEntry): NavState {
  if (state.back.length === 0) return { back: [entry], forward: state.forward };
  return { back: [...state.back.slice(0, -1), entry], forward: state.forward };
}

/** Issue #1734: a document was renamed. Every Back and Forward entry naming
 *  the old path now names the new one, so no step of the trail lands on the
 *  dead path. The same state is returned when no entry named it. */
export function navRenamePath(state: NavState, ws: string, from: string, to: string): NavState {
  let changed = false;
  const map = (e: NavEntry): NavEntry => {
    if (e.ws !== ws || e.path !== from) return e;
    changed = true;
    return { ws, path: to };
  };
  const back = state.back.map(map);
  const forward = state.forward.map(map);
  return changed ? { back, forward } : state;
}

export function navCurrent(state: NavState): NavEntry | null {
  return state.back[state.back.length - 1] ?? null;
}

export function navCanGoBack(state: NavState): boolean {
  return state.back.length > 1;
}

export function navCanGoForward(state: NavState): boolean {
  return state.forward.length > 0;
}

/** One trail-menu row: the entry plus its index in `back` (pass that to
 *  `navJumpTo` unchanged). */
export type NavTrailItem = { entry: NavEntry; index: number };

/** The earlier entries, newest first, excluding the current one. */
export function navTrail(state: NavState, max: number = NAV_TRAIL_MAX): NavTrailItem[] {
  const items: NavTrailItem[] = [];
  for (let i = state.back.length - 2; i >= 0 && items.length < max; i--) {
    items.push({ entry: state.back[i]!, index: i });
  }
  return items;
}
