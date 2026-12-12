// Issue #160 (round-2): pure-logic tests for `livePmChildIndexForBlock`, the
// parse-time-index -> live-doc-child-index translator the PM reveal path uses.
//
// Why the function exists at all (round-1 adversarial-verify blocker):
// `ParseResult.blocks` is index-aligned with the PARSE's own doc, but the LIVE
// PM doc can have drifted from it while still serializing back to the same
// markdown bytes — an Enter-split in Editing mode leaves an empty paragraph
// that pm-serialize emits nothing for, so re-parsing `pmSourceRef` can never
// expose the shift and a raw `liveDoc.child(blockIndex)` addresses the WRONG
// node. The translator therefore matches by nth-occurrence node EQUALITY.
//
// node env: no DOM, no editor instance — `parseMarkdownToPm` is headless and
// `buildPmSchema()` builds the schema without a view.
//
// ONE SCHEMA FOR THE WHOLE FILE, deliberately: `PMNode.eq` compares node types
// by REFERENCE (`sameMarkup` -> `this.type == other.type`), so two
// `buildPmSchema()` calls would make every comparison here false and every
// case would "pass" for the wrong reason (or fail as a phantom bug). Production
// is structurally safe on this point: it parses with `pmEditor.schema` and
// compares against that same editor's `state.doc`.

import { describe, it, expect } from "vitest";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { livePmChildIndexForBlock } from "../src/ui/document-view";
import { parseMarkdownToPm } from "../src/editor/pm/md-to-pm";
import { buildPmSchema } from "../src/editor/pm/pm-schema";

const schema = buildPmSchema();

function parse(source: string): PMNode {
  return parseMarkdownToPm(source, schema).doc;
}

/** The live-doc drift this whole function exists for: a PM-only structural
 *  edit that serializes back to identical markdown. Splicing the node in
 *  directly (rather than parsing modified markdown) is the only way to build
 *  it — an empty paragraph has no markdown representation to parse. */
function withInsertedEmptyParagraphAt(doc: PMNode, index: number): PMNode {
  const kids: PMNode[] = [];
  for (let i = 0; i < doc.childCount; i++) kids.push(doc.child(i));
  kids.splice(index, 0, schema.nodes.paragraph!.create());
  return doc.copy(Fragment.fromArray(kids));
}

const DOC = "# Title\n\nIntro body.\n\n## My Section\n\nSection body.\n\n## Other\n\nOther body.\n";
// Top-level children: 0 h1, 1 p, 2 h2 "My Section", 3 p, 4 h2 "Other", 5 p.
const MY_SECTION_INDEX = 2;

describe("livePmChildIndexForBlock", () => {
  it("returns the same index when the live doc is identical to the parse", () => {
    const parseDoc = parse(DOC);
    const liveDoc = parse(DOC);
    for (let i = 0; i < parseDoc.childCount; i++) {
      expect(livePmChildIndexForBlock(parseDoc, liveDoc, i)).toBe(i);
    }
  });

  it("still finds the target when an empty paragraph was inserted BEFORE it (the round-1 Enter-split blocker)", () => {
    const parseDoc = parse(DOC);
    const liveDoc = withInsertedEmptyParagraphAt(parseDoc, 1);

    const found = livePmChildIndexForBlock(parseDoc, liveDoc, MY_SECTION_INDEX);
    // Shifted by exactly the one inserted sibling...
    expect(found).toBe(MY_SECTION_INDEX + 1);
    // ...and the node it names really is the heading that was asked for —
    // the assertion a raw index would fail (index 2 in the live doc is the
    // INTRO paragraph now).
    expect(liveDoc.child(found!).eq(parseDoc.child(MY_SECTION_INDEX))).toBe(true);
    expect(liveDoc.child(found!).textContent).toBe("My Section");
    expect(liveDoc.child(MY_SECTION_INDEX).type.name).toBe("paragraph");
  });

  it("still finds the target when a sibling was REMOVED before it", () => {
    const parseDoc = parse(DOC);
    const kids: PMNode[] = [];
    for (let i = 0; i < parseDoc.childCount; i++) {
      if (i !== 1) kids.push(parseDoc.child(i));
    }
    const liveDoc = parseDoc.copy(Fragment.fromArray(kids));

    const found = livePmChildIndexForBlock(parseDoc, liveDoc, MY_SECTION_INDEX);
    expect(found).toBe(MY_SECTION_INDEX - 1);
    expect(liveDoc.child(found!).textContent).toBe("My Section");
  });

  it("picks the RIGHT one of two identical headings (nth-occurrence, not first match)", () => {
    // Two byte-identical `## Dup` headings: node equality alone cannot tell
    // them apart, so the ordinal is what keeps them individually addressable.
    // (md-to-pm stamps headings with `{ level, mdStyle }` only — nothing
    // position-derived — so these two really are `.eq()`.)
    const src = "## Dup\n\nFirst body.\n\n## Dup\n\nSecond body.\n";
    const parseDoc = parse(src);
    // 0 h2 Dup, 1 p, 2 h2 Dup, 3 p
    expect(parseDoc.child(0).eq(parseDoc.child(2))).toBe(true);

    const liveDoc = parse(src);
    expect(livePmChildIndexForBlock(parseDoc, liveDoc, 0)).toBe(0);
    expect(livePmChildIndexForBlock(parseDoc, liveDoc, 2)).toBe(2);

    // ...and the ordinal survives drift: with a paragraph inserted before
    // BOTH occurrences, the second Dup is still the second Dup.
    const drifted = withInsertedEmptyParagraphAt(parseDoc, 0);
    expect(livePmChildIndexForBlock(parseDoc, drifted, 0)).toBe(1);
    expect(livePmChildIndexForBlock(parseDoc, drifted, 2)).toBe(3);
  });

  it("returns null when the TARGET itself was edited in the live doc", () => {
    const parseDoc = parse(DOC);
    const liveDoc = parse(DOC.replace("## My Section", "## My Section (renamed)"));
    // Degrading to null is the point: revealing a neighbouring block would be
    // worse than revealing nothing.
    expect(livePmChildIndexForBlock(parseDoc, liveDoc, MY_SECTION_INDEX)).toBeNull();
    // Untouched siblings are still found, so this is a per-target answer and
    // not a whole-doc bail-out.
    expect(livePmChildIndexForBlock(parseDoc, liveDoc, 4)).toBe(4);
  });

  it("returns null when the second of two identical headings has no counterpart left", () => {
    // Only ONE `## Dup` survives in the live doc: occurrence 0 resolves,
    // occurrence 1 has nowhere to land.
    const parseDoc = parse("## Dup\n\nOne.\n\n## Dup\n\nTwo.\n");
    const liveDoc = parse("## Dup\n\nOne.\n\n## Different\n\nTwo.\n");
    expect(livePmChildIndexForBlock(parseDoc, liveDoc, 0)).toBe(0);
    expect(livePmChildIndexForBlock(parseDoc, liveDoc, 2)).toBeNull();
  });

  it("returns null for an out-of-range block index", () => {
    const parseDoc = parse(DOC);
    const liveDoc = parse(DOC);
    expect(livePmChildIndexForBlock(parseDoc, liveDoc, -1)).toBeNull();
    expect(livePmChildIndexForBlock(parseDoc, liveDoc, parseDoc.childCount)).toBeNull();
    expect(livePmChildIndexForBlock(parseDoc, liveDoc, 999)).toBeNull();
  });
});
