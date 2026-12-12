// @vitest-environment jsdom

// #1456 (one-model editor U3.1, spec D3), build unit A: GFM autolink literals
// (`link.mdAutolink`) and strikethrough (the `strike` mark, mdast `delete`).
// Each construct: a byte-identical no-op round trip, the span builder's
// agreement, an edit inside and beside it (only the typed bytes change), a
// table cell, nesting with emphasis and links, a suggested insert beside it,
// and the construct typed fresh in the editor. The shapes that must stay
// islands are pinned at the end.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import type { Mark, Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { toggleMark } from "@tiptap/pm/commands";

import { buildPmSchema, pmExtensions } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { equalIgnoring } from "../../src/editor/pm/pm-probe";
import { buildDeleteCaptureTr, buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { selectionHasLiteralAutolink } from "../../src/editor/pm/pm-literal-autolink-edge";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { snapshotRegionPayload } from "../../src/editor/pm/pm-suggest-payload";

const schema = buildPmSchema();

beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
});

/** Parse `source`, assert every block editable, a byte-identical no-op round trip and the span builder's agreement. */
function editableRoundTrip(source: string): ParseResult {
  const parse = parseMarkdownToPm(source, schema);
  for (const block of parse.blocks) expect(block.editable, `${JSON.stringify(source)} block ${block.kind}`).toBe(true);
  expect(serializeDocument(parse, parse.doc)).toBe(source);
  expect(buildPmWithSpans(source, schema).doc.eq(parse.doc), `span builder agrees on ${JSON.stringify(source)}`).toBe(true);
  return parse;
}

/** Every text node of `doc` with the names (and the link/strike attributes) of its marks. */
function runs(doc: PMNode): Array<[string, string[]]> {
  const out: Array<[string, string[]]> = [];
  const describeMark = (mark: Mark): string =>
    mark.type.name === "link"
      ? `link:${String(mark.attrs["href"])}:${String(mark.attrs["mdAutolink"])}`
      : mark.type.name === "strike"
        ? `strike:${String(mark.attrs["mdMarker"])}`
        : mark.type.name;
  doc.descendants((node) => {
    if (node.isText) out.push([node.text ?? "", node.marks.map(describeMark)]);
    return true;
  });
  return out;
}

/** The PM position right after the first occurrence of `anchor` in a text node. */
function posAfter(doc: PMNode, anchor: string): number {
  let at = -1;
  doc.descendants((node, pos) => {
    if (at >= 0) return false;
    if (node.isText) {
      const index = (node.text ?? "").indexOf(anchor);
      if (index >= 0) at = pos + index + anchor.length;
    }
    return true;
  });
  if (at < 0) throw new Error(`anchor ${anchor} not found`);
  return at;
}

/** Insert `text` after `anchor`, inheriting the marks there as typing does (an inclusive link continues). */
function typeInherited(doc: PMNode, anchor: string, text: string): PMNode {
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.insertText(text, posAfter(doc, anchor))).doc;
}

/** Insert `text` after `anchor` carrying no marks (a caret the user moved out of the link). */
function typeUnmarked(doc: PMNode, anchor: string, text: string): PMNode {
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.insert(posAfter(doc, anchor), schema.text(text))).doc;
}

/**
 * What a block means: its JSON with `mdAutolink` (how a link is written, not
 * where it points) and the probe's ignored attributes left out. An edited
 * literal whose text no longer implies its URL is written `[text](href)`, so
 * it reads back with another `mdAutolink`.
 */
function meaning(node: PMNode): string {
  return JSON.stringify(node.toJSON(), (key, value: unknown) =>
    key === "mdAutolink" || key === "mdLegacySerialization" || key === "mdSoftWrapBefore" ? undefined : value
  );
}

/**
 * Suggest through `build` (a capture transaction over a state carrying the
 * suggest plugins) in a block the fine anchor cannot count (pm-suggest-
 * payload.ts `anchorsByChangedSpan`), assert the payload quotes the minimal changed
 * span (final fix round: not the whole block) at its own offset, and return
 * the source with it accepted.
 */
