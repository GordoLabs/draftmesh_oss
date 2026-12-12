// @vitest-environment jsdom

// #1456 (one-model editor U3.1, spec D3), build unit B: inline HTML (the
// `htmlInline` atom) and non-canonical code spans (the code mark's `mdTicks`
// / `mdPad`). Each construct: a byte-identical no-op round trip with the span
// builder's agreement, an edit inside and beside it (only the typed bytes
// change), a table cell, nesting in emphasis and links, a suggested insert
// beside it, and the construct made fresh in the editor. The shapes that must
// stay islands are pinned at the end.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DOMParser as PMDOMParser, type Mark, type Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { toggleMark } from "@tiptap/pm/commands";

import { Editor } from "@tiptap/core";
import { findCommentRegions } from "@draftmesh/contracts";
import { buildPmSchema, insertsUnwritableCellHtml, pmExtensions } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { equalIgnoring } from "../../src/editor/pm/pm-probe";
import { buildDeleteCaptureTr, buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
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

/** Every inline leaf of `doc`: text with its marks (a code mark with its form), or an atom's raw bytes. */
function leaves(doc: PMNode): Array<[string, string[]]> {
  const out: Array<[string, string[]]> = [];
  const describeMark = (mark: Mark): string =>
    mark.type.name === "code" ? `code:${String(mark.attrs["mdTicks"])}:${String(mark.attrs["mdPad"])}` : mark.type.name;
  doc.descendants((node) => {
    if (node.isText) out.push([node.text ?? "", node.marks.map(describeMark)]);
    else if (node.type.name === "htmlInline") out.push([`html:${String(node.attrs["rawText"])}`, node.marks.map(describeMark)]);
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

/** The PM position of the first `htmlInline` atom whose raw text is `raw`. */
function atomPos(doc: PMNode, raw: string): number {
  let at = -1;
  doc.descendants((node, pos) => {
    if (at < 0 && node.type.name === "htmlInline" && node.attrs["rawText"] === raw) at = pos;
    return at < 0;
  });
  if (at < 0) throw new Error(`atom ${raw} not found`);
  return at;
}

/** Insert `text` after `anchor`, inheriting the marks there as typing does. */
function typeInherited(doc: PMNode, anchor: string, text: string): PMNode {
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.insertText(text, posAfter(doc, anchor))).doc;
}

/** Insert `text` after `anchor` carrying no marks. */
function typeUnmarked(doc: PMNode, anchor: string, text: string): PMNode {
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.insert(posAfter(doc, anchor), schema.text(text))).doc;
}

/** What a block means: its JSON without the attributes that say how it is written (a code span's form included). */
function meaning(node: PMNode): string {
  return JSON.stringify(node.toJSON(), (key, value: unknown) =>
    key === "mdTicks" || key === "mdPad" || key === "mdLegacySerialization" || key === "mdSoftWrapBefore" ? undefined : value
  );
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

/**
 * Suggest through `build` (a capture transaction over a state carrying the
 * suggest plugins) and return the source with the payload accepted. In a
 * block holding inline HTML or a code span written in a remembered form (or
 * holding a backtick), the payload quotes the minimal changed span, snapped
 * out of every token (pm-suggest-payload.ts `anchorsByChangedSpan`, final fix round,
 * until #1462 gives spans): never the whole block here. `whole: false`
 * asserts a fine anchor in a block without a trigger.
 */
function suggestAccepted(
  parse: ParseResult,
  build: (state: EditorState) => ReturnType<typeof buildTypeOverTr>,
  whole = true
): string {
  const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
  const tr = build(state0);
  expect(tr).not.toBeNull();
  const state = state0.apply(tr!);
  const regions = scanPendingRegions(state.doc);
  expect(regions).toHaveLength(1);
  const payload = snapshotRegionPayload(state.doc, regions[0]!, parse)!;
  expect(payload).not.toBeNull();
  const block = parse.blocks[regions[0]!.blockIndex]!;
  if (whole) {
    // Whole only when the block is too small to quote a unique smaller span.
    expect(payload.blockFallback).toBe(payload.anchor === parse.source.slice(block.from, block.to));
    expect(findCommentRegions(payload.anchor)).toEqual([]);
  } else {
    expect(payload.blockFallback).toBe(false);
  }
  const start = payload.op === "insert" ? payload.spliceByteOffset : payload.spliceByteOffset - payload.anchor.length;
  expect(parse.source.slice(payload.spliceByteOffset - payload.anchor.length, payload.spliceByteOffset)).toBe(payload.anchor);
  return parse.source.slice(0, start) + (payload.replacement ?? "") + parse.source.slice(payload.spliceByteOffset);
}

/** `suggestAccepted` for an insert of `text` right after `anchor`. */
function suggestInsertAfter(parse: ParseResult, anchor: string, text: string, whole = true): string {
  return suggestAccepted(parse, (state) => buildTypeOverTr(state, posAfter(parse.doc, anchor), posAfter(parse.doc, anchor), text), whole);
}

describe("#1456 inline HTML (htmlInline)", () => {
  it("round-trips inline tags and a plain comment byte for byte, one atom per tag", () => {
    const parse = editableRoundTrip("Line one<br>line two.\n\nPress <kbd>Ctrl</kbd>+<kbd>C</kbd> now.\n\na <!-- note --> b <span class=\"x\">z</span>\n");
    expect(leaves(parse.doc).map(([text]) => text)).toEqual([
      "Line one",
      "html:<br>",
      "line two.",
      "Press ",
      "html:<kbd>",
      "Ctrl",
      "html:</kbd>",
      "+",
      "html:<kbd>",
      "C",
      "html:</kbd>",
      " now.",
      "a ",
      "html:<!-- note -->",
      " b ",
      'html:<span class="x">',
      "z",
      "html:</span>",
    ]);
    editableRoundTrip("# Title <sup>1</sup>\n\n- item <b>x</b>\n- two\n\n> q <i>y</i> end\n");
  });

  it("an edit inside the tags and beside them changes only the typed bytes", () => {
    const parse = editableRoundTrip("Press <kbd>Ctrl</kbd> now.\n");
    expect(saveAndReload(parse, typeInherited(parse.doc, "Ctrl", "+Shift"))).toBe("Press <kbd>Ctrl+Shift</kbd> now.\n");
    expect(saveAndReload(parse, typeInherited(parse.doc, " now", " please"))).toBe("Press <kbd>Ctrl</kbd> now please.\n");
    expect(saveAndReload(parse, typeInherited(parse.doc, "Press", " the"))).toBe("Press the <kbd>Ctrl</kbd> now.\n");
  });

  it("deleting an atom is an ordinary deletion: its bytes go (it is not a marker)", () => {
    const parse = editableRoundTrip("Line one<br>line two.\n");
    const at = atomPos(parse.doc, "<br>");
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.delete(at, at + 1)).doc;
    expect(saveAndReload(parse, edited)).toBe("Line oneline two.\n");
  });

  it("in a table cell: round trip, and an edit inside and beside the tags", () => {
    const source = "| Key | Note |\n| --- | --- |\n| <kbd>A</kbd> | b<br>c |\n";
    const parse = editableRoundTrip(source);
    expect(saveAndReload(parse, typeInherited(parse.doc, "A", "lt"))).toBe("| Key | Note |\n| --- | --- |\n| <kbd>Alt</kbd> | b<br>c |\n");
    expect(saveAndReload(parse, typeUnmarked(parse.doc, "c", " d"))).toBe("| Key | Note |\n| --- | --- |\n| <kbd>A</kbd> | b<br>c d |\n");
  });

  it("nests in emphasis, strong and a link, the atom carrying the marks around it", () => {
    const parse = editableRoundTrip("*press <kbd>x</kbd> now* and **a <b>c</b>** and [l <i>m</i> n](u)\n");
    const atoms = leaves(parse.doc).filter(([text]) => text.startsWith("html:"));
    expect(atoms).toEqual([
      ["html:<kbd>", ["italic"]],
      ["html:</kbd>", ["italic"]],
      ["html:<b>", ["bold"]],
      ["html:</b>", ["bold"]],
      ["html:<i>", ["link"]],
      ["html:</i>", ["link"]],
    ]);
    expect(saveAndReload(parse, typeInherited(parse.doc, "x", "y"))).toBe(
      "*press <kbd>xy</kbd> now* and **a <b>c</b>** and [l <i>m</i> n](u)\n"
    );
    expect(saveAndReload(parse, typeInherited(parse.doc, "m", "m"))).toBe(
      "*press <kbd>x</kbd> now* and **a <b>c</b>** and [l <i>mm</i> n](u)\n"
    );
  });

  it("a suggested insert beside the tags takes the whole-block replace", () => {
    const parse = parseMarkdownToPm("Press <kbd>Ctrl</kbd> now.\n", schema);
    expect(suggestInsertAfter(parse, " now", " please")).toBe("Press <kbd>Ctrl</kbd> now please.\n");
    // Right after the text between two tags (the estimate once anchored it after the closing tag).
    const kbd = editableRoundTrip("<kbd>kbd</kbd> x\n");
    expect(suggestInsertAfter(kbd, "kbd", "Z")).toBe("<kbd>kbdZ</kbd> x\n");
  });

  it("F5: a suggested one-character delete never lands inside a tag (`<br>` becoming `<b>`)", () => {
    const source =
      "- agent a19@ex.test ` delta ` **~~delta delta~~** ~~delta~~ review\n- notes ~~https://ex.test/s98~~ ` draft ` <kbd>beta</kbd> gamma<br>draft gamma\n";
    const parse = editableRoundTrip(source);
    const at = posAfter(parse.doc, "draft g") - 1;
    const accepted = suggestAccepted(parse, (state) => buildDeleteCaptureTr(state, at, at + 1, 1));
    expect(accepted).toContain("gamma<br>draft amma");
  });

  it("typed fresh: a typed tag is text, written escaped, and reloads editable as text", () => {
    const paragraph = schema.nodes.paragraph!.create(null, schema.text("Press <kbd>x</kbd> now"));
    const out = serializeBlockNode(paragraph);
    expect(out).not.toBe("Press <kbd>x</kbd> now");
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[0]!.editable).toBe(true);
    expect(leaves(reloaded.doc)).toEqual([["Press <kbd>x</kbd> now", []]]);
    // The same bytes loaded from a file (or pasted as markdown with block
    // structure, which pm-paste.ts runs through the projection) are the atoms.
    const pasted = parseMarkdownToPm("Press <kbd>x</kbd> now", schema);
    expect(leaves(pasted.doc).map(([text]) => text)).toEqual(["Press ", "html:<kbd>", "x", "html:</kbd>", " now"]);
  });

  it("a block-level tag or a comment left at a line start is written as it is, and reloads as an HTML-block island", () => {
    for (const [source, saved] of [
      ["a <div> b\n", "<div> b\n"],
      ["x <!-- note --> y\n", "<!-- note --> y\n"],
    ] as const) {
      const parse = editableRoundTrip(source);
      const state = EditorState.create({ schema, doc: parse.doc });
      const edited = state.apply(state.tr.delete(1, 3)).doc;
      expect(() => serializeBlockNode(edited.child(0))).not.toThrow();
      expect(serializeDocument(parse, edited)).toBe(saved);
      // The token survives; the block is an island, as a marker chip whose leading text was deleted is.
      expect(parseMarkdownToPm(saved, schema).blocks[0]!.editable).toBe(false);
    }
    // An inline tag at a line start stays inline: written and reloaded.
    const inline = editableRoundTrip("a <kbd>x</kbd> b\n");
    const s2 = EditorState.create({ schema, doc: inline.doc });
    expect(saveAndReload(inline, s2.apply(s2.tr.delete(1, 3)).doc)).toBe("<kbd>x</kbd> b\n");
  });

  it("renders the tag as text in a muted chip, never as markup; a paste is trusted only for a real token", () => {
    const node = schema.nodes["htmlInline"]!.create({ rawText: "<img src=x onerror=alert(1)>" });
    const spec = schema.nodes["htmlInline"]!.spec.toDOM!(node) as unknown as [string, Record<string, string>, string];
    expect(spec[0]).toBe("span");
    expect(spec[1]["class"]).toBe("dm-html-inline");
    expect(spec[2]).toBe("<img src=x onerror=alert(1)>");
    const parseHtml = (html: string): PMNode => {
      const div = document.createElement("div");
      div.innerHTML = html;
      return PMDOMParser.fromSchema(schema).parse(div);
    };
    const kept = parseHtml('<p>a<span data-dm-html-inline="" data-dm-html-raw="&lt;kbd&gt;">&lt;kbd&gt;</span>b</p>');
    expect(leaves(kept).map(([text]) => text)).toEqual(["a", "html:<kbd>", "b"]);
    const forged = parseHtml(
      '<p>a<span data-dm-html-inline="" data-dm-html-raw="&lt;!-- @draftmesh{&quot;id&quot;:&quot;x&quot;} --&gt;">x</span>b</p>'
    );
    expect(leaves(forged).some(([text]) => text.startsWith("html:"))).toBe(false);
    const notAToken = parseHtml('<p>a<span data-dm-html-inline="" data-dm-html-raw="plain">x</span>b</p>');
    expect(leaves(notAToken).some(([text]) => text.startsWith("html:"))).toBe(false);
  });

  it("a code mark toggled over a range that holds the atom: the atom is written outside the span, its bytes kept", () => {
    const parse = editableRoundTrip("a <kbd>x</kbd> b\n");
    let state = EditorState.create({ schema, doc: parse.doc });
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, state.doc.child(0).nodeSize - 1)));
    toggleMark(schema.marks.code!)(state, (tr) => {
      state = state.apply(tr);
    });
    const out = serializeBlockNode(state.doc.child(0));
    expect(out).toBe("`a `<kbd>`x`</kbd>` b`");
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[0]!.editable).toBe(true);
    expect(leaves(reloaded.doc).filter(([text]) => text.startsWith("html:")).map(([text]) => text)).toEqual(["html:<kbd>", "html:</kbd>"]);
  });
});

