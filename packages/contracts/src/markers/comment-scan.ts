// The ONE `<!--` … `-->` pairing rule every marker scanner shares.
//
// The scan is not markdown-aware, by design: for each `<!--` the region runs
// to the next `-->`. One exception (issue #1490): a `<!--` that does not open
// a DraftMesh marker never swallows one that does. A lone `` `<!--` `` in a
// code span used to pair with the `-->` of the next marker in the document,
// which hid that marker, turned every byte between them into "comment", and
// swallowed any marker spliced there (the add answered `server_error`). When
// the span between a non-marker `<!--` and its `-->` holds a marker opener,
// the outer `<!--` is literal text and the region starts at that opener.
//
// A marker opener is terminal: its own body may quote `<!--` (a comment about
// one), and the serializer guarantees it never holds `-->`.

/** The canonical envelope's token, INCLUDING the `{` that starts its JSON body. */
export const DRAFTMESH_MARKER_TOKEN = "@draftmesh{";

/** Every token a DraftMesh-shaped comment can open with: canonical, md-redline, legacy. */
export const MARKER_OPEN_TOKENS: readonly string[] = [
  DRAFTMESH_MARKER_TOKEN,
  "@comment{",
  "DRAFTMESH_ANSWER:",
  "DRAFTMESH_QUESTION:",
  "DRAFTMESH_SUGGESTION:",
];

const LEADING_WHITESPACE = /\s*/y;

/**
 * Does the `<!--` at `open` start a DraftMesh-shaped comment? The same test
 * the parser applies to a region's trimmed body, without slicing it.
 */
export function isMarkerOpenerAt(source: string, open: number): boolean {
  LEADING_WHITESPACE.lastIndex = open + 4;
  LEADING_WHITESPACE.exec(source);
  const bodyStart = LEADING_WHITESPACE.lastIndex;
  return MARKER_OPEN_TOKENS.some((token) => source.startsWith(token, bodyStart));
}

/**
 * The next comment region at or after `pos`: `start` is the `<` of its `<!--`,
 * `end` is just past the `>` of its `-->`. Null when there is no further
 * `<!--`, or the next one is never closed (the scan stops there).
 */
export function nextCommentRegion(source: string, pos: number): { start: number; end: number } | null {
  let open = source.indexOf("<!--", pos);
  if (open === -1) return null;
  const close = source.indexOf("-->", open + 4);
  if (close === -1) return null;
  if (!isMarkerOpenerAt(source, open)) {
    for (let inner = source.indexOf("<!--", open + 4); inner !== -1 && inner < close; inner = source.indexOf("<!--", inner + 4)) {
      if (isMarkerOpenerAt(source, inner)) {
        open = inner;
        break;
      }
    }
  }
  return { start: open, end: close + 3 };
}