function suggestWholeBlock(parse: ParseResult, build: (state: EditorState) => ReturnType<typeof buildTypeOverTr>): string {
  const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
  const tr = build(state0);
  expect(tr).not.toBeNull();
  const state = state0.apply(tr!);
  const regions = scanPendingRegions(state.doc);
  expect(regions).toHaveLength(1);
  const payload = snapshotRegionPayload(state.doc, regions[0]!, parse)!;
  expect(payload).not.toBeNull();
  const block = parse.blocks[regions[0]!.blockIndex]!;
  expect(payload.anchor.length).toBeLessThan(block.to - block.from);
  expect(payload.blockFallback).toBe(false);
  const start = payload.spliceByteOffset - payload.anchor.length;
  expect(parse.source.slice(start, payload.spliceByteOffset)).toBe(payload.anchor);
  return payload.op === "insert"
    ? parse.source.slice(0, payload.spliceByteOffset) + payload.replacement! + parse.source.slice(payload.spliceByteOffset)
    : parse.source.slice(0, start) + (payload.replacement ?? "") + parse.source.slice(payload.spliceByteOffset);
}

/** Save `edited` (spliced where it can be) and reload: the bytes, and that they read back as `edited` means, editable. */
function saveAndReload(parse: ParseResult, edited: PMNode): string {
  const out = serializeDocument(parse, edited);
  const reloaded = parseMarkdownToPm(out, schema);
  for (const block of reloaded.blocks) expect(block.editable, JSON.stringify(out)).toBe(true);
  expect(reloaded.doc.childCount).toBe(edited.childCount);
  for (let i = 0; i < edited.childCount; i++) {
    expect(meaning(reloaded.doc.child(i)), `${JSON.stringify(out)} reads back as the edit`).toBe(meaning(edited.child(i)));
  }
  // The whole-block serializer (the splice's fallback) agrees on meaning too.
  for (let i = 0; i < edited.childCount; i++) {
    const whole = serializeBlockNode(edited.child(i));
    const again = parseMarkdownToPm(whole, schema);
    expect(again.blocks[0]?.editable, JSON.stringify(whole)).toBe(true);
    expect(meaning(again.doc.child(0)), `whole-block ${JSON.stringify(whole)}`).toBe(meaning(edited.child(i)));
  }
  return out;
}