describe("#1456 code spans as written (mdTicks / mdPad)", () => {
  it("round-trips padded and multi-backtick spans byte for byte, remembering only a non-library form", () => {
    const parse = editableRoundTrip("Use `` a`b `` for a literal backtick, ` x ` padded, ``y`` doubled and `z` plain.\n");
    expect(leaves(parse.doc).filter(([, marks]) => marks.length > 0)).toEqual([
      ["a`b", ["code:2:true"]],
      ["x", ["code:1:true"]],
      ["y", ["code:2:false"]],
      ["z", ["code:null:null"]],
    ]);
    editableRoundTrip("``` a``b ```\n\n`  two  `\n\n` `\n");
  });

  it("a span wrapped across lines in the library's form stays editable, at the top level and in a list item", () => {
    const top = editableRoundTrip("a `x\ny` b\n");
    expect(saveAndReload(top, typeUnmarked(top.doc, " b", "c"))).toBe("a `x\ny` bc\n");
    const item = editableRoundTrip("- a `x\n  y` b\n");
    expect(saveAndReload(item, typeUnmarked(item.doc, " b", "c"))).toBe("- a `x\n  y` bc\n");
  });

  it("an edit inside the span, and beside it, changes only the typed bytes", () => {
    const parse = editableRoundTrip("Use `` a`b `` here.\n");
    expect(saveAndReload(parse, typeInherited(parse.doc, "a`", "c"))).toBe("Use `` a`cb `` here.\n");
    expect(saveAndReload(parse, typeUnmarked(parse.doc, "here", " too"))).toBe("Use `` a`b `` here too.\n");
  });

  describe("an edit that leaves the remembered form invalid writes a valid one", () => {
    it("a backtick run of exactly the fence's length: other ticks", () => {
      const parse = editableRoundTrip("Use `` a`b `` here.\n");
      expect(saveAndReload(parse, typeInherited(parse.doc, "a`", "`"))).toBe("Use `a``b` here.\n");
    });

    it("a longer run than the fence: the remembered form is kept", () => {
      const parse = editableRoundTrip("Use `` a`b `` here.\n");
      expect(saveAndReload(parse, typeInherited(parse.doc, "a`", "``"))).toBe("Use `` a```b `` here.\n");
    });

    it("an unpadded value now ending in a backtick: padded", () => {
      const parse = editableRoundTrip("Use ``ab`` here.\n");
      expect(saveAndReload(parse, typeInherited(parse.doc, "ab", "`"))).toBe("Use `` ab` `` here.\n");
    });

    it("an unpadded value now starting and ending with a space: padded", () => {
      const parse = editableRoundTrip("Use ``ab`` here.\n");
      const state = EditorState.create({ schema, doc: parse.doc });
      const at = posAfter(parse.doc, "ab");
      const codeMarks = state.doc.resolve(at).marks();
      const edited = state.apply(state.tr.insert(at, schema.text(" ", codeMarks)).insert(at - 2, schema.text(" ", codeMarks))).doc;
      expect(leaves(edited)[1]![0]).toBe(" ab ");
      expect(saveAndReload(parse, edited)).toBe("Use `  ab  ` here.\n");
    });

    it("a padded value that is now all spaces: unpadded", () => {
      const parse = editableRoundTrip("Use ` x ` here.\n");
      const at = posAfter(parse.doc, "x");
      const state = EditorState.create({ schema, doc: parse.doc });
      const edited = state.apply(state.tr.insertText(" ", at - 1, at)).doc;
      expect(saveAndReload(parse, edited)).toBe("Use ` ` here.\n");
    });
  });

  it("a fresh code mark next to a remembered one is one span, written in one form", () => {
    const parse = editableRoundTrip("A `` x `` B\n");
    const edited = typeUnmarked(parse.doc, "x", "y");
    let state = EditorState.create({ schema, doc: edited });
    const at = posAfter(edited, "y");
    state = state.apply(state.tr.addMark(at - 1, at, schema.marks.code!.create()));
    expect(leaves(state.doc).map(([text, marks]) => `${text}|${marks.join("+")}`)).toEqual(["A |", "x|code:2:true", "y|code:null:null", " B|"]);
    // Two marks over one span: the bytes, and the reload is one span holding both.
    const out = serializeDocument(parse, state.doc);
    expect(out).toBe("A `` xy `` B\n");
    expect(serializeBlockNode(state.doc.child(0))).toBe("A `` xy `` B");
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[0]!.editable).toBe(true);
    expect(leaves(reloaded.doc)).toEqual([["A ", []], ["xy", ["code:2:true"]], [" B", []]]);
  });

  it("in a table cell (a pipe written `\\|`): round trip, and an edit inside", () => {
    const source = "| a | b |\n| - | - |\n| `` x\\|y `` | ` z ` |\n";
    const parse = editableRoundTrip(source);
    expect(leaves(parse.doc).filter(([, marks]) => marks.length > 0)).toEqual([
      ["x|y", ["code:2:true"]],
      ["z", ["code:1:true"]],
    ]);
    expect(saveAndReload(parse, typeInherited(parse.doc, "x|", "|w"))).toBe("| a | b |\n| - | - |\n| `` x\\|\\|wy `` | ` z ` |\n");
    expect(saveAndReload(parse, typeInherited(parse.doc, "z", "z"))).toBe("| a | b |\n| - | - |\n| `` x\\|y `` | ` zz ` |\n");
  });

  it("nests in emphasis and a link", () => {
    const parse = editableRoundTrip("*a `` b`c `` d* and [`` x ``](u)\n");
    expect(leaves(parse.doc).filter(([, marks]) => marks.some((m) => m.startsWith("code")))).toEqual([
      ["b`c", ["italic", "code:2:true"]],
      ["x", ["link", "code:2:true"]],
    ]);
    expect(saveAndReload(parse, typeInherited(parse.doc, "b`c", "!"))).toBe("*a `` b`c! `` d* and [`` x ``](u)\n");
  });

  it("a suggested insert beside the span quotes a span outside it", () => {
    const parse = parseMarkdownToPm("Use `` a`b `` here.\n", schema);
    expect(suggestInsertAfter(parse, " here", " now")).toBe("Use `` a`b `` here now.\n");
    // After a padded span's twin text (the estimate once anchored inside the span).
    expect(suggestInsertAfter(editableRoundTrip("`` x `` x\n"), " x", "Z")).toBe("`` x `` xZ\n");
    // The library's own form keeps its fine anchor.
    expect(suggestInsertAfter(editableRoundTrip("`x` y\n"), "y", "Z", false)).toBe("`x` yZ\n");
  });

  it("F3 / F4: deleting the space after a padded span, or a span's leading content backtick, deletes exactly that", () => {
    const padded = editableRoundTrip("a ` x ` b\n");
    const afterX = posAfter(padded.doc, "x");
    expect(suggestAccepted(padded, (state) => buildDeleteCaptureTr(state, afterX, afterX + 1, 1))).toBe("a ` x `b\n");
    const ticked = editableRoundTrip("agent `` `tick `` alpha\n");
    const tick = posAfter(ticked.doc, "`tick") - "`tick".length;
    expect(suggestAccepted(ticked, (state) => buildDeleteCaptureTr(state, tick, tick + 1, 1))).toBe("agent `tick` alpha\n");
    // Controls: an italic and a canonical span keep their fine anchors.
    for (const source of ["a *x* b\n", "a `x` b\n"]) {
      const parse = editableRoundTrip(source);
      const at = posAfter(parse.doc, "x");
      expect(suggestAccepted(parse, (state) => buildDeleteCaptureTr(state, at, at + 1, 1), false)).toBe(source.replace("x* b", "x*b").replace("x` b", "x`b"));
    }
  });

  it("typed fresh: code toggled on text holding a backtick is written as the library writes it and reloads editable", () => {
    const doc = schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create(null, schema.text("run a`b now"))]);
    let state = EditorState.create({ schema, doc });
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 5, 8)));
    toggleMark(schema.marks.code!)(state, (tr) => {
      state = state.apply(tr);
    });
    const out = serializeBlockNode(state.doc.child(0));
    expect(out).toBe("run ``a`b`` now");
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[0]!.editable).toBe(true);
    expect(equalIgnoring(reloaded.doc.child(0), state.doc.child(0))).toBe(true);
    expect(leaves(reloaded.doc)[1]).toEqual(["a`b", ["code:null:null"]]);
  });
});

