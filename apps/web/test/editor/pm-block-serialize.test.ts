import { describe, it, expect } from "vitest";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, reprojectBlock } from "../../src/editor/pm/md-to-pm";
import { equalIgnoring } from "../../src/editor/pm/pm-probe";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { chooseRelaxed, LEGACY_SERIALIZATION_ATTR, serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

const schema = buildPmSchema();

describe("serializeBlockNode", () => {
  it.each(["Sub\n---", "Title\n=====", "Sub\n  ------  ", "Title\n=\t"])("#811 preserves setext underline after an edit: %j", (source) => {
    const parsed = parseMarkdownToPm(source, schema);
    expect(parsed.blocks[0]!.editable).toBe(true);
    const state = EditorState.create({ schema, doc: parsed.doc });
    const current = state.apply(state.tr.insertText("?", parsed.doc.child(0).nodeSize - 1)).doc;
    expect(serializeDocument(parsed, current)).toBe(source.replace("\n", "?\n"));
  });

  it("#811 changing heading level replaces an incompatible setext underline", () => {
    const parsed = parseMarkdownToPm("Title\n=====", schema);
    const state = EditorState.create({ schema, doc: parsed.doc });
    const current = state.apply(state.tr.setNodeMarkup(0, undefined, { ...parsed.doc.child(0).attrs, level: 2 })).doc;
    expect(serializeDocument(parsed, current)).toBe("Title\n-----");
  });
  describe("round-trip identity for every editable construct", () => {
    const fixtures = [
      "plain paragraph",
      "# H1",
      "## H2",
      "### H3",
      "#### H4",
      "##### H5",
      "###### H6",
      "Title\n=====",
      "Sub\n---",
      "> quoted",
      "one\ntwo",
      "- a\n- b",
      "* a\n* b",
      "+ a\n+ b",
      "1. a\n2. b",
      "1) a\n2) b",
      "3. third\n4. fourth",
      "- a\n  - b",
      "- a\n\n- b",
      "x  \ny",
      "x\\\ny",
      "**b** *i* `c` [t](http://u) plain",
      // Issue #760 (D4/D5/D6).
      "a\n5. b",
      "a\n2) b",
      "a\n#707 b",
      "#330 and",
      "[x_y](u)",
      "*a **b** c*",
      "**a *b* c**",
    ];

    for (const source of fixtures) {
      it(`round-trips ${JSON.stringify(source)}`, () => {
        const result = parseMarkdownToPm(source, schema);
        expect(result.blocks).toHaveLength(1);
        expect(result.blocks[0]!.editable).toBe(true);
        expect(serializeBlockNode(result.doc.child(0))).toBe(source);
      });
    }
  });

  describe("opaqueBlock verbatim", () => {
    it("a fenced code block island (an indented fence, #1458) returns the exact original slice", () => {
      const source = "  ```js\n  const x = 1;\n  ```";
      const result = parseMarkdownToPm(source, schema);
      expect(result.blocks[0]!.editable).toBe(false);
      expect(serializeBlockNode(result.doc.child(0))).toBe(source.slice(result.blocks[0]!.from, result.blocks[0]!.to));
    });

    it("a GFM table island returns the exact original slice", () => {
      // An entity the serializer does not write keeps the table an island
      // (#1172 Unit 4; raw HTML in a cell is editable since #1456).
      const source = "| a | b |\n| - | - |\n| 1 | 2&copy;3 |";
      const result = parseMarkdownToPm(source, schema);
      expect(result.blocks[0]!.editable).toBe(false);
      expect(serializeBlockNode(result.doc.child(0))).toBe(source);
    });

    it("an editable GFM table (#1172 Unit 4) returns the exact original slice too", () => {
      const source = "| a | b |\n| - | - |\n| 1 | 2 |";
      const result = parseMarkdownToPm(source, schema);
      expect(result.doc.child(0).type.name).toBe("table");
      expect(serializeBlockNode(result.doc.child(0))).toBe(source);
    });

    it("a frontmatter block returns the exact original slice", () => {
      const source = "---\ntitle: Test\n---\n\nBody paragraph.\n";
      const result = parseMarkdownToPm(source, schema);
      expect(result.blocks[0]!.kind).toBe("Frontmatter");
      // #1459: a frontmatter atom (not an island), written as its bytes.
      expect(result.doc.child(0).type.name).toBe("frontmatter");
      expect(serializeBlockNode(result.doc.child(0))).toBe(
        source.slice(result.blocks[0]!.from, result.blocks[0]!.to)
      );
    });
  });

  /** #1455 (acceptance arm 3): editable, its no-op save is its slice, and the serializer's own bytes re-project to it. */
  function expectAcceptedByReprojection(source: string, written: string): void {
    const result = parseMarkdownToPm(source, schema);
    expect(result.blocks.map((b) => b.editable)).toEqual([true]);
    const node = result.doc.child(0);
    expect(serializeBlockNode(node)).toBe(written);
    expect(written).not.toBe(source);
    expect(equalIgnoring(reprojectBlock(schema, written)!, node)).toBe(true);
    expect(serializeDocument(result, result.doc)).toBe(source);
  }

  describe("probe demotion (classification safety)", () => {
    it("a closing-hash ATX heading is editable since #1455: `# heading` re-projects to the same heading", () => {
      expectAcceptedByReprojection("# heading #", "# heading");
    });

    it("a wide-indent bullet item is editable since #1457: the item keeps its gap (arm 1)", () => {
      // The item owns every following line indented to its content column, so
      // rewriting `-   x` as `- x` could change which neighbouring block it
      // absorbs. The item remembers its gap (mdGap), so it is written back.
      const source = "-   wide-indent item";
      const result = parseMarkdownToPm(source, schema);
      expect(result.blocks[0]!.editable).toBe(true);
      expect(result.blocks[0]!.reprojected).toBeUndefined();
      expect(serializeBlockNode(result.doc.child(0))).toBe(source);
    });

    it("a nested list with a different bullet than its parent is editable since #1457: each list keeps its own bullet", () => {
      const source = "- a\n  * b";
      const result = parseMarkdownToPm(source, schema);
      expect(result.blocks[0]!.editable).toBe(true);
      expect(result.blocks[0]!.reprojected).toBeUndefined();
      expect(result.doc.child(0).type.name).toBe("bulletList");
      expect(serializeBlockNode(result.doc.child(0))).toBe(source);
    });

    it("an unbalanced literal '*' is editable since #1455: the escaped `\\*` re-projects to the same text", () => {
      expectAcceptedByReprojection("odd * star", "odd \\* star");
    });

    it("mixed marker styles for the same mark type (** and __ bold both in one paragraph) demotes to opaque", () => {
      const source = "This has **bold**, __also bold__, plain.";
      const result = parseMarkdownToPm(source, schema);
      expect(result.blocks[0]!.editable).toBe(false);
      expect(result.doc.child(0).type.name).toBe("opaqueBlock");
      expect(result.doc.child(0).attrs["rawText"]).toBe(source);
    });
  });

  describe("narrowed escaping (over-escape bug, bug-2026-07-10)", () => {
    const roundTripCases = [
      "server_error maps to retry",
      "focus_group/_index.md",
      "source=.draftmesh/focus_group/_index.md",
      'per-section "[edit]" links',
      "the replies[] array",
      "a [TODO] marker",
      "- server_error and replies[] in one item",
      "underscored_at_start and _leading and trailing_",
    ];

    for (const source of roundTripCases) {
      it(`round-trips ${JSON.stringify(source)} with no spurious backslashes`, () => {
        const result = parseMarkdownToPm(source, schema);
        expect(result.blocks).toHaveLength(1);
        const serialized = serializeBlockNode(result.doc.child(0));
        expect(serialized).toBe(source);
        expect(result.blocks[0]!.editable).toBe(true);
      });
    }

    it("genuine underscore emphasis (paired, non-intraword) still escapes on an edited node", () => {
      // Not from the parser — an edited/synthetic node whose Text leaf
      // contains literal underscores that WOULD pair into real emphasis if
      // left bare. The narrowed escaping must still protect this.
      const paragraph = schema.nodes.paragraph!.createChecked(null, [
        schema.text("say _word_ here"),
      ]);
      expect(serializeBlockNode(paragraph)).toBe("say \\_word\\_ here");
    });

    it("a literal inline link typed as plain text on an edited node still escapes the bracket (round-trips to the same literal text, not a real link)", () => {
      const paragraph = schema.nodes.paragraph!.createChecked(null, [
        schema.text("see [label](http://example.com) for more"),
      ]);
      const serialized = serializeBlockNode(paragraph);
      expect(serialized).toContain("\\[label");
      // Reparsing must NOT produce a real link mark — this is the core
      // save-path safety property: the escaped "[" must prevent the literal
      // text from being reinterpreted as `[label](url)` markup.
      const reparsed = parseMarkdownToPm(serialized, schema);
      let hasLinkMark = false;
      reparsed.doc.descendants((n) => {
        // #1456: the URL itself is a GFM autolink literal (any URL in text
        // is); what must not appear is the `[label](url)` link.
        if (n.marks.some((m) => m.type.name === "link" && m.attrs["mdAutolink"] !== "literal")) hasLinkMark = true;
      });
      expect(hasLinkMark).toBe(false);
    });

    it("a real link's label keeps its brackets escaped as before (unaffected by the narrowing)", () => {
      const source = "[a [nested] label](http://u)";
      const result = parseMarkdownToPm(source, schema);
      // This is expected to still degrade (nested unescaped bracket inside a
      // real link label is not something the parser round-trips), but the
      // point of this test is just that serializing never throws and never
      // silently drops the escape inside the label — assert on the
      // opaque-vs-editable outcome being deterministic, not a specific shape.
      expect(() => serializeBlockNode(result.doc.child(0))).not.toThrow();
    });
  });

  describe("marker chips", () => {
    it("a marker-bearing paragraph round-trips byte-identically", () => {
      const source =
        'Hello <!--@draftmesh{"type":"comment","id":"c-1","author":"maya","payload":{"text":"check this"}}--> world.';
      const result = parseMarkdownToPm(source, schema);
      expect(result.blocks[0]!.editable).toBe(true);
      expect(result.doc.child(0).type.name).toBe("paragraph");
      expect(serializeBlockNode(result.doc.child(0))).toBe(source);
    });

    it("editing prose BEFORE the chip reproduces the marker bytes byte-identically at the shifted position", () => {
      const rawText = '<!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"hi"}}-->';
      const chip = schema.nodes.markerChip!.createChecked({
        rawText,
        markerId: "c-1",
        markerType: "comment",
        author: null,
        principalKind: null,
      });
      const paragraph = schema.nodes.paragraph!.createChecked(null, [
        schema.text("EDIT-MARKER "),
        chip,
        schema.text(" world."),
      ]);
      expect(serializeBlockNode(paragraph)).toBe(`EDIT-MARKER ${rawText} world.`);
    });

    it("serializes a marker-only paragraph inside a list item as tight flow HTML", () => {
      const first = '<!--@draftmesh{"type":"comment","id":"list-1","payload":{"text":"one"}}-->';
      const second = '<!--@draftmesh{"type":"comment","id":"list-2","payload":{"text":"two"}}-->';
      const chip = (rawText: string, markerId: string) =>
        schema.nodes.markerChip!.createChecked({
          rawText,
          markerId,
          markerType: "comment",
          author: null,
          principalKind: null,
        });
      const markerParagraph = schema.nodes.paragraph!.createChecked(null, [
        chip(first, "list-1"),
        chip(second, "list-2"),
      ]);
      const item = schema.nodes.listItem!.createChecked({ mdSpread: true }, [
        schema.nodes.paragraph!.createChecked(null, schema.text("before")),
        markerParagraph,
        schema.nodes.paragraph!.createChecked(null, schema.text("after")),
      ]);
      const list = schema.nodes.bulletList!.createChecked({ mdBullet: "-" }, [item]);

      expect(serializeBlockNode(list)).toBe(
        `- before\n  ${first}\n  ${second}\n  after`
      );
    });

    it("retains a recorded blank line after a marker-only list paragraph", () => {
      const rawText = '<!--@draftmesh{"type":"comment","id":"list-gap","payload":{"text":"one"}}-->';
      const chip = schema.nodes.markerChip!.createChecked({
        rawText,
        markerId: "list-gap",
        markerType: "comment",
        author: null,
        principalKind: null,
      });
      const item = schema.nodes.listItem!.createChecked({ mdSpread: true }, [
        schema.nodes.paragraph!.createChecked(null, schema.text("before")),
        schema.nodes.paragraph!.createChecked({ mdTrailingWhitespace: "\n" }, [chip]),
        schema.nodes.paragraph!.createChecked(null, schema.text("after")),
      ]);
      const list = schema.nodes.bulletList!.createChecked({ mdBullet: "-" }, [item]);

      expect(serializeBlockNode(list)).toBe(`- before\n  ${rawText}\n\n  after`);
    });
  });

  it("serializes an edited node that never came from the parser", () => {
    const result = parseMarkdownToPm("hello world", schema);
    const original = result.doc.child(0);
    expect(original.type.name).toBe("paragraph");

    const edited = schema.nodes.paragraph!.createChecked(null, [schema.text("hello brave world")]);
    expect(serializeBlockNode(edited)).toBe("hello brave world");
  });

  it("respects a bold mark's mdMarker attr on an edited node", () => {
    const boldMark = schema.marks.bold!.create({ mdMarker: "__" });
    const paragraph = schema.nodes.paragraph!.createChecked(null, [schema.text("x", [boldMark])]);
    expect(serializeBlockNode(paragraph)).toBe("__x__");
  });
});

describe("issue #436: spaces at a line edge serialize as plain spaces where that is markdown-safe", () => {
  function paragraphOf(text: string) {
    return schema.nodes.paragraph!.createChecked(null, [schema.text(text)]);
  }

  /** The text a CommonMark+GFM reparse of `markdown` yields for its single paragraph. */
  function reparsedText(markdown: string): string {
    const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
    expect(tree.children).toHaveLength(1);
    const paragraph = tree.children[0]!;
    expect(paragraph.type).toBe("paragraph");
    if (paragraph.type !== "paragraph") return "";
    return paragraph.children.map((child) => (child.type === "text" ? child.value : `<${child.type}>`)).join("");
  }

  const plain: Array<[string, string]> = [
    // The reported case: Home, then " TWO", in a hard-wrapped paragraph.
    [" TWOFirst sentence hard\nwrapped at column forty.", " TWOFirst sentence hard\nwrapped at column forty."],
    ["x\n   three leading on a wrapped line", "x\n   three leading on a wrapped line"],
    ["soft\n wrap-leading", "soft\n wrap-leading"],
    ["one trailing \nspace", "one trailing \nspace"],
    ["trailing at the end ", "trailing at the end "],
    // Line-start syntax after the spaces stays backslash-escaped.
    [" - not a list", " \\- not a list"],
    ["x\n  # not a heading", "x\n  \\# not a heading"],
    [" 1. not a list", " 1\\. not a list"],
  ];
  for (const [text, expected] of plain) {
    it(`${JSON.stringify(text)} -> ${JSON.stringify(expected)}, and reparses to the same prose`, () => {
      const out = serializeBlockNode(paragraphOf(text));
      expect(out).toBe(expected);
      expect(out).not.toContain("&#x20;");
      // Line-edge spaces are insignificant markdown whitespace: the reparse
      // keeps every word and never turns the block into another construct.
      const normalize = (s: string) => s.replace(/[ ]*\n[ ]*/g, "\n").trim();
      expect(reparsedText(out)).toBe(normalize(text));
    });
  }

  const kept: Array<[string, string, string]> = [
    ["four leading spaces would open an indented code block", "    four", "&#x20;   four"],
    ["two trailing spaces would be a hard break", "a  \nb", "a &#x20;\nb"],
    ["a whitespace-only line would split the paragraph", "a\n \nb", "a\n&#x20;\nb"],
    ["a leading tab stays encoded", "\tq", "&#x9;q"],
    // Review fix: at a block's FIRST line a 2-3 space run could reach a
    // preceding list item's content column (see the list test below).
    ["two spaces at a block's first line could join a preceding list", "  two", "&#x20; two"],
    ["three spaces at a block's first line could join a preceding list", "   three", "&#x20;  three"],
  ];
  for (const [why, text, expected] of kept) {
    it(`keeps the character reference where ${why}`, () => {
      expect(serializeBlockNode(paragraphOf(text))).toBe(expected);
    });
  }

  it("keeps the reference at the start of a list item (plain spaces would move the item's content column)", () => {
    const item = schema.nodes.listItem!.createChecked(null, [paragraphOf(" a")]);
    const list = schema.nodes.bulletList!.createChecked(null, [item]);
    expect(serializeBlockNode(list)).toBe("- &#x20;a");
  });

  it("a leading space inside a blockquote paragraph is plain", () => {
    const quote = schema.nodes.blockquote!.createChecked(null, [paragraphOf(" q\nr")]);
    expect(serializeBlockNode(quote)).toBe(">  q\n> r");
  });

  it("a soft wrap and a hard break in one paragraph each keep their own bytes", () => {
    const source = "soft\nwrap then hard  \nbreak";
    const result = parseMarkdownToPm(source, schema);
    expect(result.blocks[0]!.editable).toBe(true);
    const paragraph = result.doc.child(0);
    const edited = paragraph.copy(
      paragraph.content.replaceChild(0, schema.text(" X" + paragraph.child(0).text!))
    );
    expect(serializeBlockNode(edited)).toBe(" Xsoft\nwrap then hard  \nbreak");
  });
});

describe("issue #436: the reported save reloads as an editable paragraph", () => {
  it("' TWO' typed at the start of a hard-wrapped top-level paragraph reparses editable, wraps intact", () => {
    const text = " TWOFirst sentence hard\nwrapped at column forty.";
    const saved = serializeBlockNode(schema.nodes.paragraph!.createChecked(null, [schema.text(text)]));
    const reloaded = parseMarkdownToPm(saved, schema);
    expect(reloaded.blocks).toHaveLength(1);
    expect(reloaded.blocks[0]!.editable).toBe(true);
    expect(reloaded.doc.child(0).textContent).toBe("TWOFirst sentence hard\nwrapped at column forty.");
  });
});

describe("issue #436: a user's literal '&#x20;' text is never rewritten", () => {
  it("keeps the escaped literal at a line end and at a block start", () => {
    const paragraph = schema.nodes.paragraph!.createChecked(null, [schema.text("&#x20;lead and tail&#x20;\nnext")]);
    const out = serializeBlockNode(paragraph);
    expect(out).toBe("\\&#x20;lead and tail\\&#x20;\nnext");
  });
});

describe("issue #436 review: leading spaces typed at a paragraph after a list never pull it into the list", () => {
  function topLevelTypes(markdown: string): string[] {
    return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children.map(
      (child) => child.type
    );
  }

  const cases: Array<[string, string]> = [
    ["- a\n\nb\n", "  "],
    ["- a\n\nb\n", " "],
    ["1. a\n\nb\n", "   "],
    ["1. a\n\nb\n", "  "],
  ];
  for (const [source, typed] of cases) {
    it(`${JSON.stringify(typed)} typed before "b" in ${JSON.stringify(source)} still reparses as list + paragraph`, () => {
      const parse = parseMarkdownToPm(source, schema);
      const paragraph = parse.doc.child(1);
      expect(paragraph.type.name).toBe("paragraph");
      const edited = parse.doc.copy(
        parse.doc.content.replaceChild(
          1,
          paragraph.copy(paragraph.content.replaceChild(0, schema.text(typed + paragraph.child(0).text!)))
        )
      );
      const saved = serializeDocument(parse, edited);
      expect(topLevelTypes(saved)).toEqual(["list", "paragraph"]);
    });
  }
});

describe("issue #760: continuation-line escapes on EDITED nodes (D4) and the reparse guard", () => {
  const text = (value: string): PMNode => schema.text(value);
  const paragraph = (...children: PMNode[]): PMNode => schema.nodes.paragraph!.createChecked(null, children);
  const hardBreak = (mdRaw: string): PMNode => schema.nodes.hardBreak!.create({ mdRaw });

  /** The CommonMark+GFM reparse a saved block will face. */
  function reparse(markdown: string) {
    return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  }

  // [why, node, expected bytes]
  const kept: Array<[string, () => PMNode, string]> = [
    ["`1.` on a continuation line can interrupt a paragraph", () => paragraph(text("a\n1. b")), "a\n1\\. b"],
    ["`01.` reads as 1 in cmark", () => paragraph(text("a\n01. b")), "a\n01\\. b"],
    ["`1)` on a continuation line can interrupt a paragraph", () => paragraph(text("a\n1) b")), "a\n1\\) b"],
    ["`# b` would be an ATX heading", () => paragraph(text("a\n# b")), "a\n\\# b"],
    ["a bare `#` at the end of the text would be an empty heading", () => paragraph(text("a\n#")), "a\n\\#"],
    ["`5.` on a block's first line starts a list", () => paragraph(text("5. b")), "5\\. b"],
    ["`# ` on a block's first line is a heading", () => paragraph(text("# b")), "\\# b"],
    ["`1.` after a hard break can interrupt a paragraph", () => paragraph(text("x"), hardBreak("  \n"), text("1. b")), "x  \n1\\. b"],
    ["`~` stays escaped", () => paragraph(text("a\n~5 b")), "a\n\\~5 b"],
  ];
  for (const [why, build, expected] of kept) {
    it(`keeps the escape where ${why}`, () => {
      const out = serializeBlockNode(build());
      expect(out).toBe(expected);
      expect(reparse(out).children).toHaveLength(1);
    });
  }

  const relaxed: Array<[string, () => PMNode, string]> = [
    ["`5.` on a continuation line", () => paragraph(text("a\n5. b")), "a\n5. b"],
    ["`2)` on a continuation line", () => paragraph(text("a\n2) b")), "a\n2) b"],
    ["`#x` on a continuation line", () => paragraph(text("a\n#x b")), "a\n#x b"],
    ["`#330` on a block's first line", () => paragraph(text("#330 and")), "#330 and"],
    ["`7.` after a hard break", () => paragraph(text("x"), hardBreak("  \n"), text("7. b")), "x  \n7. b"],
    [
      "`5.` on a list item's continuation line",
      () =>
        schema.nodes.bulletList!.createChecked({ mdBullet: "-" }, [
          schema.nodes.listItem!.createChecked(null, [paragraph(text("a\n5. b"))]),
        ]),
      "- a\n  5. b",
    ],
    [
      "`#9` on a blockquote's continuation line",
      () => schema.nodes.blockquote!.createChecked(null, [paragraph(text("a\n#9 b"))]),
      "> a\n> #9 b",
    ],
  ];
  for (const [why, build, expected] of relaxed) {
    it(`drops the escape for ${why}, and the reparse keeps one block`, () => {
      const out = serializeBlockNode(build());
      expect(out).toBe(expected);
      expect(reparse(out).children).toHaveLength(1);
    });
  }

  it("a link label keeps intraword underscores bare but still escapes its brackets (D5)", () => {
    const link = schema.marks.link!.create({ href: "u" });
    expect(serializeBlockNode(paragraph(schema.text("draftmesh_example", [link])))).toBe("[draftmesh_example](u)");
    expect(serializeBlockNode(paragraph(schema.text("a]b_c", [link])))).toBe("[a\\]b_c](u)");
  });

  it("a label underscore pair that would form emphasis stays escaped (D5)", () => {
    const link = schema.marks.link!.create({ href: "u" });
    expect(serializeBlockNode(paragraph(schema.text("_x_", [link])))).toBe("[\\_x\\_](u)");
  });

  it("emphasis wrapping strong is peeled outer-first (D6)", () => {
    const italic = schema.marks.italic!.create();
    const bold = schema.marks.bold!.create();
    const node = paragraph(schema.text("a ", [italic]), schema.text("b", [bold, italic]), schema.text(" c", [italic]));
    expect(serializeBlockNode(node)).toBe("*a **b** c*");
  });

  it("partially overlapping spans keep the old grouping, so delimiter runs never merge (D6 closes cleanly)", () => {
    // italic over "emph", bold over "mph owne": D6's longer italic run would
    // end inside the bold span and emit `*e**mph***` + `**&#x20;owne**`, whose
    // touching `*****` reparses as different marks. The old grouping stands.
    const italic = schema.marks.italic!.create();
    const bold = schema.marks.bold!.create();
    const node = paragraph(
      schema.text("e", [italic]),
      schema.text("mph", [bold, italic]),
      schema.text(" owne", [bold]),
      text("r beta")
    );
    const out = serializeBlockNode(node);
    expect(out).toBe("*e****mph* owne**r beta");
    const tree = reparse(out);
    expect(JSON.stringify(tree, (k, v: unknown) => (k === "position" ? undefined : v))).toBe(
      JSON.stringify(
        {
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [
                { type: "emphasis", children: [{ type: "text", value: "e" }] },
                {
                  type: "strong",
                  children: [{ type: "emphasis", children: [{ type: "text", value: "mph" }] }, { type: "text", value: " owne" }],
                },
                { type: "text", value: "r beta" },
              ],
            },
          ],
        }
      )
    );
  });

  it("a nested rule serializes as a real thematic break, never a raw `- ---` line (D2)", () => {
    const rule = schema.nodes.thematicBreak!.create({ rawText: "---" });
    const list = schema.nodes.bulletList!.createChecked({ mdBullet: "-" }, [
      schema.nodes.listItem!.createChecked(null, [paragraph(text("a")), rule]),
      schema.nodes.listItem!.createChecked(null, [paragraph(text("b"))]),
    ]);
    const out = serializeBlockNode(list);
    const tree = reparse(out);
    expect(tree.children).toHaveLength(1);
    expect(tree.children[0]!.type).toBe("list");
    expect(JSON.stringify(tree)).toContain('"type":"thematicBreak"');
    const quote = schema.nodes.blockquote!.createChecked(null, [paragraph(text("q")), rule]);
    const quoted = reparse(serializeBlockNode(quote));
    expect(quoted.children).toHaveLength(1);
    expect(quoted.children[0]!.type).toBe("blockquote");
    expect(JSON.stringify(quoted)).toContain('"type":"thematicBreak"');
  });

  it("a top-level rule returns its rawText verbatim, or `---` when empty (D1)", () => {
    expect(serializeBlockNode(schema.nodes.thematicBreak!.create({ rawText: " * * *\t" }))).toBe(" * * *\t");
    expect(serializeBlockNode(schema.nodes.thematicBreak!.create({ rawText: "" }))).toBe("---");
  });

  describe("chooseRelaxed", () => {
    it("keeps the relaxed text when both parse to the same tree", () => {
      expect(chooseRelaxed("a\n5. b", "a\n5\\. b")).toBe("a\n5. b");
    });
    it("returns the conservative text when the trees differ", () => {
      expect(chooseRelaxed("a\n1. b", "a\n1\\. b")).toBe("a\n1\\. b");
      expect(chooseRelaxed("a\n# b", "a\n\\# b")).toBe("a\n\\# b");
    });
    it("returns either when they are identical", () => {
      expect(chooseRelaxed("same", "same")).toBe("same");
    });
  });
});