describe("#1456 autolink literals", () => {
  it("round-trips every literal form byte for byte, recording mdAutolink", () => {
    const parse = editableRoundTrip(
      "Visit https://example.com/docs, www.example.com) or a@b.test.\n\nAn <https://angle.test/x> and [text](https://inline.test).\n"
    );
    expect(runs(parse.doc)).toEqual([
      ["Visit ", []],
      ["https://example.com/docs", ["link:https://example.com/docs:literal"]],
      [", ", []],
      ["www.example.com", ["link:http://www.example.com:literal"]],
      [") or ", []],
      ["a@b.test", ["link:mailto:a@b.test:literal"]],
      [".", []],
      ["An ", []],
      ["https://angle.test/x", ["link:https://angle.test/x:angle"]],
      [" and ", []],
      ["text", ["link:https://inline.test:null"]],
      [".", []],
    ]);
  });

  it("keeps a URL's `_`, `*` and `~` bare (no escape is read inside a literal)", () => {
    editableRoundTrip("See https://x.test/a_b_*c*~d~/_e_ now.\n");
  });

  it("nests in emphasis, strong and strikethrough", () => {
    const parse = editableRoundTrip("*https://x.test/a* and **www.x.test** and ~~a@b.test~~ end\n");
    expect(runs(parse.doc).filter(([, marks]) => marks.length > 0).map(([, marks]) => marks.join("+"))).toEqual([
      "link:https://x.test/a:literal+italic",
      "link:http://www.x.test:literal+bold",
      "link:mailto:a@b.test:literal+strike:~~",
    ]);
  });

  it("an inline link whose text is its URL stays editable (null and angle are written alike)", () => {
    const parse = parseMarkdownToPm("[https://x.test](https://x.test) b\n", schema);
    expect(parse.blocks[0]!.editable).toBe(true);
  });

  it("an edit beside the literal changes only the typed bytes", () => {
    const parse = editableRoundTrip("Visit https://x.test/a now.\n");
    const edited = typeUnmarked(parse.doc, "now", " please");
    expect(saveAndReload(parse, edited)).toBe("Visit https://x.test/a now please.\n");
  });

  it("text edited inside the literal no longer implies the URL: written as an inline link", () => {
    const parse = editableRoundTrip("Visit https://x.test/a now.\n");
    const edited = typeInherited(parse.doc, "https://x.test/", "Z");
    expect(runs(edited)[1]).toEqual(["https://x.test/Za", ["link:https://x.test/a:literal"]]);
    expect(saveAndReload(parse, edited)).toBe("Visit [https://x.test/Za](https://x.test/a) now.\n");
  });

  it("a www literal whose text is edited becomes an inline link to the same URL", () => {
    const parse = editableRoundTrip("Go www.x.test today\n");
    const edited = typeInherited(parse.doc, "www.x", "y");
    expect(saveAndReload(parse, edited)).toBe("Go [www.xy.test](http://www.x.test) today\n");
  });

  describe("a character typed right after the literal, outside the link", () => {
    it("`.` is trailing punctuation GFM strips: written bare, not absorbed on reload", () => {
      const parse = editableRoundTrip("Visit https://x.test/a now\n");
      const edited = typeUnmarked(parse.doc, "https://x.test/a", ".");
      expect(saveAndReload(parse, edited)).toBe("Visit https://x.test/a. now\n");
    });

    it("`)` closing nothing is stripped too: written bare", () => {
      const parse = editableRoundTrip("Visit https://x.test/a now\n");
      const edited = typeUnmarked(parse.doc, "https://x.test/a", ")");
      expect(saveAndReload(parse, edited)).toBe("Visit https://x.test/a) now\n");
    });

    it("a letter would extend the URL: the link is written as an angle autolink instead", () => {
      const parse = editableRoundTrip("Visit https://x.test/a now\n");
      const edited = typeUnmarked(parse.doc, "https://x.test/a", "b");
      expect(saveAndReload(parse, edited)).toBe("Visit <https://x.test/a>b now\n");
    });

    it("a letter after a www literal: written as an inline link", () => {
      const parse = editableRoundTrip("Go www.x.test today\n");
      const edited = typeUnmarked(parse.doc, "www.x.test", "s");
      expect(saveAndReload(parse, edited)).toBe("Go [www.x.test](http://www.x.test)s today\n");
    });

    it("a letter typed BEFORE the literal: GFM needs a boundary there, so it is written as an angle autolink", () => {
      const parse = editableRoundTrip("Visit https://x.test/a now\n");
      const state = EditorState.create({ schema, doc: parse.doc });
      const edited = state.apply(state.tr.insert(posAfter(parse.doc, "Visit "), schema.text("x"))).doc;
      expect(saveAndReload(parse, edited)).toBe("Visit x<https://x.test/a> now\n");
    });
  });

  it("typed in the editor at the literal's right edge, `.`, `)` and a letter land outside the link (pm-literal-autolink-edge.ts)", () => {
    // The link mark is inclusive, so without the edge plugin the typed text
    // would join the link and the save would write `[https://x.test/a.](…)`.
    expect(schema.marks.link!.spec.inclusive).toBe(true);
    const expected: Record<string, string> = {
      ". next": "Visit https://x.test/a. next",
      ") next": "Visit https://x.test/a) next",
      "b next": "Visit <https://x.test/a>b next",
      " next": "Visit https://x.test/a next",
    };
    for (const [typed, saved] of Object.entries(expected)) {
      const editor = new Editor({ element: document.createElement("div"), extensions: pmExtensions() });
      try {
        const parse = parseMarkdownToPm("Visit https://x.test/a", editor.schema);
        editor.commands.setContent(parse.doc.toJSON());
        const view = editor.view;
        view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
        for (const ch of typed) {
          const { from, to } = view.state.selection;
          const handled = view.someProp("handleTextInput", (f) => f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)));
          if (handled !== true) view.dispatch(view.state.tr.insertText(ch, from, to));
        }
        const out = serializeBlockNode(editor.state.doc.child(0));
        expect(out, JSON.stringify(typed)).toBe(saved);
        const reloaded = parseMarkdownToPm(out, editor.schema);
        expect(reloaded.blocks[0]!.editable).toBe(true);
        expect(meaning(reloaded.doc.child(0))).toBe(meaning(editor.state.doc.child(0)));
      } finally {
        editor.destroy();
      }
    }
  });

  it("text added INSIDE the literal's link (the link itself extended) is written inline", () => {
    const parse = editableRoundTrip("Visit https://x.test/a now\n");
    for (const typed of [".", ")", "b"]) {
      const edited = typeInherited(parse.doc, "https://x.test/a", typed);
      expect(saveAndReload(parse, edited)).toBe(`Visit [https://x.test/a${typed}](https://x.test/a) now\n`);
    }
  });

  it("in a table cell: round trip, and an edit beside it", () => {
    const source = "| Site | Note |\n| --- | --- |\n| https://x.test/a | www.y.test |\n";
    const parse = editableRoundTrip(source);
    expect(runs(parse.doc).map(([, marks]) => marks.join("+"))).toEqual([
      "",
      "",
      "link:https://x.test/a:literal",
      "link:http://www.y.test:literal",
    ]);
    const edited = typeUnmarked(parse.doc, "https://x.test/a", " ok");
    expect(saveAndReload(parse, edited)).toBe("| Site | Note |\n| --- | --- |\n| https://x.test/a ok | www.y.test |\n");
    const glued = typeUnmarked(parse.doc, "https://x.test/a", "b");
    expect(serializeDocument(parse, glued)).toBe("| Site | Note |\n| --- | --- |\n| <https://x.test/a>b | www.y.test |\n");
  });

  it("a suggested insert beside a literal takes the whole-block replace (fix round 1: until #1462 gives spans)", () => {
    const parse = parseMarkdownToPm("Visit https://x.test/a now.\n", schema);
    expect(suggestWholeBlock(parse, (state) => buildTypeOverTr(state, posAfter(parse.doc, " now"), posAfter(parse.doc, " now"), " please"))).toBe(
      "Visit https://x.test/a now please.\n"
    );
  });

  it("typed fresh: a typed URL (the editor's autolink) is written <url> and reloads editable; a pasted one is a literal", () => {
    // Tiptap's autolink gives a typed URL a link mark made in the editor (mdAutolink null).
    const linked = schema.nodes.paragraph!.create(null, [
      schema.text("see "),
      schema.text("https://x.test/q", [schema.marks.link!.create({ href: "https://x.test/q" })]),
      schema.text(" now"),
    ]);
    const out = serializeBlockNode(linked);
    expect(out).toBe("see <https://x.test/q> now");
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[0]!.editable).toBe(true);
    expect(equalIgnoring(reloaded.doc.child(0), linked)).toBe(true);
    // A pasted bare URL goes through the projection (pm-paste.ts): a literal, written back bare.
    const pasted = parseMarkdownToPm("see https://x.test/q now", schema);
    expect(runs(pasted.doc)[1]).toEqual(["https://x.test/q", ["link:https://x.test/q:literal"]]);
    expect(serializeBlockNode(pasted.doc.child(0))).toBe("see https://x.test/q now");
  });

  it("a URL that is plain TEXT in the editor is a link in GFM: written bare, it reloads as an editable literal", () => {
    // mdast-util-gfm-autolink-literal links a text node's decoded value, so no
    // escape keeps a URL text; the projection reads it back as a literal.
    const text = schema.nodes.paragraph!.create(null, schema.text("see https://x.test/q now"));
    const out = serializeBlockNode(text);
    expect(out).toBe("see https://x.test/q now");
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[0]!.editable).toBe(true);
    expect(runs(reloaded.doc)[1]).toEqual(["https://x.test/q", ["link:https://x.test/q:literal"]]);
  });

  it("a link only the autolink transform finds has no source position: an island", () => {
    // An escaped URL, or one right after `)` or `#` (micromark's literal needs
    // a space, `(`, `*`, `_` or `~` before it; the transform takes any punctuation).
    for (const source of ["see https\\://x.test/q now\n", "a)www.x.test b\n", "#www.x.test b\n"]) {
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks[0]!.editable, source).toBe(false);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    }
  });

  it("text typed right before a literal that would leave it to the transform: the link is written inline", () => {
    const parse = editableRoundTrip("a www.x.test b\n");
    const edited = typeUnmarked(parse.doc, "a ", "(u)");
    expect(saveAndReload(parse, edited)).toBe("a (u)[www.x.test](http://www.x.test) b\n");
  });
});

