// Issue #170 part 1, headless half: the `image` PM node's parse/serialize
// contract, and the anchor-offset walk that now has to traverse the
// paragraphs it keeps editable.
//
// The golden corpus (golden-corpus/images.md, driven by golden-roundtrip.test
// .ts and golden-suggest-capture.test.ts) is the byte-fidelity GATE; this file
// pins the specific claims that gate cannot express — WHICH forms project to a
// node vs. stay an island, and that a source offset taken across an image is
// exact rather than short by the image's own syntax.
import { describe, it, expect } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { pmPositionToSourceOffset } from "../../src/editor/pm/pm-suggest-payload";
import { pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";

const schema = buildPmSchema();

/** Every `image` node in `doc`, in document order. */
function imageNodes(doc: PMNode): PMNode[] {
  const out: PMNode[] = [];
  doc.descendants((node) => {
    if (node.type.name === "image") out.push(node);
    return true;
  });
  return out;
}

describe("pm image node: projection", () => {
  it("a paragraph containing an image is editable, not an opaque island", () => {
    const source = "See ![Logo](img/logo.png) here.\n";
    const parse = parseMarkdownToPm(source, schema);

    expect(parse.blocks).toHaveLength(1);
    expect(parse.blocks[0]!.editable).toBe(true);
    expect(parse.doc.child(0).type.name).toBe("paragraph");

    const images = imageNodes(parse.doc);
    expect(images).toHaveLength(1);
    expect(images[0]!.attrs["src"]).toBe("img/logo.png");
    expect(images[0]!.attrs["alt"]).toBe("Logo");
    expect(images[0]!.attrs["title"]).toBeNull();
    expect(images[0]!.attrs["rawText"]).toBe("![Logo](img/logo.png)");
  });

  it("carries the title when the source has one, and an empty alt when it has none", () => {
    const withTitle = parseMarkdownToPm('![Alt text](shots/a.png "A title")\n', schema);
    const titled = imageNodes(withTitle.doc)[0]!;
    expect(titled.attrs["title"]).toBe("A title");
    expect(titled.attrs["rawText"]).toBe('![Alt text](shots/a.png "A title")');

    const noAlt = parseMarkdownToPm("![](x.png)\n", schema);
    const bare = imageNodes(noAlt.doc)[0]!;
    expect(bare.attrs["alt"]).toBe("");
    expect(bare.attrs["src"]).toBe("x.png");
  });

  it("the image node is an inline atom — no editable interior, so nothing can desync rawText from what shows", () => {
    const parse = parseMarkdownToPm("A ![a](b.png) B\n", schema);
    const image = imageNodes(parse.doc)[0]!;
    expect(image.isInline).toBe(true);
    expect(image.isAtom).toBe(true);
    expect(image.type.spec.selectable).toBe(true);
    expect(image.content.size).toBe(0);
    expect(image.nodeSize).toBe(1);
  });
});

describe("pm image node: byte-exact serialization", () => {
  // Every one of these is a form the projection claims to reproduce. The
  // no-edit round trip is what md-to-pm.ts's own probe runs to DECIDE
  // editability, so a regression here shows up twice: as a byte diff, and as
  // a paragraph silently demoted back to a locked island.
  const ROUND_TRIPS: Array<[label: string, source: string]> = [
    ["plain", "See ![Logo](img/logo.png) here.\n"],
    ["with title", '![Alt text](shots/a.png "A title")\n'],
    ["empty alt", "![](x.png)\n"],
    ["percent-escaped target", "Look ![a b](shots/a%20b.png) now.\n"],
    ["angle-bracket destination", "![angle](<sp ace.png>)\n"],
    ["beside a link and a mark", "Text **with** ![i](x.png) and a [link](y.md).\n"],
    ["image-only paragraph", "![](assets/spacer.png)\n"],
    ["remote", "![remote](https://example.com/x.png)\n"],
    ["inline data uri", "![dot](data:image/png;base64,iVBORw0KGgo=)\n"],
    ["two in one paragraph", "![one](a.png) then ![two](b.png).\n"],
    ["inside a list item", "- item with ![an image](img/li.png) inside\n"],
    ["inside a blockquote", "> quoted ![image](img/q.png) here\n"],
  ];

  for (const [label, source] of ROUND_TRIPS) {
    it(`round-trips byte-for-byte: ${label}`, () => {
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks.every((b) => b.editable)).toBe(true);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    });
  }

  it("serializes from rawText, so a normalizing re-derivation could not silently replace the author's bytes", () => {
    const parse = parseMarkdownToPm("![angle](<sp ace.png>)\n", schema);
    expect(serializeBlockNode(parse.doc.child(0))).toBe("![angle](<sp ace.png>)");
  });

  it("editing prose around an image re-emits the image's exact source bytes", () => {
    const source = "See ![a b](shots/a%20b.png) here.\n";
    const parse = parseMarkdownToPm(source, schema);
    const paragraph = parse.doc.child(0);
    // Rebuild the paragraph with an extra word before the image — a new node
    // identity, so pm-serialize.ts re-serializes this block rather than
    // emitting the original slice verbatim.
    const edited = schema.nodes.doc!.createChecked(null, [
      schema.nodes.paragraph!.createChecked(null, [
        schema.text("Now see "),
        ...(() => {
          const kids: PMNode[] = [];
          paragraph.content.forEach((child, _offset, index) => {
            if (index > 0) kids.push(child);
          });
          return kids;
        })(),
      ]),
    ]);
    expect(serializeDocument(parse, edited)).toBe("Now see ![a b](shots/a%20b.png) here.\n");
  });
});