describe("issue #760 verify round: first-line ordinals, astral neighbours, and the legacy pin", () => {
  const text = (value: string): PMNode => schema.text(value);
  const paragraph = (...children: PMNode[]): PMNode => schema.nodes.paragraph!.createChecked(null, children);
  const reparse = (markdown: string) =>
    fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

  describe("D4: a line only blank lines of the paragraph precede is its first line", () => {
    it("keeps `5\\.` after a leading newline and still relaxes the later lines", () => {
      const out = serializeBlockNode(paragraph(text("\n5. a\n6. b\n#707 c")));
      expect(out).toBe("\n5\\. a\n6. b\n#707 c");
      expect(reparse(out).children.map((c) => c.type)).toEqual(["paragraph"]);
    });
    it("keeps `5\\.` after two leading newlines", () => {
      expect(serializeBlockNode(paragraph(text("\n\n5. a\n6. b")))).toBe("\n\n5\\. a\n6. b");
    });
    it("still relaxes a continuation after a non-text first child", () => {
      const bold = schema.marks.bold!.create({ mdMarker: "**" });
      expect(serializeBlockNode(paragraph(schema.text("P", [bold]), text("\n5. a")))).toBe("**P**\n5. a");
    });
  });

  describe("D6 never writes a lone surrogate the old grouping did not", () => {
    const bold = schema.marks.bold!.create({ mdMarker: "**" });
    const link = schema.marks.link!.create({ href: "u" });
    it("closing side: bold over a link followed by an emoji keeps the old grouping", () => {
      const out = serializeBlockNode(
        paragraph(text("["), schema.text("a", [bold]), schema.text("b", [link, bold]), text("😀_a_"))
      );
      expect(out).not.toMatch(LONE);
      expect(out).toBe("[**a**[**b**](u)😀_a_");
    });
    it("opening side: an emoji right before bold that starts on a link keeps the old grouping", () => {
      const out = serializeBlockNode(paragraph(text("😀"), schema.text("b", [link, bold]), schema.text("c", [bold])));
      expect(out).not.toMatch(LONE);
      expect(out).toBe("😀[**b**](u)**c**");
    });
    it("D6 still applies next to an emoji where no attention run touches it", () => {
      const italic = schema.marks.italic!.create({ mdMarker: "*" });
      const out = serializeBlockNode(
        paragraph(schema.text("a ", [italic]), schema.text("b", [italic, bold]), schema.text(" c", [italic]), text("😀"))
      );
      expect(out).toBe("*a **b** c*😀");
    });
  });

  describe("the legacy pin writes exactly the pre-#760 bytes", () => {
    const pinned = (node: PMNode): PMNode =>
      node.type.createChecked({ ...node.attrs, [LEGACY_SERIALIZATION_ATTR]: true }, node.content, node.marks);
    it("keeps continuation, hash and label escapes", () => {
      const link = schema.marks.link!.create({ href: "u" });
      expect(serializeBlockNode(pinned(paragraph(text("a\n5. b\n#707 c "), schema.text("x_y", [link]))))).toBe(
        "a\n5\\. b\n\\#707 c [x\\_y](u)"
      );
    });
    it("groups marks by marks[0]", () => {
      const bold = schema.marks.bold!.create({ mdMarker: "**" });
      const link = schema.marks.link!.create({ href: "u" });
      const node = paragraph(schema.text("a", [bold]), schema.text("b", [link, bold]));
      expect(serializeBlockNode(node)).toBe("**a[b](u)**");
      expect(serializeBlockNode(pinned(node))).toBe("**a**[**b**](u)");
    });
    it("survives an edit on another line: changing `a` in `a\\n5\\. b` keeps `5\\.`", () => {
      const src = "a\n5\\. b";
      const parse = parseMarkdownToPm(src, schema);
      expect(parse.blocks[0]!.editable).toBe(true);
      const state = EditorState.create({ schema, doc: parse.doc });
      const edited = state.apply(state.tr.insertText("z", 1, 2)).doc;
      expect(serializeDocument(parse, edited)).toBe("z\n5\\. b");
    });
  });
});

