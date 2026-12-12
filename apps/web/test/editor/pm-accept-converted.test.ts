// #1455 (one-model editor U3.0, spec D2 and invariant 5): md-to-pm.ts's
// `acceptConverted`, the projection's acceptance for a converted block, and
// what it means for saves now that a dirty block is always spliced.
//
//   arm 1  serializeBlockNode reproduces the slice: editable;
//   arm 2  only the #760 legacy serializer does: editable, pinned;
//   arm 3  neither does, but the serializer's bytes re-project to the same node
//          (and `reprojectionMayStandIn` holds): editable, unpinned.
//
// An arm-3 block's own bytes survive because a clean block is its slice and a
// dirty one is spliced (only the edited run is rendered); when the splice
// falls back, the whole-block bytes it writes mean the same block.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { acceptConverted, acceptConvertedArm, convertNode, findMarkerChips, parseMarkdownToPm, type ParseResult, reprojectBlock } from "../../src/editor/pm/md-to-pm";
import { hasTextBracket, mdastFingerprint } from "../../src/editor/pm/pm-mdast-fingerprint";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { LEGACY_SERIALIZATION_ATTR, serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import type { Nodes } from "mdast";
import { equalIgnoring } from "../../src/editor/pm/pm-probe";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import type { SpliceOutcome } from "../../src/editor/pm/pm-splice";
import { compareTopLevel, editBlock } from "./roundtrip-helpers";

const schema = buildPmSchema();

beforeAll(() => {
  // md-to-pm.ts warns once per degraded block in DEV.
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
});

/** `slice` converted with no acceptance (as md-to-pm.ts converts a block before deciding). */
function converted(slice: string): PMNode {
  const root = parseBlockMdast(slice);
  expect(root.children).toHaveLength(1);
  return convertNode(schema, root.children[0]!, slice, findMarkerChips(slice));
}

/** The position just after the first occurrence of `anchor` in the text of top-level block `index`. */
function after(doc: PMNode, index: number, anchor: string): number {
  let start = 0;
  for (let i = 0; i < index; i++) start += doc.child(i).nodeSize;
  let at = -1;
  doc.nodesBetween(start, start + doc.child(index).nodeSize, (node, pos) => {
    if (at >= 0) return false;
    if (node.isText) {
      const k = (node.text ?? "").indexOf(anchor);
      if (k >= 0) at = pos + k + anchor.length;
    }
    return at < 0;
  });
  expect(at, `anchor ${JSON.stringify(anchor)}`).toBeGreaterThanOrEqual(0);
  return at;
}

function typeAfter(doc: PMNode, index: number, anchor: string, text: string): PMNode {
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.insertText(text, after(doc, index, anchor))).doc;
}

function save(parse: ParseResult, edited: PMNode): { out: string; outcomes: SpliceOutcome[] } {
  const outcomes: SpliceOutcome[] = [];
  const out = serializeDocument(parse, edited, { spliceObserver: (o) => outcomes.push(o) });
  return { out, outcomes };
}

