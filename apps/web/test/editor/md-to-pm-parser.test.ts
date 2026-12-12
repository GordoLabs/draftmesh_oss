import { describe, it, expect } from "vitest";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, rememberPmParse, reprojectBlock, textblockContentSpans } from "../../src/editor/pm/md-to-pm";
import { equalIgnoring } from "../../src/editor/pm/pm-probe";
import { LEGACY_SERIALIZATION_ATTR, serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";

const schema = buildPmSchema();

function parse(source: string) {
  return parseMarkdownToPm(source, schema);
}

describe("parseMarkdownToPm", () => {
  it("parses a happy-path doc: paragraph, headings h1-h6, blockquote, lists, hard break — all editable, ranges byte-exact", () => {
    const source = [
      "A paragraph.",
      "",
      "# H1",
      "",
      "## H2",
      "",
      "### H3",
      "",
      "#### H4",
      "",
      "##### H5",
      "",
      "###### H6",
      "",
      "> a quote",
      "",
      "- one",
      "- two",
      "  - nested",
      "",
      "1. first",
      "2. second",
      "",
      "line one  ",
      "line two",
      "",
    ].join("\n");

    const result = parse(source);

    expect(result.doc.childCount).toBe(result.blocks.length);
    expect(result.blocks.every((b) => b.editable)).toBe(true);

    const kinds = result.blocks.map((b) => b.kind);
    expect(kinds).toEqual([
      "Paragraph",
      "ATXHeading1",
      "ATXHeading2",
      "ATXHeading3",
      "ATXHeading4",
      "ATXHeading5",
      "ATXHeading6",
      "Blockquote",
      "BulletList",
      "OrderedList",
      "Paragraph",
    ]);

    expect(source.slice(result.blocks[0]!.from, result.blocks[0]!.to)).toBe("A paragraph.");
    expect(source.slice(result.blocks[1]!.from, result.blocks[1]!.to)).toBe("# H1");
    expect(source.slice(result.blocks[7]!.from, result.blocks[7]!.to)).toBe("> a quote");

    // headings h1..h6
    for (let i = 0; i < 6; i++) {
      const child = result.doc.child(1 + i);
      expect(child.type.name).toBe("heading");
      expect(child.attrs["level"]).toBe(i + 1);
      expect(child.attrs["mdStyle"]).toBe("atx");
    }

    // blockquote
    const bq = result.doc.child(7);
    expect(bq.type.name).toBe("blockquote");
    expect(bq.firstChild?.type.name).toBe("paragraph");
    expect(bq.firstChild?.textContent).toBe("a quote");

    // bullet list with nested list
    const bulletList = result.doc.child(8);
    expect(bulletList.type.name).toBe("bulletList");
    expect(bulletList.attrs["mdBullet"]).toBe("-");
    expect(bulletList.childCount).toBe(2);
    const secondItem = bulletList.child(1);
    expect(secondItem.type.name).toBe("listItem");
    // second item: paragraph "two" + nested bulletList
    expect(secondItem.childCount).toBe(2);
    expect(secondItem.child(1).type.name).toBe("bulletList");
    expect(secondItem.child(1).attrs["mdBullet"]).toBe("-");
    expect(secondItem.child(1).firstChild?.textContent).toBe("nested");

    // ordered list
    const orderedList = result.doc.child(9);
    expect(orderedList.type.name).toBe("orderedList");
    expect(orderedList.attrs["mdDelimiter"]).toBe(".");
    expect(orderedList.attrs["start"]).toBe(1);
    expect(orderedList.childCount).toBe(2);

    // hard break (two-space line break) — mdRaw must be the exact verbatim
    // source span ("  \n"), since a later serializer reproduces it byte-for-byte.
    const hbParagraph = result.doc.child(10);
    expect(hbParagraph.type.name).toBe("paragraph");
    let hardBreak: { attrs: Record<string, unknown> } | undefined;
    hbParagraph.forEach((node) => {
      if (node.type.name === "hardBreak") hardBreak = node;
    });
    expect(hardBreak).toBeDefined();
    expect(hardBreak?.attrs["mdRaw"]).toBe("  \n");
  });

  it("converts inline marks: bold, italic, inline code, link — with correct attrs and exact text", () => {
    // Single marker style per mark type only: a block mixing marker styles
    // (e.g. "**bold**" AND "__also bold__" in one paragraph) can never
    // round-trip byte-exact through mdast-util-to-markdown (it picks one
    // marker per call) — the round-trip probe in md-to-pm.ts correctly
    // demotes that case to opaque. That mixed-marker demotion is covered as
    // a probe-demotion case in pm-block-serialize.test.ts instead.
    const source = "This has **bold**, *italic*, `code`, and [a link](https://example.com \"Title\").";
    const result = parse(source);

    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0]!.editable).toBe(true);
    expect(source.slice(result.blocks[0]!.from, result.blocks[0]!.to)).toBe(source);

    const paragraph = result.doc.child(0);
    expect(paragraph.type.name).toBe("paragraph");

    const marksByText: Record<string, readonly { type: { name: string }; attrs: Record<string, unknown> }[]> = {};
    paragraph.forEach((node) => {
      if (node.isText && node.text) {
        marksByText[node.text] = node.marks;
      }
    });

    expect(marksByText["bold"]?.[0]?.type.name).toBe("bold");
    expect(marksByText["bold"]?.[0]?.attrs["mdMarker"]).toBe("**");

    expect(marksByText["italic"]?.[0]?.type.name).toBe("italic");
    expect(marksByText["italic"]?.[0]?.attrs["mdMarker"]).toBe("*");

    expect(marksByText["code"]?.[0]?.type.name).toBe("code");

    expect(marksByText["a link"]?.[0]?.type.name).toBe("link");
    expect(marksByText["a link"]?.[0]?.attrs["href"]).toBe("https://example.com");
    expect(marksByText["a link"]?.[0]?.attrs["title"]).toBe("Title");
  });

  it("re-parses independently: modified source gets correct new ranges, and no node objects are shared across parses", () => {
    const sourceA = "Paragraph A.\n\n# Heading A\n";
    const sourceB = "Something totally different.\n\n## Heading B\n\n- item\n";

    const resultA = parse(sourceA);
    const resultB = parse(sourceB);

    expect(resultB.blocks.map((b) => b.kind)).toEqual(["Paragraph", "ATXHeading2", "BulletList"]);
    expect(sourceB.slice(resultB.blocks[0]!.from, resultB.blocks[0]!.to)).toBe(
      "Something totally different."
    );
    expect(sourceB.slice(resultB.blocks[1]!.from, resultB.blocks[1]!.to)).toBe("## Heading B");
    expect(sourceB.slice(resultB.blocks[2]!.from, resultB.blocks[2]!.to)).toBe("- item");

    const childrenA: unknown[] = [];
    resultA.doc.forEach((node) => childrenA.push(node));
    const childrenB: unknown[] = [];
    resultB.doc.forEach((node) => childrenB.push(node));

    for (const a of childrenA) {
      expect(childrenB.includes(a)).toBe(false);
    }
    expect(resultA.doc).not.toBe(resultB.doc);
  });

  describe("opaque fallback", () => {
    it("a raw HTML block becomes one opaque node with exact rawText", () => {
      const source = "<div>\n  <span>raw html</span>\n</div>\n";
      const result = parse(source);
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0]!.editable).toBe(false);
      const range = result.blocks[0]!;
      expect(source.slice(range.from, range.to)).toBe(source.trimEnd());
      const node = result.doc.child(0);
      expect(node.type.name).toBe("opaqueBlock");
      expect(node.attrs["rawText"]).toBe(source.slice(range.from, range.to));
    });

    it("a paragraph containing an inline @draftmesh marker comment becomes opaque", () => {
      const source = 'Hello <!--@draftmesh{"id":"x"}--> world.\n';
      const result = parse(source);
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0]!.editable).toBe(false);
      expect(result.blocks[0]!.kind).toBe("Paragraph");
      const node = result.doc.child(0);
      expect(node.type.name).toBe("opaqueBlock");
      expect(node.attrs["rawText"]).toBe(source.slice(result.blocks[0]!.from, result.blocks[0]!.to));
    });

    it("a fenced code block becomes an editable codeBlock with kind FencedCode (#1458)", () => {
      const source = "```js\nconst x = 1;\n```\n";
      const result = parse(source);
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0]!.editable).toBe(true);
      expect(result.doc.child(0).type.name).toBe("codeBlock");
      expect(result.doc.child(0).textContent).toBe("const x = 1;");
      expect(result.blocks[0]!.kind).toBe("FencedCode");
      expect(source.slice(result.blocks[0]!.from, result.blocks[0]!.to)).toBe("```js\nconst x = 1;\n```");
    });

    it("a frontmatter doc has first block a frontmatter atom with kind Frontmatter (#1459, not an island)", () => {
      const source = "---\ntitle: Test\n---\n\nBody paragraph.\n";
      const result = parse(source);
      expect(result.blocks[0]!.kind).toBe("Frontmatter");
      expect(result.blocks[0]!.editable).toBe(true);
      expect(result.doc.child(0).type.name).toBe("frontmatter");
      expect(result.doc.child(0).attrs["rawText"]).toBe("---\ntitle: Test\n---\n");
      expect(source.slice(result.blocks[0]!.from, result.blocks[0]!.to)).toBe("---\ntitle: Test\n---\n");
      expect(result.blocks[1]!.editable).toBe(true);
      expect(result.blocks[1]!.kind).toBe("Paragraph");
    });

    it("a GFM table becomes an editable table node with refined kind Table (#1172 Unit 4)", () => {
      const source = "| a | b |\n| - | - |\n| 1 | 2 |\n";
      const result = parse(source);
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0]!.editable).toBe(true);
      expect(result.blocks[0]!.kind).toBe("Table");
      expect(result.doc.child(0).type.name).toBe("table");
      expect(source.slice(result.blocks[0]!.from, result.blocks[0]!.to)).toBe(source.trimEnd());
    });

    it("a ragged GFM table stays opaque with refined kind Table", () => {
      const source = "| a | b |\n| - | - |\n| 1 |\n";
      const result = parse(source);
      expect(result.blocks[0]!.editable).toBe(false);
      expect(result.blocks[0]!.kind).toBe("Table");
      expect(result.doc.child(0).type.name).toBe("opaqueBlock");
    });

    it("without table nodes in the schema (suggest capture) a GFM table stays opaque", () => {
      const source = "| a | b |\n| - | - |\n| 1 | 2 |\n";
      const result = parseMarkdownToPm(source, buildPmSchema({ tables: false }));
      expect(result.blocks[0]!.editable).toBe(false);
      expect(result.blocks[0]!.kind).toBe("Table");
    });

    it("a strikethrough paragraph is editable since #1456 (the strike mark)", () => {
      const source = "~~struck~~ text.\n";
      const result = parse(source);
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0]!.editable).toBe(true);
      expect(result.blocks[0]!.kind).toBe("Paragraph");
    });

    it("a reference link definition becomes its own opaque block (kind LinkReference)", () => {
      // Lezer classifies a link reference definition as its own top-level
      // "LinkReference" block, distinct from the paragraph that uses it — so
      // when the definition sits in a blank-line-separated block of its
      // own, it's never in the same per-block mdast parse as the usage
      // paragraph (which just sees unresolved "[text][label]" as literal
      // text, editable). See the next test for the case where a genuine
      // mdast `linkReference` node IS produced and rejected.
      const source = "See [my link][ref].\n\n[ref]: https://example.com\n";
      const result = parse(source);
      expect(result.blocks).toHaveLength(2);
      const definitionBlock = result.blocks[1]!;
      expect(definitionBlock.kind).toBe("LinkReference");
      expect(definitionBlock.editable).toBe(false);
      expect(source.slice(definitionBlock.from, definitionBlock.to)).toBe(
        "[ref]: https://example.com"
      );
    });

    it("a genuine mdast linkReference node (definition in the same block) degrades the whole block to opaque", () => {
      // Inside a single blockquote, Lezer keeps the reference usage and its
      // definition in ONE top-level "Blockquote" block, so this is the one
      // shape where fromMarkdown resolves an actual `linkReference` node —
      // exercising the rejection branch in convertInlines' default case.
      const source = "> [x][ref]\n>\n> [ref]: https://example.com\n";
      const result = parse(source);
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0]!.kind).toBe("Blockquote");
      expect(result.blocks[0]!.editable).toBe(false);
      const node = result.doc.child(0);
      expect(node.type.name).toBe("opaqueBlock");
      expect(node.attrs["rawText"]).toBe(source.slice(result.blocks[0]!.from, result.blocks[0]!.to));
    });

    it("a setext heading parses editable with mdStyle setext", () => {
      const source = "Setext Heading\n==============\n";
      const result = parse(source);
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0]!.editable).toBe(true);
      expect(result.blocks[0]!.kind).toBe("SetextHeading1");
      const node = result.doc.child(0);
      expect(node.type.name).toBe("heading");
      expect(node.attrs["mdStyle"]).toBe("setext");
      expect(node.attrs["level"]).toBe(1);
    });
  });

  describe("@draftmesh marker chips", () => {
    /** Every text node anywhere under `doc`, in document order. */
    function allText(doc: import("@tiptap/pm/model").Node): string[] {
      const out: string[] = [];
      doc.descendants((node) => {
        if (node.isText) out.push(node.text ?? "");
      });
      return out;
    }

    /** Every markerChip node anywhere under `doc`, in document order. */
    function allChips(doc: import("@tiptap/pm/model").Node) {
      const out: { attrs: Record<string, unknown> }[] = [];
      doc.descendants((node) => {
        if (node.type.name === "markerChip") out.push(node);
      });
      return out;
    }

    it("a paragraph with a mid-text marker parses editable with a markerChip carrying the exact marker bytes and attrs", () => {
      const source =
        'This paragraph describes the upcoming sync improvements <!--@draftmesh{"type":"comment","id":"c-1","author":"maya","payload":{"text":"check this"}}--> and should ship alongside the daemon update.';
      const result = parse(source);

      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0]!.editable).toBe(true);
      expect(result.blocks[0]!.kind).toBe("Paragraph");

      const paragraph = result.doc.child(0);
      expect(paragraph.type.name).toBe("paragraph");

      const chips = allChips(result.doc);
      expect(chips).toHaveLength(1);
      const markerSlice =
        '<!--@draftmesh{"type":"comment","id":"c-1","author":"maya","payload":{"text":"check this"}}-->';
      expect(chips[0]!.attrs["rawText"]).toBe(markerSlice);
      expect(chips[0]!.attrs["markerId"]).toBe("c-1");
      expect(chips[0]!.attrs["markerType"]).toBe("comment");
      expect(chips[0]!.attrs["author"]).toBe("maya");
    });

    it("no text node anywhere contains the literal @draftmesh bytes — the marker is only retrievable via chip attrs", () => {
      const source =
        'Hello <!--@draftmesh{"type":"comment","id":"c-1","author":"maya","payload":{"text":"hi"}}--> world.';
      const result = parse(source);
      expect(result.blocks[0]!.editable).toBe(true);

      for (const text of allText(result.doc)) {
        expect(text.includes("@draftmesh")).toBe(false);
      }
      const chips = allChips(result.doc);
      expect(chips).toHaveLength(1);
      expect((chips[0]!.attrs["rawText"] as string).includes("@draftmesh")).toBe(true);
    });

    it("a paragraph with a NON-marker HTML comment is editable, the comment an htmlInline atom, not a chip (#1456)", () => {
      const source = "Hello <!-- just a plain human note --> world.";
      const result = parse(source);
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0]!.editable).toBe(true);
      const node = result.doc.child(0);
      expect(node.type.name).toBe("paragraph");
      expect(allChips(result.doc)).toHaveLength(0);
      expect(node.child(1).type.name).toBe("htmlInline");
      expect(node.child(1).attrs["rawText"]).toBe("<!-- just a plain human note -->");
      expect(serializeBlockNode(node)).toBe(source);
    });

    it("a paragraph with a MALFORMED @draftmesh comment still degrades to an island (#1456)", () => {
      const source = 'Hello <!--@draftmesh{"id":--> world.';
      const result = parse(source);
      expect(result.blocks[0]!.editable).toBe(false);
      expect(result.doc.child(0).type.name).toBe("opaqueBlock");
      expect(result.doc.child(0).attrs["rawText"]).toBe(source);
    });

    it("a marker with principalKind 'agent' produces the same markerChip node type as a human one", () => {
      const source =
        'Hello <!--@draftmesh{"type":"comment","id":"c-agent","principalKind":"agent","payload":{"text":"noted"}}--> world.';
      const result = parse(source);
      expect(result.blocks[0]!.editable).toBe(true);
      const chips = allChips(result.doc);
      expect(chips).toHaveLength(1);
      expect(chips[0]!.attrs["markerId"]).toBe("c-agent");
      expect(chips[0]!.attrs["principalKind"]).toBe("agent");
    });

    it("two markers in one paragraph produce two independent, correctly ordered chips", () => {
      const source =
        'First <!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"one"}}--> middle <!--@draftmesh{"type":"comment","id":"c-2","payload":{"text":"two"}}--> last.';
      const result = parse(source);
      expect(result.blocks[0]!.editable).toBe(true);
      const chips = allChips(result.doc);
      expect(chips).toHaveLength(2);
      expect(chips[0]!.attrs["markerId"]).toBe("c-1");
      expect(chips[1]!.attrs["markerId"]).toBe("c-2");
    });

    it("a suggestion-type marker parses to a chip too", () => {
      const source =
        'We still need to confirm the rollout order <!--@draftmesh{"type":"suggestion","id":"s-3","author":"maya","payload":{"op":"replace","replacement":"confirmed order","text":"suggest staging first"}}--> before telling customers.';
      const result = parse(source);
      expect(result.blocks[0]!.editable).toBe(true);
      const chips = allChips(result.doc);
      expect(chips).toHaveLength(1);
      expect(chips[0]!.attrs["markerType"]).toBe("suggestion");
      expect(chips[0]!.attrs["markerId"]).toBe("s-3");
    });

    it("a standalone marker on its own line converts to a paragraph containing just the chip", () => {
      const source =
        'Intro\n\n<!--@draftmesh{"type":"comment","id":"c-standalone","author":"theo","payload":{"text":"standalone note"}}-->\n\nOutro\n';
      const result = parse(source);
      expect(result.blocks).toHaveLength(3);
      const standaloneBlock = result.blocks[1]!;
      expect(standaloneBlock.kind).toBe("CommentBlock");
      expect(standaloneBlock.editable).toBe(true);
      const node = result.doc.child(1);
      expect(node.type.name).toBe("paragraph");
      const chips = allChips(node);
      expect(chips).toHaveLength(1);
      expect(chips[0]!.attrs["markerId"]).toBe("c-standalone");
    });

    describe("block markers inside list items (#738 D5)", () => {
      const marker1 =
        '<!--@draftmesh{"type":"comment","id":"list-1","author":"maya","payload":{"text":"first"}}-->';
      const marker2 =
        '<!--@draftmesh{"type":"comment","id":"list-2","principalKind":"agent","payload":{"text":"second"}}-->';

      const editableLists = [
        ["tight bullet", `- before\n  ${marker1}\n  after`],
        ["marker-only item", `- ${marker1}`],
        ["ordered", `3. before\n   ${marker1}\n   after`],
        ["nested", `- outer\n  - nested\n    ${marker1}\n    after`],
        ["marker before a nested list", `- before\n  ${marker1}\n  - nested`],
        ["multiple envelopes in one item", `- before\n  ${marker1}\n  ${marker2}\n  after`],
        ["loose list with tight marker adjacency", `- before\n  ${marker1}\n  after\n\n- second item`],
        ["loose continuation paragraph after marker", `- one\n\n- TBD\n  ${marker1}\n\n  second para\n\n- last`],
        ["third paragraph after marker", `- one\n- TBD\n  second para\n  ${marker1}\n\n  third para\n- last`],
        // #1457: a task item's checkbox is on the model (it was an island before).
        ["task-list state", `- [ ] before\n  ${marker1}`],
      ] as const;

      it.each(editableLists)("keeps a %s list editable and byte-identical", (_name, source) => {
        const result = parse(source);
        expect(result.blocks).toHaveLength(1);
        expect(result.blocks[0]!.editable).toBe(true);
        expect(result.doc.child(0).type.name).toMatch(/List$/);
        expect(allChips(result.doc).map((chip) => chip.attrs["markerId"])).toEqual(
          source.includes(marker2) ? ["list-1", "list-2"] : ["list-1"]
        );
        expect(serializeBlockNode(result.doc.child(0))).toBe(source);
      });

      it("keeps source spans aligned with the marker-only paragraph it projects", () => {
        const source = `- before\n  ${marker1}\n  after`;
        expect(textblockContentSpans(source)).toEqual([
          { from: 2, to: 8 },
          { from: 11, to: 103 },
          { from: 106, to: 111 },
        ]);
      });

      it("keeps foreign inline HTML on a continuation line editable, as an htmlInline atom (#1456)", () => {
        const source = `- before\n  <span>foreign</span>\n  after`;
        const result = parse(source);
        expect(result.blocks[0]!.editable).toBe(true);
        expect(allChips(result.doc)).toHaveLength(0);
        const raws: string[] = [];
        result.doc.descendants((node) => {
          if (node.type.name === "htmlInline") raws.push(node.attrs["rawText"] as string);
          return true;
        });
        expect(raws).toEqual(["<span>", "</span>"]);
        expect(serializeBlockNode(result.doc.child(0))).toBe(source);
      });

      it.each([
        ["plain comment", `- before\n  <!-- human note -->\n  after`],
        ["malformed envelope", `- before\n  <!--@draftmesh{"id":-->\n  after`],
      ])("keeps %s as a verbatim opaque list", (_name, source) => {
        const result = parse(source);
        expect(result.blocks).toHaveLength(1);
        expect(result.blocks[0]!.editable).toBe(false);
        expect(result.doc.child(0).type.name).toBe("opaqueBlock");
        expect(result.doc.child(0).attrs["rawText"]).toBe(source);
      });
    });
  });

  describe("whitespace / EOL edges", () => {
    it("keeps a paragraph with trailing spaces editable and preserves its bytes", () => {
      const source = "Line with trailing spaces.   \n\nSecond paragraph.\n";
      const result = parse(source);
      expect(source.slice(result.blocks[0]!.from, result.blocks[0]!.to)).toBe(
        "Line with trailing spaces.   "
      );
      expect(result.blocks[0]!.editable).toBe(true);
      expect(result.doc.child(0).type.name).toBe("paragraph");
      expect(result.doc.child(0).attrs["mdTrailingWhitespace"]).toBe("   ");
      expect(serializeBlockNode(result.doc.child(0))).toBe("Line with trailing spaces.   ");
      expect(source.slice(result.blocks[1]!.from, result.blocks[1]!.to)).toBe("Second paragraph.");
    });

    it("keeps a two-space hard break distinct from trailing paragraph whitespace", () => {
      const source = "First line.  \nSecond line.";
      const result = parse(source);
      const paragraph = result.doc.child(0);

      expect(result.blocks[0]!.editable).toBe(true);
      expect(paragraph.attrs["mdTrailingWhitespace"]).toBe("");
      expect(paragraph.child(1).type.name).toBe("hardBreak");
      expect(paragraph.child(1).attrs["mdRaw"]).toBe("  \n");
      expect(serializeBlockNode(paragraph)).toBe(source);
    });

    it("handles CRLF line endings with byte-exact ranges (multi-line constructs may degrade to opaque)", () => {
      const source = "First line.\r\n\r\nSecond paragraph,\r\nstill going.\r\n";
      const result = parse(source);
      expect(result.blocks).toHaveLength(2);
      // Lezer's block ranges include the trailing \r before the blank-line \n.
      expect(source.slice(result.blocks[0]!.from, result.blocks[0]!.to)).toBe("First line.\r");
      // Second block spans a CRLF-joined multi-line paragraph — whether it
      // stays editable or degrades to opaque, its range must reproduce the
      // exact original bytes, \r included.
      const secondSlice = source.slice(result.blocks[1]!.from, result.blocks[1]!.to);
      expect(secondSlice).toBe("Second paragraph,\r\nstill going.\r");
      if (!result.blocks[1]!.editable) {
        expect(result.doc.child(1).attrs["rawText"]).toBe(secondSlice);
      }
    });

    it("handles no final newline at EOF with a byte-exact range", () => {
      const source = "Paragraph with no trailing newline.";
      const result = parse(source);
      expect(result.blocks).toHaveLength(1);
      expect(source.slice(result.blocks[0]!.from, result.blocks[0]!.to)).toBe(source);
    });
  });

  it("returns an empty blocks array and a single empty paragraph doc for empty source", () => {
    const result = parse("");
    expect(result.blocks).toEqual([]);
    expect(result.doc.childCount).toBe(1);
    expect(result.doc.child(0).type.name).toBe("paragraph");
    expect(result.doc.child(0).childCount).toBe(0);
  });

  it("parses malformed unclosed bold without throwing, with an exact range", () => {
    const source = "**bold that never closes\n";
    expect(() => parse(source)).not.toThrow();
    const result = parse(source);
    expect(result.blocks).toHaveLength(1);
    expect(source.slice(result.blocks[0]!.from, result.blocks[0]!.to)).toBe(
      "**bold that never closes"
    );
  });

  it("gives duplicate paragraphs distinct, correct, non-overlapping ranges", () => {
    const source = "Same text.\n\nSame text.\n";
    const result = parse(source);
    expect(result.blocks).toHaveLength(2);
    expect(source.slice(result.blocks[0]!.from, result.blocks[0]!.to)).toBe("Same text.");
    expect(source.slice(result.blocks[1]!.from, result.blocks[1]!.to)).toBe("Same text.");
    expect(result.blocks[1]!.from).toBeGreaterThan(result.blocks[0]!.to);
  });
});

