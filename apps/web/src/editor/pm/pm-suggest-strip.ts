// Phase 2b buffer-cleanliness invariant: strip every pending suggest-capture
// mark (suggestIns/suggestDel — see pm-suggest-marks.ts) from a doc so that
// serializing the result reproduces the exact bytes it would have produced
// had the pending edit never happened. This is the backstop that guarantees
// typing in Suggesting mode can never leak a half-formed proposal into an
// autosave or mode-switch flush — see pm-editor.tsx's capture-mode
// serialization sites for where this is actually invoked.
import type { Node as PMNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";

/** One contiguous run of suggestIns-marked text, in document (pre-strip) coordinates. */
interface InsSpan {
  from: number;
  to: number;
}

/**
 * Every contiguous suggestIns text run in `doc`, in document order. A run
 * never crosses a block boundary or an atom (markerChip/opaqueBlock) — those
 * always sit between two text nodes as separate PM nodes, so simply
 * resetting the in-progress run whenever a non-text node is visited keeps
 * runs correctly scoped without any special-casing.
 */
function collectInsSpans(doc: PMNode, insTypeName: string): InsSpan[] {
  const spans: InsSpan[] = [];
  let current: InsSpan | null = null;

  doc.descendants((node, pos) => {
    if (!node.isText) {
      current = null;
      return true; // keep descending into containers
    }
    const hasIns = node.marks.some((mark) => mark.type.name === insTypeName);
    if (!hasIns) {
      current = null;
      return false;
    }
    const from = pos;
    const to = pos + node.nodeSize;
    if (current !== null && current.to === from) {
      current.to = to;
    } else {
      current = { from, to };
      spans.push(current);
    }
    return false;
  });

  return spans;
}

/**
 * Pure: returns a doc with every suggestIns text span DELETED and every
 * suggestDel mark REMOVED (text kept). Input doc is never mutated. If the
 * doc has no pending marks, returns the input doc unchanged (===).
 *
 * Built on a `Transform` rather than a hand-rolled Fragment rebuild: PM's
 * transform steps normalize adjacent text-node merging as a byproduct of
 * `doc.replace`, so two text runs left with identical marks after a
 * suggestIns deletion or a suggestDel removal come back out as ONE text node
 * — matching whatever the original (pre-capture) parse held. A manual
 * Fragment rebuild would not get this merge for free and could silently
 * produce a node-identity mismatch against `parse.doc`, breaking the exact
 * `.eq()`/byte-for-byte invariant this function exists to restore.
 */
export function stripPendingSuggestions(doc: PMNode): PMNode {
  const tr = new Transform(doc);
  return stripPendingSuggestionsInto(tr) ? tr.doc : doc;
}

/**
 * #1460 U4: the same strip, applied as steps onto `tr` (whose doc is the one to
 * strip), so a live editor can take back its pending marks in one transaction
 * that keeps every untouched node's identity and maps the selection through.
 * Returns false (and adds no step) when there is nothing pending.
 */
export function stripPendingSuggestionsInto(tr: Transform): boolean {
  const doc = tr.doc;
  const suggestIns = doc.type.schema.marks["suggestIns"];
  const suggestDel = doc.type.schema.marks["suggestDel"];
  if (suggestIns === undefined || suggestDel === undefined) {
    // Schema without these marks can't carry pending suggest-capture state.
    return false;
  }

  const hasIns = doc.rangeHasMark(0, doc.content.size, suggestIns);
  const hasDel = doc.rangeHasMark(0, doc.content.size, suggestDel);
  if (!hasIns && !hasDel) {
    return false;
  }

  if (hasIns) {
    // Reverse doc order over ORIGINAL positions: deleting a span never
    // shifts anything to its left, so walking right-to-left keeps every
    // not-yet-processed span's recorded [from,to) valid without a mapping.
    const spans = collectInsSpans(doc, suggestIns.name);
    for (let i = spans.length - 1; i >= 0; i--) {
      const span = spans[i]!;
      tr.delete(span.from, span.to);
    }
  }

  if (hasDel) {
    // Whole-doc sweep over the (possibly ins-shortened) resulting doc — this
    // only touches spans that actually carry the mark, so it's safe even
    // when no suggestIns deletions ran above.
    tr.removeMark(0, tr.doc.content.size, suggestDel);
  }

  return true;
}
