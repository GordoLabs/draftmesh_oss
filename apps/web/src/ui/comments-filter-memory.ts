// Which Comments filter this reader last chose, per document, for this session
// (epic #406, Phase 0+1).
//
// A plain module-level Map for the same reason `doc-mode-memory` is one: the
// choice is a working preference, not a setting. It must survive the panel
// being arbitrated closed and the document being reopened within the session,
// and it must NOT survive a reload — a remembered "Mine" over a document whose
// only thread you started has since been answered would open onto an empty
// list, and the clamp that saves us from that runs off counts the reader
// cannot see until the panel is already open.
//
// The stored value is the reader's CHOICE, never the effective filter. The
// panel derives the effective one from the choice plus the live counts (the
// board's `clampFilter`), so a stored "questions" on a document whose last
// question was just answered falls back to "open" for that render without
// forgetting what the reader picked — reopen a document that still has
// questions and the choice is still theirs.

import type { ThreadFilter } from "./comments-filters";

const rememberedFilters = new Map<string, ThreadFilter>();

// NUL-free but unambiguous: a space separator, exactly as doc-mode-memory
// keys its own map, so a path containing ":" can never collide with a
// different ws/path pair.
function memoryKey(ws: string, path: string): string {
  return `${ws} ${path}`;
}

export function getRememberedThreadFilter(ws: string, path: string): ThreadFilter | undefined {
  return rememberedFilters.get(memoryKey(ws, path));
}

export function rememberThreadFilter(ws: string, path: string, filter: ThreadFilter): void {
  rememberedFilters.set(memoryKey(ws, path), filter);
}

/** Test-only reset — the Map is module state shared by every suite in a file. */
export function resetThreadFilters(): void {
  rememberedFilters.clear();
}