describe("#498 parse memo", () => {
  it("a repeated (source, schema) pair returns the same frozen result instead of re-parsing", () => {
    const source = "# Memo\n\nOne paragraph.\n";
    const first = parseMarkdownToPm(source, schema);
    expect(parseMarkdownToPm(source, schema)).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.blocks)).toBe(true);
  });

  it("a different source, or a different schema, parses afresh", () => {
    const source = "Some text.\n";
    const first = parseMarkdownToPm(source, schema);
    const other = parseMarkdownToPm("Other text.\n", schema);
    expect(other).not.toBe(first);
    expect(other.source).toBe("Other text.\n");
    // Back to the first source: the memo holds one entry per schema, so this
    // is a fresh (equal, not identical) parse.
    const again = parseMarkdownToPm(source, schema);
    expect(again).not.toBe(first);
    expect(again.doc.eq(first.doc)).toBe(true);

    const otherSchema = buildPmSchema();
    const inOther = parseMarkdownToPm(source, otherSchema);
    expect(inOther).not.toBe(again);
    expect(inOther.doc.type.schema).toBe(otherSchema);
  });

  it("rememberPmParse seeds the memo for its (source, schema)", () => {
    const source = "Remembered.\n";
    const own = buildPmSchema();
    const fresh = parseMarkdownToPm(source, schema);
    const seeded = rememberPmParse(own, { ...fresh, doc: own.nodeFromJSON(fresh.doc.toJSON()) });
    expect(parseMarkdownToPm(source, own)).toBe(seeded);
  });
});