describe("pm image node: what deliberately stays an opaque island", () => {
  it("a reference-style image keeps degrading its paragraph (its definition lives in another block)", () => {
    const source = "Ref style: ![alt][logo-ref]\n\n[logo-ref]: img/logo.png\n";
    const parse = parseMarkdownToPm(source, schema);

    expect(parse.blocks[0]!.editable).toBe(false);
    expect(parse.doc.child(0).type.name).toBe("opaqueBlock");
    expect(parse.doc.child(0).attrs["rawText"]).toBe("Ref style: ![alt][logo-ref]");
    expect(imageNodes(parse.doc)).toHaveLength(0);
    // Still byte-safe, which is the whole point of the island.
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  });

  it("an HTML <img> tag is not a markdown image: an editable paragraph holding an htmlInline atom (#1456)", () => {
    const source = 'Raw <img src="x.png"> tag.\n';
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[0]!.editable).toBe(true);
    expect(parse.doc.child(0).type.name).toBe("paragraph");
    expect(imageNodes(parse.doc)).toHaveLength(0);
    const atoms: string[] = [];
    parse.doc.descendants((node) => {
      if (node.type.name === "htmlInline") atoms.push(String(node.attrs["rawText"]));
      return true;
    });
    expect(atoms).toEqual(['<img src="x.png">']);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  });

  it("an image carrying an INHERITED MARK degrades — the node is created without marks", () => {
    // `convertInlines` builds the image with `createChecked(attrs)` and does
    // NOT pass the accumulated `marks` down, exactly like `markerChip` and
    // `hardBreak`. So a link-wrapped or emphasis-wrapped image loses its
    // enclosing mark, the serialized block no longer reproduces the source,
    // and the round-trip probe degrades the whole paragraph — byte-safe, and
    // the same island these paragraphs were before #170.
    //
    // This is pinned rather than left implicit because the obvious "fix"
    // (threading `marks` into `createChecked`) makes the block EDITABLE while
    // `leafToPhrasing` still emits nothing but `rawText`, and the failure mode
    // of getting that half-done is losing the enclosing syntax from the file.
    for (const source of [
      "A link-wrapped [![Alt](a.png)](https://example.com/) image.\n",
      "Inside **strong ![Alt](a.png) text** here.\n",
      "Inside *emphasis ![Alt](a.png) text* here.\n",
    ]) {
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks[0]!.editable, source).toBe(false);
      expect(imageNodes(parse.doc), source).toHaveLength(0);
      expect(serializeDocument(parse, parse.doc), source).toBe(source);
    }
  });
});

