/**
 * Issue #1276: whether a document's card should use the wide canvas.
 *
 * The card's default width (`max-w-3xl`, ~670px of content) is a reading
 * measure for prose, and an ordinary five- or six-column GFM table cannot fit
 * in it, so it scrolled sideways inside its block. A document holding a table
 * widens the card toward the pane instead; the prose blocks inside keep the
 * reading measure (styles.css, `[data-dm-wide-canvas]`), and only tables and
 * code take the extra width. A document with no table keeps the card the
 * 2026-08-02 review approved, unchanged.
 *
 * The test is lexical: a GFM delimiter row (`| --- | :-: |`) with at least
 * two cells, pipes optional at the edges. A one-column table never needs the
 * width, and requiring a pipe between cells keeps a thematic break (`---`)
 * or a setext underline from matching. A delimiter row inside a fenced code
 * block also counts, which costs nothing worse than a wider card around a
 * wide code block. It runs on every buffer change, so it stays one regex scan.
 */
const GFM_DELIMITER_ROW = /^[ \t]{0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/m;

export function documentWantsWideCanvas(content: string): boolean {
  return GFM_DELIMITER_ROW.test(content);
}