describe("#760 source fidelity", () => {
  const RULES = ["---", "***", "___", "- - -", "* * *", "_ _ _", "-- -", "- ---", "----------", "---  ", "---\t", " ***", "  ---", "   ___"];

  for (const rule of RULES) {
    it(`rule ${JSON.stringify(rule)} is an editable HorizontalRule atom whose rawText is its slice`, () => {
      const source = `p\n\n${rule}\n\nq`;
      const result = parse(source);
      expect(result.blocks.map((b) => b.kind)).toEqual(["Paragraph", "HorizontalRule", "Paragraph"]);
      const range = result.blocks[1]!;
      expect(range.editable).toBe(true);
      const node = result.doc.child(1);
      expect(node.type.name).toBe("thematicBreak");
      expect(node.attrs.rawText).toBe(source.slice(range.from, range.to));
      expect(serializeBlockNode(node)).toBe(source.slice(range.from, range.to));
    });
  }

  it("a nested `> ---` stays a Blockquote island", () => {
    const result = parse("> ---");
    expect(result.blocks.map((b) => [b.kind, b.editable])).toEqual([["Blockquote", false]]);
    expect(result.doc.child(0).type.name).toBe("opaqueBlock");
  });

  it("`    ---` is an editable indented code block holding `---` (#1458)", () => {
    const result = parse("    ---");
    expect(result.blocks.map((b) => [b.kind, b.editable])).toEqual([["CodeBlock", true]]);
    expect(result.doc.child(0).type.name).toBe("codeBlock");
    expect(result.doc.child(0).textContent).toBe("---");
  });

  it("#1179/#1458: an indented code block's range starts at its first-line indent and round-trips byte-exact", () => {
    const source = "## Install\n\n    pnpm install\n    pnpm build\n    ./bin/mesh-runner --config runner.toml\n";
    const result = parse(source);
    expect(result.blocks.map((b) => [b.kind, b.editable])).toEqual([
      ["ATXHeading2", true],
      ["CodeBlock", true],
    ]);
    const range = result.blocks[1]!;
    expect(range.from).toBe(source.indexOf("    pnpm install"));
    const code = result.doc.child(1);
    expect(code.type.name).toBe("codeBlock");
    expect(code.attrs.mdIndent).toBe("    ");
    expect(serializeBlockNode(code)).toBe(source.slice(range.from, range.to));
    expect(serializeDocument(result, result.doc)).toBe(source);
  });

  it("#1179/#1458: `    ---` keeps its indent and the doc round-trips", () => {
    const result = parse("p\n\n    ---\n");
    expect(result.blocks.map((b) => [b.kind, b.editable])).toEqual([
      ["Paragraph", true],
      ["CodeBlock", true],
    ]);
    expect(serializeBlockNode(result.doc.child(1))).toBe("    ---");
    expect(serializeDocument(result, result.doc)).toBe("p\n\n    ---\n");
  });

  it("#811 `para\\n---` retains its original underline in an editable heading", () => {
    const result = parse("para\n---");
    expect(result.blocks.map((b) => [b.kind, b.editable])).toEqual([["SetextHeading2", true]]);
    expect(result.doc.child(0).attrs.mdSetextUnderline).toBe("---");
    expect(serializeBlockNode(result.doc.child(0))).toBe("para\n---");
  });

  it("`para\\n***` is an editable paragraph followed by an editable rule", () => {
    const result = parse("para\n***");
    expect(result.blocks.map((b) => [b.kind, b.editable])).toEqual([
      ["Paragraph", true],
      ["HorizontalRule", true],
    ]);
  });

  for (const source of [
    "a\n5. b",
    "a\n2) b",
    "a\n2026. b",
    "a\n#707 b",
    "#330 and",
    "**Status:** draft for [ExampleCo/draftmesh_example#707](https://example.com/707)\n**Owner:** Sasha",
    "*teams want the same **instructions** and the same **memory** everywhere.*",
    "x  \n7. b",
  ]) {
    it(`${JSON.stringify(source)} is one editable block (D4/D5/D6)`, () => {
      const result = parse(source);
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0]!.editable).toBe(true);
      expect(serializeBlockNode(result.doc.child(0))).toBe(source);
    });
  }

  it("`a\\n1. b` and `a\\n# b` still split into two blocks", () => {
    expect(parse("a\n1. b").blocks.map((b) => b.kind)).toEqual(["Paragraph", "OrderedList"]);
    expect(parse("a\n# b").blocks.map((b) => b.kind)).toEqual(["Paragraph", "ATXHeading1"]);
  });

  it("an inline marker in a soft-wrapped paragraph keeps its chip rawText", () => {
    const marker = '<!--@draftmesh{"type":"comment","id":"m-760","author":"maya","payload":{"text":"n"}}-->';
    const result = parse(`a ${marker}\nb`);
    expect(result.blocks[0]!.editable).toBe(true);
    const chips: string[] = [];
    result.doc.descendants((n) => {
      if (n.type.name === "markerChip") chips.push(n.attrs.rawText as string);
    });
    expect(chips).toEqual([marker]);
  });

  for (const source of ["a\n  b", "a \nb", "a\t\nb"]) {
    it(`whitespace mdast drops: ${JSON.stringify(source)} is editable since #1455 (arm 3) and its no-op save keeps the slice`, () => {
      // #760 kept these as islands because the serializer writes `a\nb`.
      // Since #1455 those bytes are accepted: they re-project to the same
      // paragraph, and the source's whitespace stays on disk until the line
      // that holds it is edited (pm-splice.ts keeps every untouched run).
      const result = parse(source);
      expect(result.blocks.map((b) => [b.kind, b.editable])).toEqual([["Paragraph", true]]);
      const node = result.doc.child(0);
      const whole = serializeBlockNode(node);
      expect(whole).toBe("a\nb");
      expect(equalIgnoring(reprojectBlock(schema, whole)!, node)).toBe(true);
      expect(serializeDocument(result, result.doc)).toBe(source);
    });
  }
});