describe("#1456 strikethrough", () => {
  it("round-trips `~~` and `~`, recording mdMarker", () => {
    const parse = editableRoundTrip("This plan is ~~cancelled~~ revived, ~once~ more.\n");
    expect(runs(parse.doc)).toEqual([
      ["This plan is ", []],
      ["cancelled", ["strike:~~"]],
      [" revived, ", []],
      ["once", ["strike:~"]],
      [" more.", []],
    ]);
  });

  it("nests with bold, italic, a link and a code span in both orders", () => {
    editableRoundTrip(
      "~~a **b** c~~ **a ~~b~~ c** ~~a *b* c~~ *a ~~b~~ c* ~~a [b](u) c~~ [a ~~b~~ c](u) ~~a `b` c~~\n"
    );
    // Over the same text, the mark ranked first is written outermost (as for
    // `**[x](u)**` today): strike inside bold, italic and a link.
    editableRoundTrip("**~~b~~** *~~d~~* [~~f~~](u) ~~`g`~~\n\n__~~a~~__ _~~b~~_\n");
    // Tildes that GFM does not read as a strike are text, written back bare.
    editableRoundTrip("x~~in**word**~~y ~~~c~~~\n");
  });

  it("an edit inside the strike, and beside it, changes only the typed bytes", () => {
    const parse = editableRoundTrip("This plan is ~~cancelled~~ revived.\n");
    const inside = typeInherited(parse.doc, "cancel", "XX");
    expect(runs(inside)[1]).toEqual(["cancelXXled", ["strike:~~"]]);
    expect(saveAndReload(parse, inside)).toBe("This plan is ~~cancelXXled~~ revived.\n");
    const beside = typeUnmarked(parse.doc, "revived", " again");
    expect(saveAndReload(parse, beside)).toBe("This plan is ~~cancelled~~ revived again.\n");
    const single = editableRoundTrip("A ~b~ c\n");
    expect(saveAndReload(single, typeInherited(single.doc, "~b".slice(1), "d"))).toBe("A ~bd~ c\n");
  });

  it("a `~` typed into text next to a strike is escaped; one that cannot pair stays bare", () => {
    const parse = editableRoundTrip("A ~~b~~ c\n");
    const glued = typeUnmarked(parse.doc, "A ", "~");
    expect(saveAndReload(parse, glued)).toBe("A \\~~~b~~ c\n");
    const loose = typeUnmarked(parse.doc, " c", " ~/home");
    expect(saveAndReload(parse, loose)).toBe("A ~~b~~ c ~/home\n");
  });

  it("text that would read as a strike when written bare is escaped (no strike mark in the block)", () => {
    const doc = schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create(null, schema.text("x ~y~ and ~~z~~ ~/p"))]);
    const out = serializeBlockNode(doc.child(0));
    expect(out).toBe("x \\~y\\~ and \\~\\~z\\~\\~ \\~/p");
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[0]!.editable).toBe(true);
    expect(runs(reloaded.doc)).toEqual([["x ~y~ and ~~z~~ ~/p", []]]);
    // A tilde that cannot pair is left alone.
    const plain = schema.nodes.paragraph!.create(null, schema.text("cd ~/src and a ~ b"));
    expect(serializeBlockNode(plain)).toBe("cd ~/src and a ~ b");
  });

  it("in a table cell: round trip, and an edit inside the strike", () => {
    const source = "| A | B |\n| - | - |\n| ~~old~~ | x ~y~ |\n";
    const parse = editableRoundTrip(source);
    const edited = typeInherited(parse.doc, "ol", "d-");
    expect(saveAndReload(parse, edited)).toBe("| A | B |\n| - | - |\n| ~~old-d~~ | x ~y~ |\n");
  });

  it("a suggested insert after the strike quotes the word before it, not the whole block", () => {
    const parse = parseMarkdownToPm("This plan is ~~cancelled~~ revived.\n", schema);
    const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const pos = posAfter(parse.doc, " revived");
    const tr = buildTypeOverTr(state0, pos, pos, " fully");
    const state = state0.apply(tr!);
    const payload = snapshotRegionPayload(state.doc, scanPendingRegions(state.doc)[0]!, parse);
    // Final fix round: a block holding a strike (`anchorsByChangedSpan`) quotes the
    // minimal changed span; a pure insert quotes the word before it.
    expect(payload).toEqual({ op: "insert", anchor: "revived", replacement: " fully", spliceByteOffset: 34, blockFallback: false });
  });

  it("a suggested insert right after the strike's closing delimiter quotes the whole strike", () => {
    const parse = parseMarkdownToPm("This plan is ~~cancelled~~ revived.\n", schema);
    const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const pos = posAfter(parse.doc, "cancelled");
    const tr = buildTypeOverTr(state0, pos, pos, "!");
    const state = state0.apply(tr!);
    const payload = snapshotRegionPayload(state.doc, scanPendingRegions(state.doc)[0]!, parse)!;
    // The quote never splits the `~~` run: the word before the insert is the
    // whole strike, delimiters included.
    expect(payload).toMatchObject({ anchor: "~~cancelled~~", blockFallback: false });
    const start = payload.spliceByteOffset - payload.anchor.length;
    expect(parse.source.slice(start, payload.spliceByteOffset)).toBe(payload.anchor);
    const accepted =
      payload.op === "insert"
        ? parse.source.slice(0, payload.spliceByteOffset) + payload.replacement! + parse.source.slice(payload.spliceByteOffset)
        : parse.source.slice(0, start) + (payload.replacement ?? "") + parse.source.slice(payload.spliceByteOffset);
    expect(accepted).toMatch(/^This plan is ~~cancelled!~~ revived\.\n$|^This plan is ~~cancelled~~! revived\.\n$/);
  });

  it("typed fresh: toggled on a selection, written `~~`, reloads editable", () => {
    const doc = schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create(null, schema.text("drop this word"))]);
    let state = EditorState.create({ schema, doc });
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 6, 10)));
    toggleMark(schema.marks["strike"]!)(state, (tr) => {
      state = state.apply(tr);
    });
    const out = serializeBlockNode(state.doc.child(0));
    expect(out).toBe("drop ~~this~~ word");
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[0]!.editable).toBe(true);
    expect(equalIgnoring(reloaded.doc.child(0), state.doc.child(0))).toBe(true);
    // A strike over a selection with a space at its edge keeps the space outside the delimiters.
    let spaced = EditorState.create({ schema, doc });
    spaced = spaced.apply(spaced.tr.setSelection(TextSelection.create(spaced.doc, 5, 11)));
    toggleMark(schema.marks["strike"]!)(spaced, (tr) => {
      spaced = spaced.apply(tr);
    });
    expect(serializeBlockNode(spaced.doc.child(0))).toBe("drop ~~this~~ word");
  });

  it("typed fresh: `~~word~~` typed in the editor becomes the mark (input rule) and saves as `~~word~~`", () => {
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: pmExtensions(),
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "drop " }] }] },
    });
    try {
      const view = editor.view;
      view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
      for (const ch of "~~this~~") {
        const { from, to } = view.state.selection;
        const handled = view.someProp("handleTextInput", (f) => f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)));
        if (handled !== true) view.dispatch(view.state.tr.insertText(ch, from, to));
      }
      const out = serializeBlockNode(editor.state.doc.child(0));
      expect(out).toBe("drop ~~this~~");
      const reloaded = parseMarkdownToPm(out, schema);
      expect(reloaded.blocks[0]!.editable).toBe(true);
      expect(runs(reloaded.doc)).toEqual([
        ["drop ", []],
        ["this", ["strike:~~"]],
      ]);
    } finally {
      editor.destroy();
    }
  });

  it("renders as <del> and parses <del>, <s> and <strike> back", () => {
    expect(schema.marks["strike"]!.spec.toDOM?.(schema.marks["strike"]!.create(), true)).toEqual(["del", {}, 0]);
    const tags = (schema.marks["strike"]!.spec.parseDOM ?? []).map((rule) => rule.tag).filter(Boolean);
    expect(tags).toEqual(["del", "s", "strike"]);
  });
});

