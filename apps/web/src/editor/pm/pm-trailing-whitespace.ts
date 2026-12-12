import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import type { Transaction } from "@tiptap/pm/state";
import { Mapping, ReplaceStep } from "@tiptap/pm/transform";
import { isStructuralJoin } from "./pm-soft-wrap-join";

function trailingWhitespace(node: PMNode): string {
  const value = node.attrs["mdTrailingWhitespace"];
  return node.type.name === "paragraph" && typeof value === "string" ? value : "";
}

/**
 * Issue #1180, the join mirror of the split rule below: joining two
 * paragraphs keeps the LEFT node (and its attrs), but the joined paragraph's
 * end is the RIGHT node's end, so the right node's source trailing whitespace
 * is the one that belongs to it — unless the right node is empty, in which
 * case the end is still the left node's and its suffix stays (review R1-1).
 * Without this a split-then-rejoin of `ab   ` saved `ab`. Returns new-doc
 * paragraph position -> suffix.
 */
function joinFixes(transactions: readonly Transaction[]): Map<number, string> {
  const fixes = new Map<number, string>();
  transactions.forEach((transaction, index) => {
    transaction.steps.forEach((step, stepIndex) => {
      if (!isStructuralJoin(step)) return;
      const doc = transaction.docs[stepIndex];
      if (doc === undefined) return;
      const left = doc.resolve(step.from).parent;
      const right = doc.resolve(step.to).parent;
      if (left.type.name !== "paragraph" || right.type.name !== "paragraph") return;
      // step.from sits inside the joined paragraph after the step; map it
      // through the rest of the batch, then find that paragraph's position.
      let inside = transaction.mapping.slice(stepIndex + 1).map(step.from, -1);
      for (const later of transactions.slice(index + 1)) inside = later.mapping.map(inside, -1);
      const finalDoc = transactions[transactions.length - 1]!.doc;
      if (inside < 0 || inside > finalDoc.content.size) return;
      const $inside = finalDoc.resolve(inside);
      if ($inside.depth === 0 || $inside.parent.type.name !== "paragraph") return;
      // An empty right node adds nothing after the left content, so the
      // joined paragraph still ends where the left one did: keep the left
      // suffix unless the empty node owns one (the split-at-end rejoin, where
      // the split rule already moved the suffix onto the empty fragment).
      const suffix =
        right.content.size === 0
          ? trailingWhitespace(right) || trailingWhitespace(left)
          : trailingWhitespace(right);
      fixes.set($inside.before(), suffix);
    });
  });
  return fixes;
}

/**
 * A split copies paragraph attrs onto both fragments, but source trailing
 * whitespace belongs only to the fragment that still contains the original
 * paragraph end. Move that bookkeeping after any transaction which split a
 * paragraph, including an interior split where `keepOnSplit: false` would
 * incorrectly leave the suffix on the left fragment.
 */
export const TrailingWhitespaceOwnership = Extension.create({
  name: "trailingWhitespaceOwnership",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(transactions, oldState, newState) {
          const containsWholeDocumentReplacement = transactions.some((transaction) =>
            transaction.steps.some(
              (step) =>
                step instanceof ReplaceStep &&
                step.from === 0 &&
                step.to === oldState.doc.content.size &&
                step.slice.openStart === 0 &&
                step.slice.openEnd === 0
            )
          );
          if (containsWholeDocumentReplacement) return null;

          // A paragraph split is an insertion-only ReplaceStep whose open
          // slice closes and reopens the surrounding block. Do not run this
          // ancestry inference for arbitrary replacements: authoritative
          // whole-document reprojection intentionally replaces every node,
          // and its broad mapping can make independent paragraphs with the
          // same suffix look like split descendants. The explicit guard
          // above also covers a replacement and a split composed into the
          // same transaction or appendTransaction batch.
          const containsSplit = transactions.some((transaction) =>
            transaction.steps.some(
              (step) =>
                step instanceof ReplaceStep &&
                step.from === step.to &&
                step.slice.openStart > 0 &&
                step.slice.openEnd > 0
            )
          );
          const fixes = joinFixes(transactions);
          if (containsSplit) splitFixes(transactions, oldState.doc, newState.doc, fixes);
          if (fixes.size === 0) return null;
          const transaction = newState.tr;
          for (const [pos, suffix] of fixes) {
            const node = transaction.doc.nodeAt(pos);
            if (node?.type.name !== "paragraph") continue;
            if (node.attrs["mdTrailingWhitespace"] === suffix) continue;
            transaction.setNodeMarkup(pos, undefined, { ...node.attrs, mdTrailingWhitespace: suffix });
          }
          return transaction.docChanged ? transaction : null;
        },
      }),
    ];
  },
});

/**
 * The split rule: after a split, the source suffix stays only on the fragment
 * containing the original paragraph end. Adds new-doc position -> "" entries
 * to `fixes` for every other fragment.
 */
function splitFixes(
  transactions: readonly Transaction[],
  oldDoc: PMNode,
  newDoc: PMNode,
  fixes: Map<number, string>
): void {
  const mapping = new Mapping();
  for (const transaction of transactions) mapping.appendMapping(transaction.mapping);

  oldDoc.descendants((oldNode, oldPos) => {
    const suffix = trailingWhitespace(oldNode);
    if (suffix === "") return;

    const mappedFrom = mapping.map(oldPos, -1);
    const oldContentEnd = oldPos + oldNode.nodeSize - 1;
    const mappedContentEnd = mapping.map(oldContentEnd, 1);
    const mappedTo = mapping.map(oldPos + oldNode.nodeSize, 1);
    const candidates: Array<{ pos: number; contentEnd: number; suffix: string }> = [];

    newDoc.nodesBetween(
      Math.max(0, Math.min(mappedFrom, newDoc.content.size)),
      Math.max(0, Math.min(mappedTo, newDoc.content.size)),
      (node, pos) => {
        if (node.type.name !== "paragraph") return;
        const nextSuffix = trailingWhitespace(node);
        if (nextSuffix === suffix) {
          candidates.push({ pos, contentEnd: pos + node.nodeSize - 1, suffix: nextSuffix });
        }
      }
    );

    if (candidates.length < 2) return;
    candidates.sort((a, b) => {
      const distance = Math.abs(a.contentEnd - mappedContentEnd) - Math.abs(b.contentEnd - mappedContentEnd);
      return distance !== 0 ? distance : b.pos - a.pos;
    });
    const owner = candidates[0]!.pos;
    for (const candidate of candidates) {
      if (candidate.pos !== owner) fixes.set(candidate.pos, "");
    }
  });
}
