// Markdown → the one line of prose a card shows (epic #406, Phase 2).
//
// The rebuilt phone inbox card carries a snippet of the document (or of a
// thread's surrounding prose) under its heading. The raw bytes are a terrible
// snippet: the first 180 characters of a real DraftMesh document are as likely
// to be a YAML fence, a code block, or half a `<!-- @draftmesh{…} -->` envelope
// as they are to be a sentence.
//
// Two rules, in this order, and the order is the whole module:
//
//  1. FENCED CODE GOES FIRST, WHOLE. `stripInlineMarkdown` deletes backticks
//     and `~~` — run it first and a fence's delimiters vanish while its
//     contents stay, so a three-backtick "ts" block holding `const x = 1`
//     becomes the snippet "ts const x = 1" and reads as prose, complete with
//     the language tag as its first word. Fences are therefore removed as
//     BLOCKS, before any inline rule touches the string.
//  2. Everything else is `anchor-display`'s existing projection, imported and
//     not re-implemented: marker bytes out (`strip-markers`), list/heading/
//     blockquote prefixes off each line, inline delimiters removed, whitespace
//     collapsed, trimmed. Those rules already ship on every surface that shows
//     a human a slice of a document, and a snippet that strips differently
//     would be a second, quietly diverging strip — exactly what
//     `strip-markers.ts` exists to prevent.
//
// DISPLAY ONLY, like anchor-display: nothing here may feed a stored value, a
// re-anchor, a `contentHash`, or an editable pre-fill.

import { anchorDisplayText } from "../workspaces/anchor-display";

/** Opening or closing fence: up to 3 spaces of indent, then 3+ ` or ~. */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Drop every fenced code block, keeping the prose around it.
 *
 * Follows CommonMark closely enough for a snippet: a closing fence must use the
 * same character and be at least as long as the opener, and may carry no info
 * string. An UNCLOSED fence eats the rest of the string — a snippet is a slice
 * of a document, so a half-open fence is routine, and rendering its contents as
 * prose is precisely the failure this function exists to prevent.
 */
function removeFencedCode(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of lines) {
    const m = FENCE_RE.exec(line);
    if (fence === null) {
      if (m !== null) {
        const run = m[1] ?? "";
        fence = { char: run.charAt(0), length: run.length };
        continue;
      }
      out.push(line);
      continue;
    }
    if (m !== null) {
      const run = m[1] ?? "";
      const info = m[2] ?? "";
      if (run.charAt(0) === fence.char && run.length >= fence.length && info.trim() === "") {
        fence = null;
      }
    }
    // Every line inside the fence is dropped, including the closing one.
  }
  return out.join("\n");
}

/**
 * The document text as one line of readable prose: no fenced code, no marker
 * bytes, no block prefixes, no inline delimiters, whitespace collapsed.
 *
 * Callers clamp AFTER this, never before — normalizing an already-cut string
 * gives an inconsistent length and can leave a dangling `*`.
 */
export function snippetPlainText(raw: string): string {
  if (typeof raw !== "string" || raw === "") return "";
  return anchorDisplayText(removeFencedCode(raw));
}

/**
 * How much of a snippet a card shows. Two to three lines at phone width.
 */
export const SNIPPET_MAX = 180;

/**
 * Cut `s` to at most `max` characters INCLUDING the ellipsis, on a word
 * boundary where there is one.
 *
 * The ellipsis is inside the budget rather than added on top, so a caller that
 * sizes a card to `SNIPPET_MAX` characters cannot be handed `SNIPPET_MAX + 1`.
 *
 * A single token longer than the budget has no boundary to cut on — a URL, a
 * hash — so it is hard-cut. Without that branch `lastIndexOf(" ")` returns -1
 * and the whole snippet collapses to "…".
 */
export function clampSnippet(s: string, max: number = SNIPPET_MAX): string {
  if (typeof s !== "string") return "";
  if (max <= 0) return "";
  if (s.length <= max) return s;
  // One character of the budget belongs to the ellipsis.
  const limit = max - 1;
  const window = s.slice(0, limit);
  // The window may ALREADY end on a boundary — the next character is the
  // space. Searching backwards without this test throws away the last whole
  // word that fit ("one two three" would be cut back to "one two"), which is
  // the difference between a clamp and a mangle.
  if (s.charAt(limit) === " ") return `${window.trimEnd()}…`;
  const cut = window.lastIndexOf(" ");
  const kept = cut > 0 ? window.slice(0, cut) : window;
  return `${kept.trimEnd()}…`;
}