describe("acceptConverted: the three arms", () => {
  it("arm 1: the serializer reproduces the slice, so the converted node itself is accepted", () => {
    const slice = "plain **bold** and *em* text";
    const node = converted(slice);
    expect(serializeBlockNode(node)).toBe(slice);
    expect(acceptConverted(schema, node, slice)).toBe(node);
  });

  it("arm 2: only the #760 legacy serializer reproduces the slice, so the node is accepted pinned", () => {
    const slice = "**a**[**b**](u)";
    const node = converted(slice);
    expect(serializeBlockNode(node)).not.toBe(slice);
    const accepted = acceptConverted(schema, node, slice);
    expect(accepted).not.toBeNull();
    expect(accepted!.attrs[LEGACY_SERIALIZATION_ATTR]).toBe(true);
    expect(serializeBlockNode(accepted!)).toBe(slice);
  });

  // Each: the source, and the bytes the serializer writes for it instead.
  const ARM3: Array<[string, string, string]> = [
    ["blank lines the serializer would not write between list items", "- a\n- b\n\n- c", "- a\n\n- b\n\n- c"],
    ["three blank lines between loose list items", "- one\n\n\n- two", "- one\n\n- two"],
    ["an escape the serializer would not write", "a \\: b", "a : b"],
    ["a closing-hash ATX heading", "# heading #", "# heading"],
  ];
  for (const [what, slice, written] of ARM3) {
    it(`arm 3 (${what}): the serializer's bytes re-project to the node, so it is accepted unpinned`, () => {
      const node = converted(slice);
      expect(serializeBlockNode(node)).toBe(written);
      expect(equalIgnoring(reprojectBlock(schema, written)!, node)).toBe(true);
      const accepted = acceptConverted(schema, node, slice);
      expect(accepted).toBe(node);
      expect(accepted!.attrs[LEGACY_SERIALIZATION_ATTR]).not.toBe(true);
    });
  }

  it("no arm: a converted block whose serializer bytes read back differently is refused (an island)", () => {
    // An encoded space before a soft wrap: the serializer cannot keep it at a
    // line end, so its bytes are a different paragraph.
    const slice = "a&#x20;\nb";
    const node = converted(slice);
    const written = serializeBlockNode(node);
    expect(written).not.toBe(slice);
    const back = reprojectBlock(schema, written);
    expect(back === null || !equalIgnoring(back, node)).toBe(true);
    expect(acceptConverted(schema, node, slice)).toBeNull();
    const parse = parseMarkdownToPm(slice, schema);
    expect(parse.blocks.map((b) => b.editable)).toEqual([false]);
    expect(parse.doc.child(0).attrs["rawText"]).toBe(slice);
  });

  it("acceptConverted never throws: a node the serializer cannot write is refused", () => {
    const node = converted("text");
    const broken = node.type.create({ ...node.attrs, mdTrailingWhitespace: "not whitespace" }, node.content, node.marks);
    expect(() => acceptConverted(schema, broken, "text")).not.toThrow();
  });
});

describe("acceptConverted: arm 3's preconditions (reprojectionMayStandIn)", () => {
  it("a carriage return ending the slice keeps the block an island: the fallback would drop it", () => {
    // `a\r\nb **c**\r` is not the serializer's bytes, and they re-project to
    // the same paragraph, but a fallback save writes no trailing `\r`.
    const source = "a\r\nb **c**\r\n\r\nz\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[0]!.editable).toBe(false);
    expect(parse.doc.child(0).attrs["rawText"]).toBe(source.slice(parse.blocks[0]!.from, parse.blocks[0]!.to));
    // Editing the other block leaves its bytes, CR included.
    const { out } = save(parse, editBlock(schema, parse.doc, 1));
    expect(out.startsWith("a\r\nb **c**\r\n\r\n")).toBe(true);
  });

  it("a CRLF block's interior CR is no obstacle: a splice the serializer would not write reloads editable (no reload island)", () => {
    // U2's reload gate stood here: `x ` typed before a closing `**` is written
    // `&#x20;` inside the run while the untouched space after it is kept.
    // The block's last line has no CR of its own (the file's last block), so
    // arm 3 may accept the spliced bytes on reload.
    const source = "# T\r\n\r\nline one\r\nline two **b** (more)";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[1]!.editable).toBe(true);
    const edited = typeAfter(parse.doc, 1, "b", "x ");
    const { out, outcomes } = save(parse, edited);
    expect(outcomes).toEqual([{ kind: "spliced", construct: "paragraph" }]);
    expect(out).toBe("# T\r\n\r\nline one\r\nline two **bx&#x20;** (more)");
    const back = parseMarkdownToPm(out, schema);
    expect(back.blocks[1]!.editable).toBe(true);
    expect(equalIgnoring(back.doc.child(1), edited.child(1))).toBe(true);
  });

  it("a leading byte-order mark keeps the block an island: the fallback would drop it", () => {
    const BOM = String.fromCharCode(0xfeff);
    const source = `${BOM}# Title\n\nA [link](u) here.\n`;
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[0]!.editable).toBe(false);
    const { out } = save(parse, editBlock(schema, parse.doc, 1));
    expect(out.startsWith(`${BOM}# Title\n\n`)).toBe(true);
  });

  it("an escaped @draftmesh envelope (scanned as a marker, projected as text) keeps the block an island", () => {
    const envelope = '<!--@draftmesh{"type":"comment","id":"m-1","author":"maya","payload":{"text":"n"}}-->';
    const slice = `10) &\\${envelope}\n\\`;
    const parse = parseMarkdownToPm(`# T\n\n${slice}\n`, schema);
    expect(parse.blocks[1]!.editable).toBe(false);
    expect(parse.doc.child(1).attrs["rawText"]).toBe(slice);
  });

  it("a real marker chip in an arm-3 block is no obstacle: one envelope, one chip", () => {
    const envelope = '<!--@draftmesh{"type":"comment","id":"m-2","author":"maya","payload":{"text":"n"}}-->';
    const slice = `a \\: b ${envelope} c`;
    const parse = parseMarkdownToPm(slice, schema);
    expect(parse.blocks[0]!.editable).toBe(true);
    expect(serializeBlockNode(parse.doc.child(0))).not.toBe(slice);
    const { out, outcomes } = save(parse, typeAfter(parse.doc, 0, " c", "d"));
    expect(outcomes).toEqual([{ kind: "spliced", construct: "paragraph" }]);
    expect(out).toBe(`a \\: b ${envelope} cd`);
  });

  it("a reference-style image whose definition is in another block stays an island, and the span builder agrees", () => {
    // Alone, `![alt][logo]` is text the serializer writes `!\[alt]\[logo]`;
    // in the document it is an image, which that escape would break.
    const source = "Ref style: ![alt][logo] here.\n\n[logo]: https://example.com/logo.png\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[0]!.editable).toBe(false);
    const built = buildPmWithSpans(source, schema);
    expect(compareTopLevel(parse.doc, built.doc).disagreements).toEqual([]);
  });

  it("a link-wrapped image stays an island: the conversion would drop the link (#1455 refuses it)", () => {
    const source = "A link-wrapped [![Alt](a.png)](https://example.com/) image.\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[0]!.editable).toBe(false);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  });
});