describe("#1456 shapes that stay islands", () => {
  it("a strike around an atom (an image), or outside a bold, italic or link over the same text, is not reproducible", () => {
    for (const source of ["~~![a](i.png)~~ b\n", "~~a ![b](i.png)~~ c\n", "~~**a**~~\n", "~~*c*~~\n", "~~[e](u)~~\n"]) {
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks[0]!.editable, source).toBe(false);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    }
  });
});

// -- Fix round 1 (adversarial verify of U3.1) ---------------------------------
//
// Each case was a red repro (verify-u31-bytes / verify-u31-positions, now
// folded in here, in inline-html-code-span.test.ts and in the two
// inline-u31-*-fuzz files).

describe("#1456 fix round 1: strike delimiters follow the library's attention rules", () => {
  /** Toggle `mark` over the first occurrence of `needle` in a text node. */
  function toggleOver(doc: PMNode, needle: string, mark: string): PMNode {
    const to = posAfter(doc, needle);
    let state = EditorState.create({ schema, doc });
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, to - needle.length, to)));
    toggleMark(schema.marks[mark]!)(state, (tr) => {
      state = state.apply(tr);
    });
    return state.doc;
  }

  it("a strike glued to a word encodes the character outside, as `strong` does (`foo~~.b~~ar` would read as tildes)", () => {
    const parse = editableRoundTrip("foo.bar\n");
    expect(saveAndReload(parse, toggleOver(parse.doc, ".b", "strike"))).toBe("fo&#x6F;~~.b~~ar\n");
    // The bold analog, already right on main, writes the same shape.
    expect(saveAndReload(parse, toggleOver(parse.doc, ".b", "bold"))).toBe("fo&#x6F;**.b**ar\n");
  });

  it("strike before a letter, over `(r)` glued to a word, around a code span glued to a word", () => {
    const glued = editableRoundTrip("xa.b\n");
    saveAndReload(glued, toggleOver(glued.doc, "a.", "strike"));
    const paren = editableRoundTrip("x ~~(r)~~ y\n");
    const state = EditorState.create({ schema, doc: paren.doc });
    expect(saveAndReload(paren, state.apply(state.tr.delete(2, 3)).doc)).not.toContain("x~~(r)");
    // F2: "draft ~~`beta`~~" with "ft " deleted glues the strike to "dra".
    const code = editableRoundTrip("draft ~~`beta`~~ agent\n");
    const s2 = EditorState.create({ schema, doc: code.doc });
    saveAndReload(code, s2.apply(s2.tr.delete(4, 7)).doc);
  });

  it("a struck edge space is written inside the delimiters as a character reference and stays struck", () => {
    const parse = editableRoundTrip("> ~~x~~ (r)\n");
    const edited = typeInherited(parse.doc, "x", " ");
    expect(runs(edited)).toEqual([
      ["x ", ["strike:~~"]],
      [" (r)", []],
    ]);
    // The splice writes only the changed run; the untouched " (r)" keeps its bytes.
    expect(saveAndReload(parse, edited)).toBe("> ~~x&#x20;~~ (r)\n");
  });

  it("a strike across a link's edge keeps both", () => {
    const parse = editableRoundTrip("a [link](u) b\n");
    saveAndReload(parse, toggleOver(parse.doc, "nk", "strike"));
  });

  it("a strike over nothing but whitespace is dropped (no `~` run can be written around it)", () => {
    const paragraph = schema.nodes.paragraph!.create(null, [
      schema.text("a"),
      schema.text(" ", [schema.marks["strike"]!.create()]),
      schema.text("b"),
    ]);
    expect(serializeBlockNode(paragraph)).toBe("a b");
  });
});

