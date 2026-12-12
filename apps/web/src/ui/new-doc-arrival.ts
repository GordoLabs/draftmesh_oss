// storage#90: a one-shot "this document was just created here" signal,
// handed from the create flow (connection-screens.tsx) to the surface that
// mounts it (document-view.tsx), so the user's next keystroke goes into the
// document they just asked for instead of nowhere.
//
// The same side-channel shape as doc-mode-memory.ts, and for the same reason:
// the consumer is a deep, single mount site, and threading a prop through
// ProtectedShell for a signal that is read once and discarded buys nothing.
// It differs from mode memory in being CONSUMED — a create focuses the
// editor exactly once, never again on a later re-open of the same path.
//
// Module-level, never persisted: a reload has no created document to focus.

export type NewDocFocus = "body" | "title";
const newlyCreated = new Map<string, NewDocFocus>();

// NUL separator, matching doc-mode-memory: a workspace id or path containing
// ":" can never collide with a different ws/path pair.
function key(ws: string, path: string): string {
  return `${ws}\0${path}`;
}

/** Record that `path` in `ws` was just created by this session. */
export function markNewlyCreated(ws: string, path: string, focus: NewDocFocus = "body"): void {
  newlyCreated.set(key(ws, path), focus);
}

/** True exactly once per `markNewlyCreated`, for the matching ws/path. */
export function consumeNewlyCreated(ws: string, path: string): boolean {
  return newlyCreated.delete(key(ws, path));
}

export function consumeNewDocFocus(ws: string, path: string): NewDocFocus | null {
  const target = newlyCreated.get(key(ws, path)) ?? null;
  newlyCreated.delete(key(ws, path));
  return target;
}