describe("a task list is editable since #1457 (arm 1)", () => {
  const source = "# Tasks\n\n- [ ] open item\n- [x] done item\n\nAfter **this** list.\n";

  it("is editable by arm 1, carries its task state, and a no-op save is byte-identical", () => {
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[1]).toMatchObject({ editable: true });
    expect(parse.blocks[1]!.reprojected).toBeUndefined();
    const list = parse.doc.child(1);
    expect([list.child(0).attrs["checked"], list.child(1).attrs["checked"]]).toEqual([false, true]);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  });

  it("an edit elsewhere leaves every byte of the task list unchanged", () => {
    const parse = parseMarkdownToPm(source, schema);
    const { out, outcomes } = save(parse, typeAfter(parse.doc, 2, "After", "!"));
    expect(out).toBe("# Tasks\n\n- [ ] open item\n- [x] done item\n\nAfter! **this** list.\n");
    expect(outcomes).toEqual([{ kind: "spliced", construct: "paragraph" }]);
  });

  it("an edit inside a task item keeps its checkbox", () => {
    const parse = parseMarkdownToPm(source, schema);
    const { out } = save(parse, typeAfter(parse.doc, 1, "open", "!"));
    expect(out).toBe("# Tasks\n\n- [ ] open! item\n- [x] done item\n\nAfter **this** list.\n");
  });

  it("the span builder agrees", () => {
    const parse = parseMarkdownToPm(source, schema);
    const built = buildPmWithSpans(source, schema);
    expect(compareTopLevel(parse.doc, built.doc).disagreements).toEqual([]);
    expect(built.doc.child(1).type.name).toBe("bulletList");
  });
});

