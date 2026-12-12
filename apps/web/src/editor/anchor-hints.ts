// Surface-neutral anchor and marker-op helpers (#1462 U6.3, spec
// specs/one-model-editor-design.md D8). Moved verbatim from
// annotation-controller.ts so the ProseMirror surface (editor/pm/) and the
// document view reach them without importing CodeMirror. Nothing here may
// import from @codemirror/* or from annotation-controller.ts; the
// anchor-hints.test.ts import guard enforces both.

import { tableSafeAnchor, type PrincipalRef } from "@draftmesh/contracts";
import type { AnchorHint } from "../workspaces/selection-anchor";
import type { MarkerOpStore } from "../workspaces/marker-op-store";

/**
 * WEB-011 block-hover: maximum length (JS-string chars) of the quote taken
 * from a hovered block for a block-scoped comment — long enough to be a
 * useful anchor/preview, short enough that a huge block doesn't dump its
 * entire text into the composer's "On: …" quote line.
 */
export const BLOCK_COMMENT_QUOTE_MAX_CHARS = 200;

/**
 * Derive an {@link AnchorHint} for a block-hover comment (WEB-011). Unlike
 * annotation-controller.ts's `anchorFromCurrentSelection`, there is no search/disambiguation here:
 * `from`/`to` come straight from block-model.ts's `Block` range, so the quote
 * is a literal, verifiable slice of `docSource` at `from` — never a text
 * search — the same trust-boundary posture as the selection path. Returns
 * `null` for a whitespace-only/empty block (nothing to anchor to).
 */
export function anchorFromBlockRange(
  docSource: string,
  from: number,
  to: number,
  maxChars: number = BLOCK_COMMENT_QUOTE_MAX_CHARS
): AnchorHint | null {
  const end = Math.min(to, from + maxChars);
  const quote = docSource.slice(from, end);
  if (quote.trim() === "") return null;
  return { quote, spliceByteOffset: from };
}

/**
 * #1172 Unit 2 (spec D3): a Comment or Ask selection inside a table, widened
 * to the first of selection, cell, row or rows that occurs once in the table.
 * The marker sits after the table and resolves to the copy nearest before it,
 * so a repeated cell value would otherwise bind to its last copy. When no
 * rule is unique the comment takes the whole table, as #1187's block anchor
 * does. Outside a table, or for a selection that runs out of one (its
 * quote reaches past the table, so no copy inside it can be mistaken for
 * it), the hint is returned unchanged.
 */
export function tableSafeCommentAnchor(docSource: string, hint: AnchorHint): AnchorHint | null {
  const start = hint.spliceByteOffset;
  const end = start + hint.quote.length;
  const result = tableSafeAnchor(docSource, { start, end });
  if (result.status === "not_in_table") return hint;
  if (result.status === "anchor") return { quote: result.quote, spliceByteOffset: result.start };
  if (docSource.slice(result.table.end, end).trim() !== "") return hint;
  // The whole table, cut before any marker inside it: a quote holds no marker bytes.
  const marker = docSource.indexOf("<!--", result.table.start);
  const tableEnd = marker !== -1 && marker < result.table.end ? marker : result.table.end;
  return anchorFromBlockRange(docSource, result.table.start, tableEnd);
}

/** Submit a new comment as a `MarkerOp` `add` via the given store. */
export function submitComment(
  store: MarkerOpStore,
  ws: string,
  path: string,
  anchor: AnchorHint,
  text: string,
  baseVersionId: string,
  mentions: PrincipalRef[] = []
): Promise<void> {
  return store.submit(ws, path, { kind: "add", anchor, text, mentions }, baseVersionId);
}

/** Submit a new suggestion (P1-2) as a `MarkerOp` `addSuggestion` via the
 *  given store. Mirrors {@link submitComment}.
 *  Phase 2b: `payload` widened to accept `{op:"insert"}` (the type-over flush's
 *  first UI consumer), and an optional trailing `origin` forwards the
 *  type-over telemetry dimension — omitted (undefined) for the existing popup
 *  composer callers, which are unaffected. */
export function submitSuggestion(
  store: MarkerOpStore,
  ws: string,
  path: string,
  anchor: AnchorHint,
  payload:
    | { op: "replace"; replacement: string }
    | { op: "delete" }
    | { op: "insert"; replacement: string },
  note: string,
  baseVersionId: string,
  mentions: PrincipalRef[] = [],
  origin?: "typeover"
): Promise<void> {
  return store.submit(
    ws,
    path,
    { kind: "addSuggestion", anchor, payload, note, mentions, ...(origin !== undefined ? { origin } : {}) },
    baseVersionId
  );
}

/** Accept a suggestion marker (P1-4/P1-5) as a `MarkerOp` `accept` via the
 *  given store. The daemon applies the byte edit + removes the marker in one
 *  commit; the client adopts the canonical bytes via the existing
 *  `use-marker-op-adopt` pipeline — never a client-side splice. */
export function submitAccept(
  store: MarkerOpStore,
  ws: string,
  path: string,
  markerId: string,
  baseVersionId: string
): Promise<void> {
  return store.submit(ws, path, { kind: "accept", markerId }, baseVersionId);
}

/** Reject a suggestion marker (P1-4/P1-5) as a `MarkerOp` `reject` via the
 *  given store. Mirrors {@link submitAccept}. #1171: an optional reason rides
 *  on the op; a blank one is omitted so the PATCH carries no `reason` key. */
export function submitReject(
  store: MarkerOpStore,
  ws: string,
  path: string,
  markerId: string,
  baseVersionId: string,
  reason?: string
): Promise<void> {
  const trimmed = reason?.trim() ?? "";
  return store.submit(
    ws,
    path,
    { kind: "reject", markerId, ...(trimmed !== "" ? { reason: trimmed } : {}) },
    baseVersionId
  );
}

/**
 * True when `docSource` still contains `anchor.quote` at `anchor.spliceByteOffset`
 * — i.e. the anchor captured when a comment composer opened is still valid to
 * submit against. The "Add comment" composer is a non-modal sibling panel:
 * nothing disables the editor or invalidates the captured anchor while it's
 * open, so a buffer edit between opening the composer and clicking Submit can
 * leave `anchor.spliceByteOffset` pointing at shifted text. Reply/resolve
 * don't need this check (they re-derive the marker from the daemon's own
 * `state.markers` by id, never from a captured offset); "add" has no
 * server-side correction to fall back on, so the client must verify before
 * submitting rather than let a stale anchor reach the request at all.
 */
export function anchorStillValid(docSource: string, anchor: AnchorHint): boolean {
  return (
    docSource.slice(anchor.spliceByteOffset, anchor.spliceByteOffset + anchor.quote.length) === anchor.quote
  );
}
