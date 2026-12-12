// What the chrome CALLS the open document (epic #406, Phase 0+1).
//
// The header used to print the file's basename. The boards print the
// document's own first heading with the folder trail as a kicker above it,
// which is what a reader recognises — `2026-09-14-ui-simplification.md` says
// far less than "UI simplification" under "plans /".
//
// The heading comes from `workspaces/doc-headings.ts`, which is the ONE scan
// in this app that contracts has verified round-trips to a real section
// boundary. Nothing here re-parses markdown: a second heading scanner is the
// exact drift class that module exists to prevent.
//
// `docBasename` stays the fallback, imported from `document-title.ts` rather
// than re-derived, so the tab strip, the download filename and this title
// cannot disagree about what a path's last segment is.

import { listDocHeadings, UNTITLED_HEADING_LABEL } from "./doc-headings";
import { docBasename } from "./document-title";

/**
 * Is this heading's label something a human would accept as the document's
 * name?
 *
 * `listDocHeadings` labels a heading whose entire line past the `#` is a
 * marker comment as "Untitled section" (#230), and that sentinel is right for
 * a section PICKER — where the row has to be distinguishable from its
 * neighbours — and wrong here: a header that reads "Untitled section" tells
 * the reader strictly less than the filename does. The same goes for a label
 * that trims to nothing. Either one falls through to the next heading, and
 * then to the basename.
 */
function usableHeadingText(text: string): boolean {
  return text.trim() !== "" && text.trim() !== UNTITLED_HEADING_LABEL;
}

/**
 * The document's display name: the text of its FIRST heading (any level —
 * plenty of documents open on an `##`), else the path's last segment.
 *
 * "First" is by source offset, not by level: an `##` above the `#` is the
 * document's opening line and reads as its title, and re-ordering candidates
 * by level would pick a heading the reader has to scroll to.
 *
 * Note what `listDocHeadings` does NOT return: a heading with no addressable
 * slug — an image-only `# ![](cover.png)`. That is deliberate there (it could
 * never become a link) and harmless here, because such a heading has no text
 * to print either; it would have failed `usableHeadingText` anyway.
 *
 * Never throws: `listDocHeadings` swallows its own parse failures and returns
 * `[]`, which lands on the basename.
 */
export function docDisplayTitle(source: string | null | undefined, path: string): string {
  if (typeof source === "string" && source !== "") {
    const headings = [...listDocHeadings(source)].sort((a, b) => a.start - b.start);
    for (const heading of headings) {
      if (usableHeadingText(heading.text)) return heading.text.trim();
    }
  }
  return docBasename(path);
}

/**
 * The folder trail printed above the title — `"a/b/c.md"` → `"a/b /"`.
 *
 * The trailing " /" is the board's: the kicker is a location, and the slash
 * reads as "…and then the thing below". A document at the workspace root has
 * no trail, and "" is the signal to render no kicker element at all rather
 * than an empty one that still takes a line box.
 */
export function docKicker(path: string): string {
  const segments = path.split("/").filter((s) => s.length > 0);
  if (segments.length <= 1) return "";
  return `${segments.slice(0, -1).join("/")} /`;
}