describe("an arm-3 block on the save path", () => {
  // Each: a document whose block 1 is accepted by arm 3, the run to edit, and the expected output.
  const CASES: Array<[string, string, string, string]> = [
    [
      "blank lines between list items",
      "# T\n\n- one\n- two\n\n- three\n\nEnd.\n",
      "two",
      "# T\n\n- one\n- twox\n\n- three\n\nEnd.\n",
    ],
    ["an escape", "# T\n\na \\: b and **c**\n\nEnd.\n", "c", "# T\n\na \\: b and **cx**\n\nEnd.\n"],
  ];

  for (const [what, source, anchor, expected] of CASES) {
    describe(what, () => {
      const parse = parseMarkdownToPm(source, schema);
      const block = parse.blocks[1]!;
      const slice = source.slice(block.from, block.to);

      it("is editable, unpinned, and not the serializer's bytes (arm 3)", () => {
        expect(block.editable).toBe(true);
        const node = parse.doc.child(1);
        expect(node.attrs[LEGACY_SERIALIZATION_ATTR]).not.toBe(true);
        expect(serializeBlockNode(node)).not.toBe(slice);
      });

      it("saves byte-identical when untouched (no-op, and an edit in another block)", () => {
        expect(serializeDocument(parse, parse.doc)).toBe(source);
        const { out } = save(parse, typeAfter(parse.doc, 2, "End", "!"));
        expect(out).toBe(source.replace("End.", "End!."));
      });

      it("an edit to one run is spliced: every other byte of the block is unchanged", () => {
        const edited = typeAfter(parse.doc, 1, anchor, "x");
        const { out, outcomes } = save(parse, edited);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]!.kind).toBe("spliced");
        expect(out).toBe(expected);
        // And the bytes load back as the edited block, editable.
        const back = parseMarkdownToPm(out, schema);
        expect(back.blocks[1]!.editable).toBe(true);
        expect(equalIgnoring(back.doc.child(1), edited.child(1))).toBe(true);
      });
    });
  }

  it("a structural edit (a new list item) falls back to the whole block, whose bytes re-project to the edited list", () => {
    const source = "# T\n\n- one\n- two\n\n- three\n\nEnd.\n";
    const parse = parseMarkdownToPm(source, schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    // Split the last item after "three" (Enter), then type into the new item.
    const at = after(parse.doc, 1, "three");
    // The new item's paragraph opens 4 positions on: close paragraph, close item, open item, open paragraph.
    const edited = state.apply(state.tr.split(at, 2).insertText("four", at + 4)).doc;
    expect(edited.child(1).childCount).toBe(4);
    expect(edited.child(1).child(3).textContent).toBe("four");
    const { out, outcomes } = save(parse, edited);
    expect(outcomes).toEqual([{ kind: "fallback", reason: "structure-changed", construct: "bulletList" }]);
    const block = parse.blocks[1]!;
    expect(out.startsWith(source.slice(0, block.from))).toBe(true);
    expect(out.endsWith(source.slice(block.to))).toBe(true);
    const middle = out.slice(block.from, out.length - (source.length - block.to));
    expect(middle).toBe(serializeBlockNode(edited.child(1)));
    const back = reprojectBlock(schema, middle);
    expect(back).not.toBeNull();
    expect(equalIgnoring(back!, edited.child(1))).toBe(true);
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[1]!.editable).toBe(true);
    expect(equalIgnoring(reloaded.doc.child(1), edited.child(1))).toBe(true);
  });
});

