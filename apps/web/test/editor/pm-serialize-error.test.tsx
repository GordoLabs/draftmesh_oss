// @vitest-environment jsdom
//
// Defensive error-contract coverage for the PM->markdown serialize path
// (pm-block-serialize.ts / pm-serialize.ts). Three things live here:
//
// 1. Unit-level proof that serializeBlockNode throws PmSerializeError (not a
//    plain Error) for a node/mark type it has no conversion for, carrying
//    the right kind/typeName — exercised against a tiny throwaway schema
//    built directly from prosemirror-model, not the real Phase 2a schema
//    (which is curated to only expose types this file DOES handle — see
//    pm-schema.ts's pmExtensions() — so an unsupported type isn't reachable
//    there at all).
// 2. A schema-parity guard: builds the REAL Phase 2a schema and asserts
//    every node/mark type it exposes serializes without throwing. This is
//    the test that fails if someone adds a schema extension without wiring
//    up the corresponding serializer support.
// 3. A paste-shape guard: parses a rich, deeply-nested HTML fragment through
//    the real schema's DOMParser (as a browser paste would) and asserts the
//    real serializeDocument handles the unusual-but-in-schema nesting
//    without throwing.

import { describe, it, expect } from "vitest";
import { getSchema } from "@tiptap/core";
import { DOMParser as PmDOMParser, Schema } from "@tiptap/pm/model";

import { serializeBlockNode, PmSerializeError } from "../../src/editor/pm/pm-block-serialize";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import type { ParseResult } from "../../src/editor/pm/md-to-pm";
import { pmExtensions } from "../../src/editor/pm/pm-schema";

describe("PmSerializeError: unsupported node/mark types throw the typed error", () => {
  // A tiny throwaway schema with one node type and one mark type that
  // pm-block-serialize.ts has no conversion for — proves the `default:`
  // branches throw PmSerializeError (not a plain Error) with the right
  // kind/typeName, without needing to find a real markdown construct that
  // reaches an unsupported case (the real schema never exposes one).
  const tinySchema = new Schema({
    nodes: {
      doc: { content: "block+" },
      paragraph: { group: "block", content: "inline*" },
      text: { group: "inline" },
      strangeBlock: { group: "block" },
    },
    marks: {
      strangeMark: {},
    },
  });

  it("throws PmSerializeError(kind: \"node\") for a node type outside convertBlockNode's switch", () => {
    const node = tinySchema.nodes["strangeBlock"]!.createAndFill();
    expect(node).not.toBeNull();

    let caught: unknown;
    try {
      serializeBlockNode(node!);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PmSerializeError);
    expect((caught as PmSerializeError).kind).toBe("node");
    expect((caught as PmSerializeError).typeName).toBe("strangeBlock");
  });

  it("throws PmSerializeError(kind: \"mark\") for a mark type outside wrapMark's switch", () => {
    const mark = tinySchema.marks["strangeMark"]!.create();
    const paragraph = tinySchema.nodes["paragraph"]!.createChecked(null, [
      tinySchema.text("hi", [mark]),
    ]);

    let caught: unknown;
    try {
      serializeBlockNode(paragraph);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PmSerializeError);
    expect((caught as PmSerializeError).kind).toBe("mark");
    expect((caught as PmSerializeError).typeName).toBe("strangeMark");
  });
});

describe("Schema-parity guard: every real schema node/mark type serializes without throwing", () => {
  const schema = getSchema(pmExtensions());

  // listItem is never a standalone top-level dispatch target for
  // serializeBlockNode — it's only reachable via convertList/convertListItem
  // when its PARENT bulletList/orderedList is serialized. Its own required
  // content model ("paragraph block*") means createAndFill() on
  // bulletList/orderedList below already constructs (and, through this
  // loop's assertion, serializes) one — so this isn't an untested gap, just
  // not a type this loop calls serializeBlockNode on DIRECTLY, which would
  // fail for a reason unrelated to serializer completeness (listItem was
  // never meant to be a top-level dispatch target in the first place).
  // #1172 Unit 4: the same holds for a table's rows and cells, reached only
  // through their table (whose createAndFill() builds one of each).
  const SKIP = new Set(["doc", "text", "listItem", "tableRow", "tableHeaderCell", "tableCell"]);

  for (const name of Object.keys(schema.nodes)) {
    if (SKIP.has(name)) continue;
    const type = schema.nodes[name]!;

    it(`node type "${name}" serializes without throwing`, () => {
      const instance = type.createAndFill();
      expect(instance).not.toBeNull();
      // Inline (leaf) node types (hardBreak, markerChip) are never top-level
      // doc children — wrap in a paragraph so this exercises the real path
      // they're actually reached through (leafToPhrasing/groupInlines), not
      // a call shape convertBlockNode was never meant to accept.
      const target = type.isInline ? schema.nodes["paragraph"]!.createChecked(null, [instance!]) : instance!;
      expect(() => serializeBlockNode(target)).not.toThrow();
    });
  }

  for (const name of Object.keys(schema.marks)) {
    const markType = schema.marks[name]!;

    it(`mark type "${name}" serializes without throwing`, () => {
      const attrs = name === "link" ? { href: "https://example.com" } : undefined;
      const mark = markType.create(attrs);
      const paragraph = schema.nodes["paragraph"]!.createChecked(null, [schema.text("x", [mark])]);
      expect(() => serializeBlockNode(paragraph)).not.toThrow();
    });
  }
});

describe("Paste-shape guard: an unusual-but-in-schema nested paste round-trips through the real serializer", () => {
  it("bold-in-italic-with-a-link inside a list item, plus a heading, serializes without throwing", () => {
    const schema = getSchema(pmExtensions());
    const html =
      '<p><strong><em>bold-italic <a href="https://x">link</a></em></strong></p>' +
      "<ul><li><p>item <strong>b</strong></p></li></ul>" +
      "<h2>h</h2>";

    const container = document.createElement("div");
    container.innerHTML = html;
    const parsedDoc = PmDOMParser.fromSchema(schema).parse(container);

    // serializeDocument needs a ParseResult; the empty-source shape (blocks:
    // [], source: "") makes every top-level child of the current doc
    // classify as NEW (see pm-serialize.ts's "Empty-source exception"
    // comment), so each is serialized directly via serializeBlockNode —
    // exactly what this guard wants to exercise against real DOM-parsed
    // content rather than markdown-parsed content.
    const emptyDoc = schema.nodes["doc"]!.createAndFill()!;
    const parse: ParseResult = { doc: emptyDoc, blocks: [], source: "" };

    let output = "";
    expect(() => {
      output = serializeDocument(parse, parsedDoc);
    }).not.toThrow();
    expect(output).toContain("bold-italic");
    expect(output).toContain("link");
    expect(output).toContain("item");
    expect(output).toContain("h");
  });
});