describe("#760: nothing editable before #760 becomes an island (the legacy pin)", () => {
  // Bytes the pre-#760 serializer wrote and reproduced: escapes an Edit save
  // put on continuation lines, line-start hashes and link-label underscores,
  // and same-mark spans split at a link. Each was one editable block at
  // origin/main 63e40270.
  const LEGACY = [
    "a\n5\\. b",
    "\\#707 b",
    "a\n\\#707 b",
    "[a\\_b](u)",
    "x  \n7\\. b",
    "- a\n  5\\. b",
    "> a\n> \\#9 b",
    "# [a\\_b](u)",
    "**a**[**b**](u)",
    "*a*[*b*](u)",
    "[**b**](u)**c**",
  ];
  for (const source of LEGACY) {
    it(`${JSON.stringify(source)} stays one editable block, pinned, and round-trips`, () => {
      const result = parse(source);
      expect(result.blocks.map((b) => b.editable)).toEqual([true]);
      const node = result.doc.child(0);
      expect(node.attrs[LEGACY_SERIALIZATION_ATTR]).toBe(true);
      expect(serializeBlockNode(node)).toBe(source);
    });
  }

  it("sources the current serializer reproduces are not pinned", () => {
    for (const source of ["a\n5. b", "#707 b", "[a_b](u)", "*a **b** c*", "plain"]) {
      const result = parse(source);
      expect(result.blocks.map((b) => b.editable)).toEqual([true]);
      expect(result.doc.child(0).attrs[LEGACY_SERIALIZATION_ATTR]).toBe(false);
    }
  });

  it("a source neither serializer reproduces is editable, unpinned, when the serializer's bytes re-project (#1455 arm 3)", () => {
    const source = "a\n5\\. b\n6. c";
    const result = parse(source);
    expect(result.blocks.map((b) => b.editable)).toEqual([true]);
    const node = result.doc.child(0);
    expect(node.attrs[LEGACY_SERIALIZATION_ATTR]).toBe(false);
    const whole = serializeBlockNode(node);
    expect(whole).not.toBe(source);
    expect(equalIgnoring(reprojectBlock(schema, whole)!, node)).toBe(true);
    expect(serializeDocument(result, result.doc)).toBe(source);
  });

  it("a source no arm accepts stays an island (#1455: the serializer's bytes read back differently)", () => {
    // An encoded space before a soft wrap: the serializer cannot keep it
    // there, so its bytes are a different paragraph.
    const result = parse("a&#x20;\nb");
    expect(result.blocks.map((b) => b.editable)).toEqual([false]);
    expect(result.doc.child(0).attrs.rawText).toBe("a&#x20;\nb");
  });
});

describe("#1228: bold and italic over the same text keep their source markers", () => {
  // PM holds bold+italic as a set, so these render from the configured
  // marker alone. mdast-util-to-markdown 2.2.0 would otherwise switch one of
  // them (`***x***` → `**_x_**`) and make every such block an island.
  for (const source of ["a ***x*** b", "___x___", "[***x***](u)", "**_x_**", "__*x*__"]) {
    it(`${JSON.stringify(source)} stays one editable block, not pinned`, () => {
      const result = parse(source);
      expect(result.blocks.map((b) => b.editable)).toEqual([true]);
      expect(result.doc.child(0).attrs[LEGACY_SERIALIZATION_ATTR]).toBe(false);
      expect(serializeBlockNode(result.doc.child(0))).toBe(source);
    });
  }

  it("with a pre-#760 escape beside it, the block stays editable and pinned", () => {
    const source = "a ***x*** b\n5\\. c";
    const result = parse(source);
    expect(result.blocks.map((b) => b.editable)).toEqual([true]);
    expect(result.doc.child(0).attrs[LEGACY_SERIALIZATION_ATTR]).toBe(true);
    expect(serializeBlockNode(result.doc.child(0))).toBe(source);
  });
});