// #1455 round 3, OPEN (red by design, found by the round-3 harness I8 check):
// an arm-3 list whose marker is followed by a TAB has its whole-block bytes W
// written with a space, which moves the item's content column from 4 to 2.
// Any fallback (a structural edit here; a bracket, or a trailing-space typed
// run, in the lens) then writes W, and the next indented block, blank-line
// separated or not, is absorbed into the item on reload. On main the block was
// an island. Fix direction (next round, a load-time acceptance design): accept
// an arm-3 block only when W re-parsed inside a window of its neighbours gives
// the same blocks.
// #1455 round 4 found that an arm-3 list whose serializer bytes move an item's
// content column (a tab or wide gap after the marker, an indented marker) can
// absorb or release the next block on reload once a fallback writes them, so
// those lists were islands. #1457 (U3.2) puts each item's lead and gap on the
// model: the serializer writes them back, and every such list is arm 1. A tab
// still has no written form the serializer keeps, so those stay islands.
describe("#1455 round 4 / #1457: a list keeps its content columns", () => {
  for (const [what, source] of [
    ["a tab after the marker, an indented paragraph after", "-\ta\n\n  para\n"],
    ["a tab after the marker, an indented rule on the next line", "-\ta\n  ---\n\nEnd.\n"],
  ] as const) {
    it(`${what}: block 0 is an island and a save after an edit elsewhere keeps every byte of it`, () => {
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks[0]).toMatchObject({ editable: false });
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    });
  }

  for (const [what, source, arm] of [
    ["three spaces after the marker", "-   a\n\n  para\n", 1],
    // `\:` is an escape the serializer does not write: arm 3, its column kept.
    ["an indented list marker", " - a \\: b\n\n  para\n", 3],
    ["a wide ordered marker", "1.   a\n\n   para\n", 1],
    ["a 4-space-indented nested list", "- a\n    - b\n- c\n", 1],
  ] as const) {
    it(`${what}: block 0 is editable (arm ${arm}), and a whole-block rewrite keeps the next block out of the list`, () => {
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks[0]).toMatchObject({ editable: true });
      const slice = source.slice(parse.blocks[0]!.from, parse.blocks[0]!.to);
      expect(acceptConvertedArm(schema, parse.doc.child(0), slice)?.arm).toBe(arm);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
      // The bytes any fallback writes, in the document: the same top-level blocks.
      const written = serializeBlockNode(parse.doc.child(0));
      const rewritten = written + source.slice(parse.blocks[0]!.to);
      expect(parseBlockMdast(rewritten).children.map((c) => c.type)).toEqual(parseBlockMdast(source).children.map((c) => c.type));
    });
  }

  it("a list that keeps its columns is still accepted by arm 3", () => {
    const parse = parseMarkdownToPm("- a \\: b\n- c\n", schema);
    expect(parse.blocks[0]).toMatchObject({ editable: true, reprojected: true });
  });
});

describe("#1455 fix round: arm 3 compares meaning, refuses brackets in text, and is flagged", () => {
  it("acceptConvertedArm reports the arm, and only an arm-3 range is flagged `reprojected`", () => {
    expect(acceptConvertedArm(schema, converted("plain text"), "plain text")?.arm).toBe(1);
    expect(acceptConvertedArm(schema, converted("**a**[**b**](u)"), "**a**[**b**](u)")?.arm).toBe(2);
    expect(acceptConvertedArm(schema, converted("a \\: b"), "a \\: b")?.arm).toBe(3);
    const parse = parseMarkdownToPm("plain text\n\n**a**[**b**](u)\n\na \\: b\n\n<!-- x -->\n", schema);
    expect(parse.blocks.map((b) => [b.editable, b.reprojected ?? false])).toEqual([
      [true, false],
      [true, false],
      [true, true],
      [false, false],
    ]);
  });

  it("the mdast fingerprint ignores positions and list spread, and sees nesting and meaning fields", () => {
    expect(mdastFingerprint(parseBlockMdast("- a\n- b\n\n- c"))).toBe(mdastFingerprint(parseBlockMdast("- a\n\n- b\n\n- c")));
    expect(mdastFingerprint(parseBlockMdast("a \\: b"))).toBe(mdastFingerprint(parseBlockMdast("a : b")));
    expect(mdastFingerprint(parseBlockMdast("**[a](u)**"))).not.toBe(mdastFingerprint(parseBlockMdast("[**a**](u)")));
    expect(mdastFingerprint(parseBlockMdast("[a](u)"))).not.toBe(mdastFingerprint(parseBlockMdast("[a](v)")));
    expect(mdastFingerprint(parseBlockMdast("1. a"))).not.toBe(mdastFingerprint(parseBlockMdast("2. a")));
  });

  // Round 3 flipped the first case: an escaped bracket used to pass (decided
  // by the backslashes before it), but the serializer decides bracket escaping
  // per block, so it may write it back bare and create a reference in the
  // document. Any bracket in a decoded text value now counts.
  it("a bracket in a text value counts in every written form; brackets outside text values do not", () => {
    const check = (slice: string): boolean => hasTextBracket(parseBlockMdast(slice));
    expect(check("a \\[b\\] c")).toBe(true);
    expect(check("a &#91;b&#93; c")).toBe(true);
    expect(check("a [b] c")).toBe(true);
    expect(check("a \\\\[b c")).toBe(true);
    expect(check("x\\] [foo][] y")).toBe(true);
    expect(check("[a \\[b\\] c](u) text")).toBe(true); // link text is text
    expect(check("[link](u) text")).toBe(false); // link syntax is not text
    expect(check("a `x[0]` b")).toBe(false); // inline code
    expect(check('[t](u "a [b]") c')).toBe(false); // a title
    expect(check("![a](http://x.test/[i].png) b")).toBe(false); // an image URL
  });

  it("a block whose serializer bytes re-project to the same PM node but nest differently is an island", () => {
    // `**[a](u)**` is written `[**a**](u)`: one PM text node, bold + link, either way.
    const slice = "**[a](u)** tail";
    const node = converted(slice);
    const written = serializeBlockNode(node);
    expect(written).not.toBe(slice);
    expect(equalIgnoring(reprojectBlock(schema, written)!, node)).toBe(true);
    expect(acceptConverted(schema, node, slice)).toBeNull();
  });
});

