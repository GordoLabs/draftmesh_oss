// Issue #602 — the open document is GONE: its read answered `not_found`.
//
// On the local host that is what renaming, moving or deleting the open `.md`
// on disk looks like from the web client: the daemon sends a
// `workspace.file.changed` for the old path, the silent refresh re-reads it,
// and the read 404s. The same state arrives from a boot `?doc=` link to a file
// that no longer exists. Rendering the bare envelope ("Not found") with no way
// out was the bug; the shell now shows a dedicated state, drops the dead
// `?doc=` from the address, and — when the Files tree's re-list shows exactly
// one new path — offers to open it as the likely new name.
//
// Pure on purpose: the shell's selector, its address-sync effect and
// DocumentView's render switch all read the same predicate, so none of them
// can disagree about whether the open document is gone.

import type { DocReadState } from "./doc-read-store";
import type { ListFailure } from "./list-failure";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { WorkspacesState } from "./workspaces-store";

/**
 * Is this read failure "the document is not there"? Keyed on the envelope
 * CODE only — never on `retryable`: a non-retryable code that is not
 * `not_found` (forbidden, a bad request) is a different story and keeps the
 * existing error view.
 */
export function isDocGoneFailure(failure: ListFailure): boolean {
  return failure.kind === "envelope" && failure.envelope.code === "not_found";
}

/**
 * Is the doc-read state a gone failure FOR this document? The store can hold a
 * failure for a document the shell no longer shows (it is not reset when the
 * user goes Home), so the match on ws + path is what makes it about the open
 * one.
 */
export function isOpenDocGone(
  state: DocReadState,
  doc: { ws: string; path: string } | null
): boolean {
  if (doc === null) return false;
  if (state.status !== "failed") return false;
  if (state.ws !== doc.ws || state.path !== doc.path) return false;
  return isDocGoneFailure(state.failure);
}

/**
 * Where the read of the open document stands, for the shell's gone decision:
 * `in_flight` (a read of it is loading), `not_found` (its read answered
 * not_found), or `other` (loaded, a different failure, or the store is about
 * some other document).
 */
export type OpenDocReadPhase = "in_flight" | "not_found" | "other";

export function openDocReadPhase(
  state: DocReadState,
  doc: { ws: string; path: string } | null
): OpenDocReadPhase {
  if (doc === null) return "other";
  if (state.status === "loading" && state.ws === doc.ws && state.path === doc.path) return "in_flight";
  return isOpenDocGone(state, doc) ? "not_found" : "other";
}

/**
 * The `availability` of `ws`'s row in the workspace list, or null when the
 * list is not loaded or holds no such row (the grant-fallback view).
 */
export function workspaceAvailabilityOf(
  state: WorkspacesState,
  ws: string | null
): WorkspaceSummary["availability"] | null {
  if (ws === null || state.status !== "loaded") return null;
  return state.workspaces.find((w) => w.ws === ws)?.availability ?? null;
}

/**
 * Review round 2 (F1): THE gone decision — the one value the shell's address
 * sync and DocumentView's render both read. A not_found only means "moved or
 * deleted" once the document's workspace row is `available`: the local daemon
 * answers not_found for every read in a workspace that is registered but not
 * yet attached, so a 404 while the row is `attaching` (or `unavailable`, or
 * not listed at all) is not evidence the file is gone. `heldForReread` is the
 * shell's mark that this document was read while its row was not available;
 * until the re-read that follows the row turning available settles, the stale
 * 404 must not read as gone (else the view flashes and `?doc=` is dropped).
 */
export function isDocGoneOutcome(input: {
  readPhase: OpenDocReadPhase;
  availability: WorkspaceSummary["availability"] | null;
  heldForReread: boolean;
}): boolean {
  return input.readPhase === "not_found" && input.availability === "available" && !input.heldForReread;
}

/**
 * The likely new name of a document that disappeared from `current`: the ONE
 * path `current` lists that `baseline` did not. Null unless `baseline` held
 * `gonePath` and `current` no longer does, and exactly one path was added —
 * zero is a delete, two or more is ambiguous, and guessing would open the
 * wrong document.
 */
export function inferMovedPath(
  baseline: ReadonlySet<string>,
  current: ReadonlySet<string>,
  gonePath: string
): string | null {
  if (!baseline.has(gonePath) || current.has(gonePath)) return null;
  let added: string | null = null;
  for (const path of current) {
    if (baseline.has(path)) continue;
    if (added !== null) return null;
    added = path;
  }
  return added;
}