describe("#1456 fix round 1: a literal is peeled inside an outer mark only when written bare", () => {
  function saveReloadEditable(source: string, edit: (doc: PMNode) => PMNode): string {
    const parse = editableRoundTrip(source);
    return saveAndReload(parse, edit(parse.doc));
  }

  it("a literal inside bold, edited after, keeps its bare bytes", () => {
    expect(saveReloadEditable("**https://x.test** z\n", (doc) => typeUnmarked(doc, " z", "y"))).toBe("**https://x.test** zy\n");
  });

  it("F1: typing inside a struck literal URL writes `[~~…~~](url)`, which reloads editable", () => {
    const out = saveReloadEditable("x ~~https://ex.test/a~~ y\n", (doc) => typeInherited(doc, "https://e", "z"));
    expect(out).toBe("x [~~https://ezx.test/a~~](https://ex.test/a) y\n");
  });

  it("F1b: deleting a character of an emphasized literal URL reloads editable", () => {
    saveReloadEditable("x *https://ex.test/abc* y\n", (doc) => {
      const state = EditorState.create({ schema, doc });
      const at = posAfter(doc, "https://ex.test/ab");
      return state.apply(state.tr.delete(at, at + 1)).doc;
    });
  });

  it("F1c: an unrelated edit beside an emphasized literal never writes `*<url>*`", () => {
    const out = saveReloadEditable("x *https://ex.test/a* www.ex.test y\n", (doc) => {
      const state = EditorState.create({ schema, doc });
      return state.apply(state.tr.insert(posAfter(doc, "www.ex.test") - "www.ex.test".length, schema.text("`"))).doc;
    });
    expect(out).not.toContain("*<https://");
  });
});