// #1455 round-2 re-verify finding (regression): an escaped or entity-encoded
// bracket used to pass arm 3, and the serializer's per-block escaping wrote it
// back bare, so an edit anywhere in the block turned literal text into a
// reference link or footnote call whose definition lives in another block.
// Round 3: any bracket in a text value keeps the block an island, so its bytes
// are never re-serialized and the document's references are unchanged.
describe("#1455 round 3: a bracket in an arm-3 candidate's text keeps it an island", () => {
  function docRefs(md: string): string {
    const out: string[] = [];
    const visit = (n: Nodes): void => {
      if (["link", "linkReference", "image", "imageReference", "footnoteReference"].includes(n.type)) {
        const r = n as unknown as { identifier?: string; url?: string };
        out.push(`${n.type}:${r.identifier ?? r.url ?? ""}`);
      }
      if ("children" in n) for (const c of n.children as Nodes[]) visit(c);
    };
    visit(parseBlockMdast(md));
    return out.sort().join("|");
  }

  const CASES: Array<[string, string, string]> = [
    ["escaped brackets", "a \\[foo\\] &amp; tail end", "[foo]: http://d.test/foo"],
    ["character references", "a &#91;foo&#93; &amp; tail end", "[foo]: http://d.test/foo"],
    ["an escaped footnote call", "a \\[^1\\] &amp; tail end", "[^1]: note"],
    ["escapes the old escape-count guard refused", "a \\[foo\\] &#91;p&#93;&#91;&#93; &#91;q&#93;&#91;&#93; &amp; tail end", "[foo]: http://d.test/foo"],
    ["a bare bracket (a reference in the document)", "a [foo][] &amp; tail end", "[foo]: http://d.test/foo"],
  ];
  for (const [what, block, definition] of CASES) {
    it(`${what}: an island, and an edit to another block keeps every reference of the document`, () => {
      const source = `${block}\n\nOther words.\n\n${definition}\n`;
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks[0]!.editable).toBe(false);
      expect(parse.blocks[0]!.reprojected).toBeUndefined();
      expect(parse.doc.child(0).attrs["rawText"]).toBe(block);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
      const { out } = save(parse, typeAfter(parse.doc, 1, "Other", "x"));
      expect(out).toBe(source.replace("Other words.", "Otherx words."));
      expect(docRefs(out)).toBe(docRefs(source));
    });
  }

  it("a bracket typed into an arm-3 block: the splice's probe refuses the spliced bytes and the whole block is written", () => {
    // The edited run is the bold one; spliced, the block keeps `\:` and holds
    // a bracket in text, which arm 3 refuses on reload, so the probe refuses it.
    const source = "a \\: b and **more**\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[0]!.reprojected).toBe(true);
    const edited = typeAfter(parse.doc, 0, "more", " [b]");
    const { out, outcomes } = save(parse, edited);
    expect(outcomes.map((o) => o.kind)).toEqual(["fallback"]);
    expect(out).toBe(`${serializeBlockNode(edited.child(0))}\n`);
    const back = parseMarkdownToPm(out, schema);
    expect(back.blocks[0]!.editable).toBe(true);
    expect(equalIgnoring(back.doc.child(0), edited.child(0))).toBe(true);
  });
});