describe("#1456 fix round 1: an htmlInline holding `|` or `\\` cannot enter a table cell", () => {
  it("the transaction putting one in a cell is refused; one without them, or one outside a table, is not", () => {
    const editor = new Editor({ element: document.createElement("div"), extensions: pmExtensions() });
    try {
      const source = '| a | b |\n| - | - |\n| c | d |\n\nx <abbr title="p|q">y</abbr> <kbd>z</kbd>\n';
      const parse = editableRoundTrip(source);
      const state = EditorState.create({ schema: editor.schema, doc: parse.doc, plugins: editor.state.plugins });
      const atom = (raw: string): PMNode => parse.doc.nodeAt(atomPos(parse.doc, raw))!;
      const inCell = posAfter(parse.doc, "c");
      const piped = state.tr.insert(inCell, atom('<abbr title="p|q">'));
      expect(insertsUnwritableCellHtml(piped)).toBe(true);
      expect(state.apply(piped).doc.eq(parse.doc)).toBe(true);
      const plain = state.tr.insert(inCell, atom("<kbd>"));
      expect(insertsUnwritableCellHtml(plain)).toBe(false);
      expect(state.apply(plain).doc.eq(parse.doc)).toBe(false);
      const prose = state.tr.insert(posAfter(parse.doc, "x "), atom('<abbr title="p|q">'));
      expect(insertsUnwritableCellHtml(prose)).toBe(false);
      // The table a refused move would have produced cannot be written, which is why it is refused.
      expect(() => serializeDocument(parse, piped.doc)).toThrow();
    } finally {
      editor.destroy();
    }
  });
});