describe("#1456 fix round 1: unlinking a literal autolink is not offered", () => {
  it("unsetLink leaves a literal in place; an ordinary link still unlinks", () => {
    const editor = new Editor({ element: document.createElement("div"), extensions: pmExtensions() });
    try {
      const load = (source: string): void => {
        const parse = parseMarkdownToPm(source, editor.schema);
        editor.view.updateState(EditorState.create({ schema: editor.schema, doc: parse.doc, plugins: editor.state.plugins }));
      };
      load("see https://x.test now\n");
      editor.commands.setTextSelection({ from: 6, to: 12 });
      expect(selectionHasLiteralAutolink(editor.state)).toBe(true);
      expect(editor.commands.unsetLink()).toBe(false);
      expect(runs(editor.state.doc)[1]).toEqual(["https://x.test", ["link:https://x.test:literal"]]);
      load("see [x](https://x.test) now\n");
      editor.commands.setTextSelection({ from: 5, to: 6 });
      expect(selectionHasLiteralAutolink(editor.state)).toBe(false);
      expect(editor.commands.unsetLink()).toBe(true);
      expect(runs(editor.state.doc)).toEqual([["see x now", []]]);
    } finally {
      editor.destroy();
    }
  });
});

describe("#1456 suggestions beside a literal quote the minimal changed span", () => {
  function linkEnd(doc: PMNode): number {
    let at = -1;
    doc.descendants((node, pos) => {
      if (at < 0 && node.isText && node.marks.some((m) => m.type.name === "link")) at = pos + node.nodeSize;
      return true;
    });
    return at;
  }

  it("inserting a word right after a literal (the edge rule types it outside the link)", () => {
    const parse = editableRoundTrip("see https://ex.test/a now\n");
    const at = linkEnd(parse.doc);
    const accepted = suggestWholeBlock(parse, (state) => buildTypeOverTr(state, at, at, "x"));
    // GFM would take a letter typed after the URL into it, so the link is written `<url>`.
    expect(accepted).toBe("see <https://ex.test/a>x now\n");
    expect(parseMarkdownToPm(accepted, schema).blocks[0]!.editable).toBe(true);
  });

  it("deleting the space after a literal", () => {
    const parse = editableRoundTrip("see https://ex.test/a now\n");
    const at = linkEnd(parse.doc);
    const accepted = suggestWholeBlock(parse, (state) => buildDeleteCaptureTr(state, at, at + 1, 1));
    expect(accepted).toBe("see <https://ex.test/a>now\n");
  });
});

