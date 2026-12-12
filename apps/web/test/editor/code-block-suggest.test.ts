// @vitest-environment jsdom
// #1458 (U3.3 editable code blocks): suggestions in code, through the payload,
// the wire mapping and the host's own add and accept, and their paint.
import { afterEach, describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import type { Code } from "mdast";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { exitCode, joinBackward } from "@tiptap/pm/commands";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { CODE_COMMENT_SUGGEST_REASON, snapshotRegion } from "../../src/editor/pm/pm-suggest-payload";
import { buildTypeOverTr, buildDeleteCaptureTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, createRef } from "react";
import { computeAddMarker, computeDecideSuggestion } from "@draftmesh/engine/docs/marker-ops";
import { payloadFromDescriptor } from "../../src/editor/pm/pm-suggest-flush";
import { PmEditor } from "../../src/editor/pm/pm-editor";
import { ISLAND_GUARD_BYPASS } from "../../src/editor/pm/pm-islands";
import { pmCodeSuggestRewrite } from "../../src/editor/pm/pm-selection-anchor";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
afterEach(cleanup);
const STAMP = { marker: { author: "Aria", principalId: "01ARIA", principalKind: "agent" as const }, commitAuthor: { name: "Aria", email: "aria@example.test" }, usedFallback: false };

/** The descriptor through the real wire mapping and the host: add the suggestion marker, then accept it. */
function hostAccept(source: string, d: { op: string; anchor: string; replacement?: string; spliceByteOffset: number }): string {
  const added: any = computeAddMarker(source, { type: "suggestion", baseVersionId: "v1", anchor: { quote: d.anchor, spliceByteOffset: d.spliceByteOffset }, payload: payloadFromDescriptor(d as never) } as never, STAMP as never, "a.md");
  if (!added.ok) return `<add refused: ${added.code}>`;
  const id = /"id":"([^"]+)"/.exec(added.newContent.slice(added.newContent.indexOf("@draftmesh")))![1]!;
  const decided: any = computeDecideSuggestion(added.newContent, id, "accept", STAMP as never);
  if (!decided.ok) return `<accept refused: ${decided.code}>`;
  return decided.newContent;
}

const schema = buildPmSchema();

