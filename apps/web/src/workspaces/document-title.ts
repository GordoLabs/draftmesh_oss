/**
 * The browser tab's name (#313, `specs/browser-tab-title-design.md`).
 *
 * Pure — no `document` access, no `window`. The effect that actually writes
 * `document.title` lives in `use-document-title.ts`; this module only decides
 * what the string should be, so the decision is testable without a DOM.
 */

/** The tab's name when no document is open: the workspace landing, the
 *  picker, admin, help, and the moment a document is closed. */
export const DEFAULT_TITLE = "DraftMesh";

/** Last path segment — the open document's display name in the toolbar.
 *
 *  Moved here verbatim from `ui/document-view.tsx`, which now imports it:
 *  the name in the tab strip and the name in the document toolbar must be
 *  the same function rather than two that happen to agree today. Do not
 *  "improve" it — the toolbar and the download filename render its result. */
export function docBasename(path: string): string {
  const segments = path.split("/").filter((s) => s.length > 0);
  return segments.length > 0 ? segments[segments.length - 1]! : path;
}

/**
 * D1: `<basename> — DraftMesh` while a document is open, the bare
 * `DraftMesh` otherwise.
 *
 * Document name FIRST, because browser tabs truncate the tail at roughly
 * 15–20 characters — a title that opens with the product name discriminates
 * nothing, which is the whole point of the change.
 *
 * The separator is an em dash (U+2014) with a space either side, written as
 * an escape so the byte is unambiguous in review and cannot be flattened to
 * a hyphen or an en dash by a tool that rewrites this file.
 */
export function documentTitleFor(doc: { path: string } | null): string {
  if (doc === null) return DEFAULT_TITLE;
  const name = docBasename(doc.path);
  // Degenerate paths ("", "/", "//") have no non-empty segment, so
  // docBasename falls back to the whole path — which is then either empty
  // or nothing but separators. " \u2014 DraftMesh" and "/ \u2014 DraftMesh"
  // are both worse than the bare product name, so they fall back to it.
  // The guard lives here and not in docBasename on purpose: that function's
  // behaviour is what the toolbar already renders.
  if (name.replace(/\//g, "").trim() === "") return DEFAULT_TITLE;
  return `${name} \u2014 ${DEFAULT_TITLE}`;
}