describe("#1456 final fix round: adjacent strike runs are one strike", () => {
  /** Which letters carry a strike (spaces aside). */
  function struckLetters(doc: PMNode): string {
    let out = "";
    doc.descendants((node) => {
      if (node.isText && node.marks.some((m) => m.type.name === "strike")) out += (node.text ?? "").replace(/\s/g, "");
      return true;
    });
    return out;
  }

  /** Save (spliced where it can be) and reload: every block editable, the bytes returned. */
  function saveEditable(parse: ParseResult, edited: PMNode): string {
    const out = serializeDocument(parse, edited);
    const reloaded = parseMarkdownToPm(out, schema);
    for (const block of reloaded.blocks) expect(block.editable, JSON.stringify(out)).toBe(true);
    return out;
  }

  function strikeSpace(doc: PMNode, after: string): PMNode {
    let state = EditorState.create({ schema, doc });
    const at = posAfter(doc, after);
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, at, at + 1)));
    toggleMark(schema.marks["strike"]!)(state, (tr) => {
      state = state.apply(tr);
    });
    return state.doc;
  }

  // GFM cannot write two touching strikes (`~a~~~b~~` is one run of five
  // tildes): the touching runs are written under the first run's delimiter.
  it("striking the space between `~a~` and `~~b~~` writes one `~` strike", () => {
    const parse = editableRoundTrip("~a~ ~~b~~\n");
    const edited = strikeSpace(parse.doc, "a");
    expect(struckLetters(edited)).toBe("ab");
    const out = saveEditable(parse, edited);
    expect(out).toBe("~a b~\n");
    const reloaded = parseMarkdownToPm(out, schema).doc;
    expect(reloaded.textContent).not.toContain("~");
    expect(struckLetters(reloaded)).toBe("ab");
  });

  it("typing a space at the end of `~a~` and deleting the separator writes one strike", () => {
    const parse = editableRoundTrip("~a~ ~~b~~\n");
    let state = EditorState.create({ schema, doc: parse.doc });
    const at = posAfter(parse.doc, "a");
    state = state.apply(state.tr.insertText(" ", at));
    state = state.apply(state.tr.delete(at + 1, at + 2));
    expect(struckLetters(state.doc)).toBe("ab");
    const out = saveEditable(parse, state.doc);
    const reloaded = parseMarkdownToPm(out, schema).doc;
    expect(reloaded.textContent, JSON.stringify(out)).not.toContain("~");
    expect(struckLetters(reloaded), JSON.stringify(out)).toBe("ab");
  });

  it("the delimiters the other way round (`~~a~~ ~b~`) take the first run's `~~`", () => {
    const parse = editableRoundTrip("~~a~~ ~b~\n");
    const out = saveEditable(parse, strikeSpace(parse.doc, "a"));
    expect(out).toBe("~~a b~~\n");
    expect(struckLetters(parseMarkdownToPm(out, schema).doc)).toBe("ab");
  });

  it("two strikes separated by an unstruck space stay two strikes, each with its own delimiter", () => {
    const parse = editableRoundTrip("~a~ ~~b~~ c\n");
    const edited = typeInherited(parse.doc, " c", "d");
    expect(saveAndReload(parse, edited)).toBe("~a~ ~~b~~ cd\n");
  });
});