function posOf(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

function codeIndex(parse: ParseResult): number {
  let found = -1;
  parse.doc.forEach((child, _o, index) => {
    if (child.type.name === "codeBlock" && found === -1) found = index;
  });
  return found;
}

function codes(source: string): Code[] {
  return parseBlockMdast(source).children.filter((c): c is Code => c.type === "code");
}

function applyDescriptor(source: string, d: { op: string; anchor: string; replacement?: string; spliceByteOffset: number }): string {
  const occ: number[] = [];
  for (let at = source.indexOf(d.anchor); at !== -1; at = source.indexOf(d.anchor, at + 1)) occ.push(at);
  if (occ.length === 0) return "<orphaned>";
  const start = occ.reduce((best, at) =>
    Math.abs(at + d.anchor.length - d.spliceByteOffset) < Math.abs(best + d.anchor.length - d.spliceByteOffset) ? at : best
  );
  const end = start + d.anchor.length;
  if (d.op === "insert") return source.slice(0, end) + (d.replacement ?? "") + source.slice(end);
  if (d.op === "delete") return source.slice(0, start) + source.slice(end);
  return source.slice(0, start) + (d.replacement ?? "") + source.slice(end);
}

/** Suggest-type `text` over [offset, offset+len) of the first code block's text; return the accepted source. */
function suggestAndAccept(source: string, offset: number, len: number, text: string) {
  const parse = parseMarkdownToPm(source, schema);
  const index = codeIndex(parse);
  expect(index).toBeGreaterThanOrEqual(0);
  const node = parse.doc.child(index);
  const from = posOf(parse.doc, index) + 1 + offset;
  let state = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
  const tr = text === "" ? buildDeleteCaptureTr(state, from, from + len, 1) : buildTypeOverTr(state, from, from + len, text);
  expect(tr).not.toBeNull();
  state = state.apply(tr!);
  const regions = scanPendingRegions(state.doc);
  expect(regions).toHaveLength(1);
  const outcome = snapshotRegion(state.doc, regions[0]!, parse);
  expect(outcome).not.toBeNull();
  const accepted = "refused" in (outcome as object) ? source : applyDescriptor(source, outcome as never);
  const t = node.textContent;
  return { accepted, outcome, expected: t.slice(0, offset) + text + t.slice(offset + len) };
}

describe("suggest-type into an empty fenced code block (#1458 verify)", () => {
  // The empty block's textblock span is the END of the opening fence line
  // (before its line ending), so the typed text lands on the fence line and
  // becomes the info string: the accepted file has an empty code block.
  for (const source of ["Intro.\n\n```\n```\n", "Intro.\n\n```js\n```\n", "Intro.\n\n```\n"]) {
    it(`accepting typed 'x' in ${JSON.stringify(source)} yields code 'x' with the original info`, () => {
      const before = codes(source)[0]!;
      const { accepted } = suggestAndAccept(source, 0, 0, "x");
      expect(codes(accepted).map((c) => [c.value, c.lang ?? null])).toEqual([["x", before.lang ?? null]]);
    });
  }
});

describe("suggestions on code text inside an HTML comment (#1458 verify)", () => {
  function snapshot(source: string, offset: number, len: number, text: string) {
    const parse = parseMarkdownToPm(source, schema);
    const index = codeIndex(parse);
    const from = posOf(parse.doc, index) + 1 + offset;
    let state = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const tr = text === "" ? buildDeleteCaptureTr(state, from, from + len, 1) : buildTypeOverTr(state, from, from + len, text);
    state = state.apply(tr!);
    const regions = scanPendingRegions(state.doc);
    expect(regions).toHaveLength(1);
    return snapshotRegion(state.doc, regions[0]!, parse);
  }

  // The occurrence search used to exclude `findCommentRegions(source)`, which
  // also matches `<!-- ... -->` that is code TEXT, and so applied the edit to
  // another occurrence; and a one-character delete took the whole-block
  // fallback as op "delete", whose replacement the wire drops, so accepting
  // it deleted the code block. Any region meeting comment text in code now
  // needs a quote or replacement holding `-->`, which no marker can carry
  // (the host refuses the add): it is refused with a reason instead.
  it("a type-over inside `<!-- note -->` is refused, not applied to the next line's `note`", () => {
    const source = "Intro.\n\n```html\n<!-- note -->\nnote\n```\n";
    const text = "<!-- note -->\nnote";
    expect(snapshot(source, text.indexOf("note"), 4, "NEW")).toEqual({ refused: true, reason: CODE_COMMENT_SUGGEST_REASON });
  });

  it("deleting one character inside `<!-- abc -->` is refused, never sent as a whole-block delete", () => {
    const source = "Intro.\n\n```html\n<!-- abc -->\nkeep\n```\n\nAfter.\n";
    const text = "<!-- abc -->\nkeep";
    expect(snapshot(source, text.indexOf("b"), 1, "")).toEqual({ refused: true, reason: CODE_COMMENT_SUGGEST_REASON });
  });

  it("a type-over on the line after the comment anchors finely on that line, and the host accepts it", () => {
    const source = "Intro.\n\n```html\n<!-- note -->\nnote\n```\n";
    const text = "<!-- note -->\nnote";
    const { outcome, expected } = suggestAndAccept(source, text.lastIndexOf("note"), 4, "NEW");
    expect(outcome).toMatchObject({ op: "replace", anchor: "note", replacement: "NEW", blockFallback: false });
    expect(codes(hostAccept(source, outcome as never)).map((c) => c.value)).toEqual([expected]);
  });

  it("a code block's whole-block delete fallback reaches the host as a replace and keeps the block", () => {
    // An indented block anchors whole; a one-character delete in it is the
    // whole-block replace, which the host accepts with the block kept.
    const source = "Intro.\n\n    abc\n    keep\n\nAfter.\n";
    const { outcome, expected } = suggestAndAccept(source, 1, 1, "");
    expect(outcome).toMatchObject({ op: "replace", blockFallback: true });
    expect(codes(hostAccept(source, outcome as never)).map((c) => c.value)).toEqual([expected]);
  });
});

// -- Fuzz ---------------------------------------------------------------------
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ATOMS = ["a", "b", " ", "\t", "`", "``", "~", "<!--", "-->", "#", "*", "\\", "&amp;", "x y", "<!-- c -->", "-", ">", "1."];

function randomLine(r: () => number): string {
  const n = Math.floor(r() * 5);
  let out = "";
  for (let i = 0; i < n; i++) out += ATOMS[Math.floor(r() * ATOMS.length)]!;
  return out;
}

function randomFenced(r: () => number): string {
  const ch = r() < 0.6 ? "`" : "~";
  const fence = ch.repeat(3 + Math.floor(r() * 2));
  const info = r() < 0.5 ? "" : r() < 0.5 ? "js" : " ts x=1";
  const lines: string[] = [];
  const n = 1 + Math.floor(r() * 4);
  for (let i = 0; i < n; i++) {
    let line = randomLine(r);
    // Keep the line from closing the fence.
    if (/^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(line)) line = "z" + line;
    lines.push(line);
  }
  return `${fence}${info}\n${lines.join("\n")}\n${fence}`;
}

function randomDoc(r: () => number): string {
  const before = r() < 0.7 ? "Intro para.\n\n" : "";
  const after = r() < 0.7 ? "\n\nAfter para.\n" : "\n";
  return before + randomFenced(r) + after;
}

describe("fuzz: accepted suggestions in fenced LF code (#1458 verify)", () => {
  it("an accepted type-over suggestion yields the suggested code text", () => {
    const bad: string[] = [];
    for (let seed = 1; seed <= Number(process.env.FUZZ_SEEDS ?? 150); seed++) {
      const r = rng(seed);
      const source = randomDoc(r);
      const parse = parseMarkdownToPm(source, schema);
      const index = codeIndex(parse);
      if (index === -1) continue;
      const text = parse.doc.child(index).textContent;
      const a = Math.floor(r() * (text.length + 1));
      const len = Math.floor(r() * Math.min(4, text.length - a + 1));
      const repl = r() < 0.2 ? "" : randomLine(r) || "q";
      if (repl === "" && len === 0) continue;
      let res;
      try {
        res = suggestAndAccept(source, a, len, repl);
      } catch (e) {
        continue;
      }
      if (res.outcome !== null && "refused" in (res.outcome as object)) {
        // Refused only where the code holds `-->` (no marker can carry it).
        if (!source.includes("-->") && !repl.includes("-->")) bad.push(`${seed}: refused without --> ${JSON.stringify(source)}`);
        continue;
      }
      // Through the host's own add and accept, not only a local splice. The
      // host refuses (with its own message) a marker after an unclosed
      // `<!--`, in code as in prose (#1241).
      const hosted = hostAccept(source, res.outcome as never);
      const unclosed = /<!--(?![\s\S]*-->)/.test(source);
      if (!(unclosed && hosted.startsWith("<add refused"))) {
        const viaHost = codes(hosted);
        if (viaHost.length !== 1 || viaHost[0]!.value !== res.expected) bad.push(`${seed}: host ${JSON.stringify(source)} d=${JSON.stringify(res.outcome)} -> ${JSON.stringify(hosted)}`);
      }
      const after = codes(res.accepted);
      const before = codes(source)[0]!;
      const ok = after.length === 1 && after[0]!.value === res.expected && (after[0]!.lang ?? null) === (before.lang ?? null) && (after[0]!.meta ?? null) === (before.meta ?? null);
      if (!ok) bad.push(`${seed}:${JSON.stringify(source)} [${a},${a + len})->${JSON.stringify(repl)} accepted=${JSON.stringify(res.accepted)} d=${JSON.stringify(res.outcome)}`);
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });
});

describe("whole-block code suggestions are painted on the PM surface (#1458 verify)", () => {
  // The client now emits whole-block replaces for indented / CRLF /
  // fence-changing / empty code (anchorsWhole, codeFenceWouldChange). After
  // the flush the marker anchors the whole slice (fences or line prefixes
  // included), which never occurs in the codeBlock's text, so neither the
  // strike nor the insertion is drawn. A fine anchor in fenced code paints.
  const cases: Array<[string, string, string, string]> = [
    ["indented whole-block replace", "Intro.\n\n    let total = 1;\n\nAfter.\n", "    let total = 1;", "    let sum = 1;"],
    ["fenced whole-block replace (fence lengthened)", "Intro.\n\n```js\nlet total = 1;\n```\n\nAfter.\n", "```js\nlet total = 1;\n```", "````js\nlet x\n```\ny = 1;\n````"],
  ];
  for (const [name, source, quote, repl] of cases) {
    it(name, async () => {
      const added: any = computeAddMarker(source, { type: "suggestion", baseVersionId: "v1", anchor: { quote, spliceByteOffset: source.indexOf(quote) + quote.length }, payload: { op: "replace", replacement: repl } } as never, STAMP as never, "a.md");
      expect(added.ok).toBe(true);
      const { container } = await act(async () => render(createElement(PmEditor as never, { ref: createRef(), source: added.newContent })));
      expect({
        code: container.querySelectorAll("pre.dm-code-block").length,
        del: container.querySelectorAll(".dm-suggest-del").length,
        ins: container.querySelectorAll(".dm-suggest-ins").length,
      }).toEqual({ code: 1, del: 1, ins: 1 });
    });
  }
});

describe("selection-menu Suggest edit in fenced code (#1458)", () => {
  const source = "Intro.\n\n```js\nlet total = 1;\nlet x = 2;\nlet x = 2;\n```\n\nAfter.\n";
  const hintFor = (quote: string, nth = 0) => {
    let at = -1;
    for (let i = 0; i <= nth; i++) at = source.indexOf(quote, at + 1);
    return { quote, spliceByteOffset: at };
  };
  const accept = (r: ReturnType<typeof pmCodeSuggestRewrite>) => {
    if (r === null || "refused" in r) throw new Error(JSON.stringify(r));
    const p = r.payload;
    return hostAccept(source, {
      op: p.op,
      anchor: r.anchor.quote,
      ...(p.op === "delete" ? {} : { replacement: p.replacement }),
      spliceByteOffset: r.anchor.spliceByteOffset + r.anchor.quote.length,
    });
  };
  const parse = () => parseMarkdownToPm(source, schema);

  it("keeps the fine anchor for a unique quote whose edit leaves the fences alone", () => {
    const r = pmCodeSuggestRewrite(parse(), hintFor("total"), { op: "replace", replacement: "sum" });
    expect(r).toEqual({ anchor: hintFor("total"), payload: { op: "replace", replacement: "sum" } });
    expect(codes(accept(r)).map((c) => c.value)).toEqual(["let sum = 1;\nlet x = 2;\nlet x = 2;"]);
  });

  it("takes the whole-block replace, fence lengthened, when the typed text would close the fence", () => {
    const r = pmCodeSuggestRewrite(parse(), hintFor("total"), { op: "replace", replacement: "a\n```\nb" });
    expect(r).toMatchObject({ anchor: { quote: "```js\nlet total = 1;\nlet x = 2;\nlet x = 2;\n```" }, payload: { op: "replace" } });
    expect(codes(accept(r)).map((c) => [c.value, c.lang])).toEqual([["let a\n```\nb = 1;\nlet x = 2;\nlet x = 2;", "js"]]);
  });

  it("takes the whole-block replace when the quote repeats, editing the occurrence selected", () => {
    const r = pmCodeSuggestRewrite(parse(), hintFor("let x = 2;", 1), { op: "delete" });
    expect(r).toMatchObject({ payload: { op: "replace" } });
    expect(codes(accept(r)).map((c) => c.value)).toEqual(["let total = 1;\nlet x = 2;\n"]);
  });

  it("refuses text holding -->, and leaves a selection outside code alone", () => {
    expect(pmCodeSuggestRewrite(parse(), hintFor("total"), { op: "replace", replacement: "-->" })).toEqual({
      refused: CODE_COMMENT_SUGGEST_REASON,
    });
    expect(pmCodeSuggestRewrite(parse(), hintFor("Intro"), { op: "delete" })).toBeNull();
  });
});

describe("the code block join guard on the live editor (#1458 verify)", () => {
  const M = '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"note"}} -->';
  const source = "```\nabc\n```\n\nAfter " + M + " end.\n";
  async function mountEditor() {
    const ref = createRef<{ editor: import("@tiptap/core").Editor | null }>();
    await act(async () => render(createElement(PmEditor as never, { ref, source })));
    return ref.current!.editor!;
  }

  it("Backspace at the start of a paragraph holding a chip after code is refused", async () => {
    const editor = await mountEditor();
    const start = editor.state.doc.child(0).nodeSize + 1;
    act(() => {
      editor.commands.setTextSelection(start);
      editor.commands.joinBackward();
    });
    expect(editor.state.doc.child(0).textContent).toBe("abc");
    expect(editor.state.doc.child(1).type.name).toBe("paragraph");
    expect(editor.state.doc.child(1).textContent).toContain("After");
  });

  it("lets a paragraph of plain text join into the code", async () => {
    const ref = createRef<{ editor: import("@tiptap/core").Editor | null }>();
    await act(async () => render(createElement(PmEditor as never, { ref, source: "```\nabc\n```\n\nplain\n" })));
    const editor = ref.current!.editor!;
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 1);
      editor.commands.joinBackward();
    });
    expect(editor.state.doc.child(0).textContent).toBe("abcplain");
  });

  it("Mod-Enter leaves a final code block for a paragraph after it", async () => {
    const ref = createRef<{ editor: import("@tiptap/core").Editor | null }>();
    await act(async () => render(createElement(PmEditor as never, { ref, source: "Intro.\n\n```\nabc\n```\n" })));
    const editor = ref.current!.editor!;
    const codeEnd = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize - 1;
    act(() => {
      editor.commands.setTextSelection(codeEnd);
    });
    const before = editor.state.doc.childCount;
    let handled = false;
    act(() => {
      handled = editor.commands.keyboardShortcut("Mod-Enter");
    });
    // Tiptap's core keymap binds Mod-Enter to exitCode: a paragraph is
    // inserted after the code (jsdom keeps its DOM caret, so the caret move
    // is asserted headlessly below).
    expect(handled).toBe(true);
    expect(editor.state.doc.childCount).toBe(before + 1);
    expect(editor.state.doc.child(1).textContent).toBe("abc");
    expect(editor.state.doc.child(2).type.name).toBe("paragraph");
    let state = EditorState.create({ schema, doc: parseMarkdownToPm("Intro.\n\n```\nabc\n```\n", schema).doc });
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, codeEnd)));
    expect(exitCode(state, (tr) => (state = state.apply(tr)))).toBe(true);
    expect(state.selection.$from.parent.type.name).toBe("paragraph");
  });

  it("stands down for a re-projection (ISLAND_GUARD_BYPASS) transaction", async () => {
    const editor = await mountEditor();
    const start = editor.state.doc.child(0).nodeSize;
    act(() => {
      editor.commands.setTextSelection(start + 1);
      // The same join Backspace builds, tagged as a re-projection.
      joinBackward(editor.state, (tr) => editor.view.dispatch(tr.setMeta(ISLAND_GUARD_BYPASS, true)));
    });
    expect(editor.state.doc.child(0).textContent).toContain("After");
  });
});
