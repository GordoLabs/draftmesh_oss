// Selection → comment-op bridge for WEB-006 (Task 2.2).
//
// SPIKE-ER-01 found sub-phrase commenting works reliably via the CM-native
// path (caret/selection inside a source block) — that is PRIMARY. The DOM-
// selection fallback (`domSelectionToAnchor`) remains for selections made
// inside rendered markup (e.g. an island's table cell) where CM's
// own selection state doesn't reflect the user's intent; it is best-effort.
//
// #1462 U6.3: only the CodeMirror-bound helpers stay here. The surface-neutral
// anchor and marker-op helpers (anchorFromBlockRange, tableSafeCommentAnchor,
// anchorStillValid, submitComment/Suggestion/Accept/Reject) live in
// anchor-hints.ts.

import type { EditorView } from "@codemirror/view";
import { Transaction } from "@codemirror/state";
import { domSelectionToAnchor, type AnchorHint } from "../workspaces/selection-anchor";

/**
 * Derive an {@link AnchorHint} from the current selection.
 *
 * PRIMARY: when `view` has a non-empty selection and the editor has focus, the
 * CM selection is authoritative — `docSource.slice(from, to)` is exactly the
 * raw source span the daemon should splice the marker before.
 *
 * FALLBACK: otherwise, fall back to `domSelectionToAnchor(window.getSelection(),
 * docSource)` for a selection made inside a rendered widget (best-effort).
 *
 * Returns `null` when neither path yields an anchor.
 */
export function anchorFromCurrentSelection(
  view: EditorView | null,
  docSource: string
): AnchorHint | null {
  if (view) {
    const { from, to } = view.state.selection.main;
    if (from !== to && view.hasFocus) {
      return { quote: docSource.slice(from, to), spliceByteOffset: from };
    }
  }
  const res = domSelectionToAnchor(typeof window !== "undefined" ? window.getSelection() : null, docSource);
  return res.ok ? res.hint : null;
}


/**
 * Review iteration 1 (marker-byte divergence fix — was: "local splice"
 * helpers `spliceLocalMarker`/`spliceUpdatedMarker`, Task 2.3/3.1).
 *
 * REMOVED: the client used to fabricate its own marker bytes (a client-
 * generated id, the raw pre-request selection offset, no author/timestamp)
 * and splice them directly into the CM buffer on a successful add/reply/
 * resolve. The daemon is the ONLY authority for the final bytes — `addMarker`/
 * `patchMarker` (apps/daemon/src/docs/markers.ts) re-anchor by quote, escape
 * markdown structural zones (code fences/list prefixes/tables), and force the
 * marker onto its own line, none of which the client reproduced. The client
 * has no access to that relocation logic (and must not reimplement it — the
 * own-line/structural-safety normalization isn't part of the shared
 * `@draftmesh/contracts` package), so the client CANNOT construct
 * byte-correct marker bytes itself. Every mid-paragraph/table/code-fence
 * comment diverged from the daemon's actual placement, and the next autosave
 * silently persisted the client's wrong bytes over the daemon's safe ones.
 *
 * REPLACEMENT: `adoptCanonicalContent` below. The caller submits the op,
 * then (after confirming the buffer is/stays clean — see the dirty-gate and
 * `setEditorLocked` in editor-state.ts) re-fetches the document via
 * `docReadStore.silentRefresh()` and replaces the ENTIRE buffer with the
 * daemon's own bytes, tagged so it never lands on the undo stack. See
 * `apps/web/src/workspaces/use-marker-op-adopt.ts` for the state machine that
 * drives this (posting → succeeded → adopt-pending → adopted/failed).
 */

/**
 * Replace the CM buffer's content with `content` — the daemon's canonical,
 * post-op bytes (fetched via a `docReadStore.silentRefresh()` after a
 * successful add/reply/resolve) — by default WITHOUT adding the replacement to
 * CM's undo history (`Transaction.addToHistory.of(false)`). Undoing history is
 * reserved for the user's own edits; a durably-persisted server op must not
 * be something an ordinary "undo my last keystroke" Cmd-Z can strip back out
 * of the live buffer (review iteration 1, pr-test-analyzer Critical #2).
 *
 * Dispatches the MINIMAL change (common-prefix/common-suffix diff) that turns
 * the current buffer into `content`, rather than a blind whole-document
 * `{from:0, to:length}` replace. This is a purely mechanical text diff — NOT
 * a reimplementation of the daemon's semantic relocation logic — but it
 * matters: a blind full-buffer replace has no "unchanged" span for CM6 to map
 * the existing selection through, so the selection collapses to a single
 * boundary. The old rendered CM surface's "active block" tracking was
 * selection-head-derived, so that collapse jumped the active block away from wherever the
 * user actually was, making the just-adopted marker's own paragraph revert
 * to an inactive (opaque, rendered) widget and hiding its inline
 * `.dm-marker-chip` decoration even though the marker bytes themselves landed
 * correctly (caught by e2e/thesis.spec.ts against a real browser — a jsdom-
 * only mocked test cannot see this, since it doesn't drive real CM6 selection
 * mapping). A localized diff leaves everything outside the actual edit
 * untouched, so CM's default change-mapping carries the selection forward
 * exactly as it would for an ordinary local edit.
 *
 * A no-op when the buffer already matches `content` byte-for-byte.
 */
/**
 * `opts.addToHistory` (default false) opts the replacement INTO the undo stack.
 * The disk-conflict combine view (storage#281) passes true: the user's own
 * "Apply combined version" click is their edit, so Cmd-Z must restore the
 * pre-combine buffer. Server-op adoption keeps the default.
 *
 * #1461 U5.5: CodeMirror only — markdown Code, every non-markdown document,
 * and the editor-shell harness, the places a CodeMirror view is the model.
 * In Read, Suggest and Edit no CodeMirror view is mounted; there the matching
 * adopt is `PmEditorHandle.adopt(content, { undoable })`, and
 * document-view.tsx's `adoptIntoLiveSurface` picks the surface.
 */
export function adoptCanonicalContent(
  view: EditorView,
  content: string,
  opts?: { addToHistory?: boolean }
): void {
  const current = view.state.doc.toString();
  if (current === content) return;

  const maxCommon = Math.min(current.length, content.length);
  let prefix = 0;
  while (prefix < maxCommon && current[prefix] === content[prefix]) prefix++;
  let suffix = 0;
  const maxSuffix = maxCommon - prefix;
  while (
    suffix < maxSuffix &&
    current[current.length - 1 - suffix] === content[content.length - 1 - suffix]
  ) {
    suffix++;
  }

  view.dispatch({
    changes: {
      from: prefix,
      to: current.length - suffix,
      insert: content.slice(prefix, content.length - suffix),
    },
    ...(opts?.addToHistory === true
      ? {}
      : { annotations: Transaction.addToHistory.of(false) }),
  });
}