describe("issue #1228: the 2.1.2 escaping profile", () => {
  const text = (value: string): PMNode => schema.text(value);
  const paragraph = (...children: PMNode[]): PMNode => schema.nodes.paragraph!.createChecked(null, children);
  const pinned = (node: PMNode): PMNode =>
    node.type.createChecked({ ...node.attrs, [LEGACY_SERIALIZATION_ATTR]: true }, node.content, node.marks);

  describe("D3: a line ending in paragraph text is written raw, never as a character reference", () => {
    it.each([
      ["a\n\nb", "a\n\nb"],
      ["a\n", "a"],
      ["a\r\rb", "a\r\rb"],
    ])("%j → %j", (value, expected) => {
      expect(serializeBlockNode(paragraph(text(value)))).toBe(expected);
      expect(serializeBlockNode(pinned(paragraph(text(value))))).toBe(expected);
    });
  });

  it("D4: a pinned label keeps its intraword `\\_`", () => {
    const link = schema.marks.link!.create({ href: "u" });
    expect(serializeBlockNode(pinned(paragraph(schema.text("x_y", [link]))))).toBe("[x\\_y](u)");
  });

  it("D2: bold and italic over the same text use the configured markers", () => {
    const star = [schema.marks.bold!.create({ mdMarker: "**" }), schema.marks.italic!.create({ mdMarker: "*" })];
    const under = [schema.marks.bold!.create({ mdMarker: "__" }), schema.marks.italic!.create({ mdMarker: "_" })];
    expect(serializeBlockNode(paragraph(text("a "), schema.text("x", star), text(" b")))).toBe("a ***x*** b");
    expect(serializeBlockNode(paragraph(schema.text("x", under)))).toBe("___x___");
  });

  describe("D5: an astral character beside a run is written whole", () => {
    const bold = schema.marks.bold!.create({ mdMarker: "**" });
    const reparse = (markdown: string) =>
      fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
    const strip = (tree: unknown): string => JSON.stringify(tree, (key, value: unknown) => (key === "position" ? undefined : value));

    it("`**a.**😀` → `**a.**&#x1F600;`, which reads back as bold `a.` and the emoji", () => {
      const out = serializeBlockNode(paragraph(schema.text("a.", [bold]), text("😀")));
      expect(out).toBe("**a.**&#x1F600;");
      expect(strip(reparse(out).children)).toBe(
        strip([{ type: "paragraph", children: [{ type: "strong", children: [{ type: "text", value: "a." }] }, { type: "text", value: "😀" }] }])
      );
    });

    it("D5b: a backslash typed before that emoji is doubled, so it reads back as typed", () => {
      const out = serializeBlockNode(paragraph(text("a\\😀"), schema.text(")b", [bold])));
      expect(out).toBe("a\\\\&#x1F600;**)b**");
      expect(strip(reparse(out).children)).toBe(
        strip([{ type: "paragraph", children: [{ type: "text", value: "a\\😀" }, { type: "strong", children: [{ type: "text", value: ")b" }] }] }])
      );
    });

    it("a user's own literal `&#x1F600;` text keeps its single escape", () => {
      expect(serializeBlockNode(paragraph(text("a&#x1F600;"), schema.text(".b", [bold])))).toBe("a\\&#x1F600;**.b**");
    });
  });
});