describe("pm image node: anchor offsets across an image", () => {
  // THE data-correctness claim. Before this node existed an image paragraph
  // was always an island, so computeOffset bailed at its `!block.editable`
  // guard and anchoring there failed CLOSED. Now the walk traverses it, and
  // an image that contributed 0 width (or its alt text) would undercount every
  // position after it — an error that lands in the `spliceByteOffset` and
  // `quote` WRITTEN INTO A MARKER, not merely on screen.
  const source = "See ![Logo](img/logo.png) plus tail.\n";
  const parse = parseMarkdownToPm(source, schema);

  it("a position AFTER the image maps to its exact source offset", () => {
    // paragraph starts at PM pos 1: "See " (4) + image atom (1) + " plus tail."
    const afterImage = 1 + "See ".length + 1;
    const mapped = pmPositionToSourceOffset(parse.doc, afterImage, parse);
    expect(mapped).not.toBeNull();
    expect(mapped!.offset).toBe(source.indexOf(" plus tail."));
    expect(source.slice(0, mapped!.offset)).toBe("See ![Logo](img/logo.png)");
  });

  it("a selection spanning the image yields the VERBATIM source quote, image syntax included", () => {
    const from = 1;
    const to = 1 + "See ".length + 1 + " plus".length;
    const result = pmSelectionToAnchor(parse.doc, from, to, parse);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("See ![Logo](img/logo.png) plus");
    expect(result.hint.spliceByteOffset).toBe(0);
  });

  it("selecting the image alone quotes exactly its own source span", () => {
    const from = 1 + "See ".length;
    const to = from + 1;
    const result = pmSelectionToAnchor(parse.doc, from, to, parse);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("![Logo](img/logo.png)");
    expect(result.hint.spliceByteOffset).toBe(source.indexOf("![Logo]"));
  });

  it("v1 LIMITATION, pinned: an image is a suggest-capture region boundary, like every other inline atom", () => {
    // pm-suggest-regions.ts breaks a pending run at any non-text inline child
    // (`!child.isText`), which the markerChip atom has always relied on. The
    // image atom inherits that rule unchanged — deliberately: this change does
    // not touch the capture pipeline or the resumeDrain seam. The consequence
    // is that a suggest-mode type-over sweeping across an image flushes as TWO
    // pending regions rather than one, so it posts two suggestion cards. That
    // is honest (neither half claims to edit the image) but it is a limitation,
    // not a design goal — pinned here so a future change to it is deliberate.
    const parse = parseMarkdownToPm("left ![L](a.png) right\n", schema);
    const del = schema.marks.suggestDel!.create();
    const paragraph = parse.doc.child(0);
    const kids: PMNode[] = [];
    paragraph.content.forEach((child) => {
      kids.push(child.isText ? child.mark([del]) : child);
    });
    const doc = schema.nodes.doc!.createChecked(null, [schema.nodes.paragraph!.createChecked(null, kids)]);

    const regions = scanPendingRegions(doc);
    expect(regions).toHaveLength(2);
    expect(regions[0]!.segments.map((s) => s.text).join("")).toBe("left ");
    expect(regions[1]!.segments.map((s) => s.text).join("")).toBe(" right");
  });

  it("the walk stays exact with TWO images in one paragraph", () => {
    const twoSource = "![one](a.png) mid ![two](bbbb.png) tail\n";
    const twoParse = parseMarkdownToPm(twoSource, schema);
    const afterSecond = 1 + 1 + " mid ".length + 1;
    const mapped = pmPositionToSourceOffset(twoParse.doc, afterSecond, twoParse);
    expect(mapped).not.toBeNull();
    expect(mapped!.offset).toBe(twoSource.indexOf(" tail"));
  });
});