describe("#1456 shapes that stay islands", () => {
  it("a malformed or legacy marker comment, inline HTML across a line, and flow HTML", () => {
    for (const source of [
      "a <!-- @draftmesh{not json --> b\n",
      'a <!-- @comment{"id":"x","text":"y"} --> b\n',
      "a <!-- DRAFTMESH_QUESTION: {} --> b\n",
      "a <span\nclass=\"x\">b</span> c\n",
      "<div>\nblock\n</div>\n",
    ]) {
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks.every((block) => !block.editable), source).toBe(true);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    }
  });

  it("a code span wrapped across lines in a form the library does not write (padded, or more backticks than it needs)", () => {
    for (const source of ["a `` x\ny `` b\n", "a ``x\ny`` b\n"]) {
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks[0]!.editable, source).toBe(false);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    }
  });
});

describe("#1456 final fix round: a type-1 tag left at a line start does not swallow the document", () => {
  // An opening `<pre`, `<script`, `<style` or `<textarea` at a line start
  // begins an HTML block that ends only at its closing tag: written bare, every
  // later block would reload inside one island. It is written after `&#x20;`.
  for (const tag of ["<pre>", "<script>", "<style>", "<textarea>", "<PRE class=\"x\">"]) {
    it(`deleting the text before ${tag} keeps the later blocks unchanged and editable`, () => {
      const source = `x ${tag} y\n\nNext para.\n\n- item\n`;
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks[0]!.editable).toBe(true);
      const state = EditorState.create({ schema, doc: parse.doc });
      const edited = state.apply(state.tr.delete(1, 3)).doc;
      const saved = serializeDocument(parse, edited);
      expect(saved).toBe(`&#x20;${tag} y\n\nNext para.\n\n- item\n`);
      const reloaded = parseMarkdownToPm(saved, schema);
      expect(reloaded.blocks.map((b) => [b.kind, b.editable])).toEqual([
        ["Paragraph", true],
        ["Paragraph", true],
        ["BulletList", true],
      ]);
      expect(reloaded.doc.child(1).eq(parse.doc.child(1))).toBe(true);
      expect(reloaded.doc.child(2).eq(parse.doc.child(2))).toBe(true);
      // The tag is still one inline atom, after the one visible space.
      expect(leaves(reloaded.doc).slice(0, 2)).toEqual(leaves(parse.doc).slice(0, 2).map(([t, m], i) => [i === 0 ? " " : t, m]));
    });
  }

  it("the whole-block serializer writes the same guard", () => {
    const parse = parseMarkdownToPm("x <script> y\n", schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    expect(serializeBlockNode(state.apply(state.tr.delete(1, 3)).doc.child(0))).toBe("&#x20;<script> y");
  });

  it("a type-1 tag in a list item's first line is guarded too", () => {
    const parse = parseMarkdownToPm("- x <pre> y\n\nNext.\n", schema);
    expect(parse.blocks[0]!.editable).toBe(true);
    const at = posAfter(parse.doc, "x ");
    const state = EditorState.create({ schema, doc: parse.doc });
    const saved = serializeDocument(parse, state.apply(state.tr.delete(at - 2, at)).doc);
    const reloaded = parseMarkdownToPm(saved, schema);
    expect(saved.endsWith("\n\nNext.\n")).toBe(true);
    expect(reloaded.blocks.map((b) => b.editable)).toEqual([true, true]);
  });

  it("any other tag at a line start keeps the round-1 behaviour (written as is)", () => {
    const parse = parseMarkdownToPm("x <kbd>K</kbd> y\n", schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    expect(serializeBlockNode(state.apply(state.tr.delete(1, 3)).doc.child(0))).toBe("<kbd>K</kbd> y");
    // Not at a line start, a type-1 tag is written as is.
    const pre = parseMarkdownToPm("x <pre> y\n", schema);
    expect(serializeBlockNode(pre.doc.child(0))).toBe("x <pre> y");
  });
});
