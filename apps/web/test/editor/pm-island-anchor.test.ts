// @vitest-environment jsdom
//
// #1187: island selections on the PM surfaces — which island holds the
// selection, and what a Comment on it anchors to when the fine-grained quote
// can't be trusted. #1172 Unit 2: the table-safe rule for those comments, and
// Suggest edit on one cell of a table island.

import { describe, expect, it } from "vitest";
import { tableCellAt } from "@draftmesh/contracts";

import { renderBlockHtml } from "../../src/editor/block-render";

import {
  escapeCellText,
  islandCommentAnchor,
  islandElementForSelection,
  islandSuggestTarget,
  tableCellSuggestTarget,
  TABLE_AMBIGUOUS_ROW_REASON,
  TABLE_CELL_CANNOT_WRITE_REASON,
  TABLE_MOVED_REASON,
  TABLE_ROW_HAS_MARKER_REASON,
  TABLE_SELECT_ONE_CELL_REASON,
  unescapeCellText,
} from "../../src/editor/pm/pm-island-anchor";

const TABLE = "| Part | Source |\n| --- | --- |\n| PN-1 | Acme |";

function selectionOver(start: Node, startOffset: number, end: Node, endOffset: number): Selection {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  return {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => range.toString(),
    getRangeAt: () => range,
  } as unknown as Selection;
}

describe("islandElementForSelection", () => {
  it("returns the island holding both endpoints, and null for a selection that leaves it", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<p>Prose</p><div class="pm-island"><p class="pm-island-notice">Locked.</p><div class="pm-island-content"><span>Acme</span></div></div>';
    const prose = root.querySelector("p")!.firstChild!;
    const cell = root.querySelector("span")!.firstChild!;
    expect(islandElementForSelection(selectionOver(cell, 0, cell, 4), root)).toBe(root.querySelector(".pm-island"));
    expect(islandElementForSelection(selectionOver(prose, 0, cell, 4), root)).toBeNull();
    expect(islandElementForSelection(null, root)).toBeNull();
    // Selecting the island's own notice is not selecting its content.
    const notice = root.querySelector(".pm-island-notice")!.firstChild!;
    expect(islandElementForSelection(selectionOver(notice, 0, notice, 6), root)).toBeNull();
  });
});

describe("islandCommentAnchor", () => {
  it("falls back to the whole block, found by its bytes, when the selection can't be mapped", () => {
    const source = `Intro.\n\n${TABLE}\n`;
    const anchor = islandCommentAnchor(null, source, { kind: "Table", rawText: TABLE, sourceFrom: 0 });
    expect(anchor).toEqual({ quote: TABLE, spliceByteOffset: source.indexOf(TABLE) });
  });

  it("prefers the occurrence nearest the island's parse-time offset", () => {
    const source = `${TABLE}\n\nBetween.\n\n${TABLE}\n`;
    const second = source.lastIndexOf(TABLE);
    const anchor = islandCommentAnchor(null, source, { kind: "Table", rawText: TABLE, sourceFrom: second - 3 });
    expect(anchor?.spliceByteOffset).toBe(second);
  });

  it("quotes the selected cell only while the island sits where it was parsed", () => {
    const source = `${TABLE}\n`;
    const root = document.createElement("div");
    // Cell markup as renderBlockHtml emits it: data-sourcepos in source offsets.
    const at = source.indexOf("Acme");
    root.innerHTML = `<div class="pm-island"><div class="pm-island-content"><div data-dm-render-root=""><table><tbody><tr><td data-sourcepos="3:10:${at}-3:14:${at + 4}">Acme</td></tr></tbody></table></div></div></div>`;
    document.body.appendChild(root);
    const text = root.querySelector("td")!.firstChild!;
    const sel = selectionOver(text, 0, text, 4);
    const island = { kind: "Table", rawText: TABLE, sourceFrom: 0 };
    expect(islandCommentAnchor(sel, source, island)).toEqual({ quote: "Acme", spliceByteOffset: at });
    // Text typed above the table moved it: the parse-time offsets are stale.
    const edited = `New line.\n\n${source}`;
    expect(islandCommentAnchor(sel, edited, island)).toEqual({ quote: TABLE, spliceByteOffset: edited.indexOf(TABLE) });
    root.remove();
  });

  it("is null once the island's bytes are gone from the source", () => {
    expect(islandCommentAnchor(null, "Only prose now.\n", { kind: "Table", rawText: TABLE, sourceFrom: 0 })).toBeNull();
  });
});

/**
 * A rendered table island over `source` (which starts with `table`), each
 * cell stamped with its source span the way renderBlockHtml does, and a
 * selection over `text` inside the `nth` cell whose content is `cellContent`.
 */
function islandSelection(source: string, table: string, cellContent: string, nth = 0, text = cellContent) {
  let at = -1;
  for (let k = 0; k <= nth; k++) at = source.indexOf(`| ${cellContent} `, at + 1);
  const contentAt = at + 2;
  const root = document.createElement("div");
  root.innerHTML = `<div class="pm-island"><div class="pm-island-content"><div data-dm-render-root=""><table><tbody><tr><td data-sourcepos="1:1:${contentAt}-1:1:${contentAt + cellContent.length}">${cellContent}</td></tr></tbody></table></div></div></div>`;
  document.body.appendChild(root);
  const node = root.querySelector("td")!.firstChild!;
  const offset = cellContent.indexOf(text);
  const sel = selectionOver(node, offset, node, offset + text.length);
  return { sel, island: { kind: "Table", rawText: table, sourceFrom: 0 }, cleanup: () => root.remove() };
}

const REQS = "| ID | Done |\n| --- | --- |\n| R1 | Yes |\n| R2 | Yes |";

describe("islandCommentAnchor in a table (#1172 Unit 2)", () => {
  it("widens a repeated cell value to its row, and a repeated row to the whole table", () => {
    const source = `${REQS}\n`;
    const { sel, island, cleanup } = islandSelection(source, REQS, "Yes", 0);
    expect(islandCommentAnchor(sel, source, island)).toEqual({ quote: "| R1 | Yes |", spliceByteOffset: source.indexOf("| R1 |") });
    cleanup();

    const twice = "| ID | Done |\n| --- | --- |\n| R1 | Yes |\n| R1 | Yes |";
    const again = islandSelection(`${twice}\n`, twice, "Yes", 1);
    expect(islandCommentAnchor(again.sel, `${twice}\n`, again.island)).toEqual({ quote: twice, spliceByteOffset: 0 });
    again.cleanup();
  });
});

describe("islandSuggestTarget (#1172 Unit 2)", () => {
  it("anchors a unique cell value to itself and replaces just that text", () => {
    const source = `${REQS}\n`;
    const { sel, island, cleanup } = islandSelection(source, REQS, "R2");
    const target = islandSuggestTarget(sel, source, island, true);
    cleanup();
    expect(target.ok).toBe(true);
    if (!target.ok) return;
    expect(target.anchor).toEqual({ quote: "R2", spliceByteOffset: source.indexOf("R2") });
    expect(target.cellText).toBe("R2");
    expect(target.toPayload("R2")).toBeNull();
    expect(target.toPayload("R2b")).toEqual({ op: "replace", replacement: "R2b" });
    expect(target.toPayload("")).toEqual({ op: "delete" });
    expect(target.toPayload("two\nlines")).toBeNull();
  });

  it("widens a repeated value to the row and swaps only that cell's content, keeping the padding", () => {
    const table = "| ID | Done   |\n| --- | --- |\n| R1 | Yes    |\n| R2 | Yes    |";
    const source = `Intro.\n\n${table}\n`.slice("Intro.\n\n".length);
    const { sel, island, cleanup } = islandSelection(source, table, "Yes", 1, "Ye");
    const target = islandSuggestTarget(sel, source, island, true);
    cleanup();
    expect(target.ok).toBe(true);
    if (!target.ok) return;
    expect(target.anchor.quote).toBe("| R2 | Yes    |");
    // The whole cell, not the partial selection, since the composer edits the cell.
    expect(target.cellText).toBe("Yes");
    expect(target.toPayload("No")).toEqual({ op: "replace", replacement: "| R2 | No    |" });
    // A cleared cell keeps its pipes and padding.
    expect(target.toPayload("")).toEqual({ op: "replace", replacement: "| R2 |     |" });
  });

  it("stays dimmed with a reason for a repeated row, a moved table, a ragged table and a code block", () => {
    const twice = "| ID | Done |\n| --- | --- |\n| R1 | Yes |\n| R1 | Yes |";
    const dup = islandSelection(`${twice}\n`, twice, "Yes", 0);
    expect(islandSuggestTarget(dup.sel, `${twice}\n`, dup.island, true)).toEqual({ ok: false, reason: TABLE_AMBIGUOUS_ROW_REASON });
    expect(islandSuggestTarget(dup.sel, `New.\n\n${twice}\n`, dup.island, true)).toEqual({ ok: false, reason: TABLE_MOVED_REASON });
    expect(islandSuggestTarget(null, `${twice}\n`, dup.island, true)).toEqual({ ok: false, reason: TABLE_SELECT_ONE_CELL_REASON });
    dup.cleanup();

    const ragged = "| ID | Done |\n| --- | --- |\n| R1 | Yes | extra |";
    const r = islandSelection(`${ragged}\n`, ragged, "R1");
    expect(islandSuggestTarget(r.sel, `${ragged}\n`, r.island, false)).toEqual({
      ok: false,
      reason: "This table uses formatting DraftMesh can't rewrite exactly, so it can't be redlined here. Comment on it, or ask an editor to change it.",
    });
    r.cleanup();

    const code = "```\nx\n```";
    expect(islandSuggestTarget(null, `${code}\n`, { kind: "FencedCode", rawText: code, sourceFrom: 0 }, true)).toEqual({
      ok: false,
      reason: "This code block is written in a way DraftMesh can't rewrite exactly, so it can't be redlined here. Comment on the code, or edit it in code view.",
    });
  });

  it("shows an escaped pipe as a pipe and writes it back escaped", () => {
    const table = "| ID | Note |\n| --- | --- |\n| R1 | a \\| b |";
    const source = `${table}\n`;
    const { sel, island, cleanup } = islandSelection(source, table, "a \\| b");
    const target = islandSuggestTarget(sel, source, island, true);
    cleanup();
    expect(target.ok).toBe(true);
    if (!target.ok) return;
    expect(target.cellText).toBe("a | b");
    expect(target.toPayload("a | c")).toEqual({ op: "replace", replacement: "a \\| c" });
  });
});

describe("cell text escaping (#1172 Unit 2)", () => {
  it("escapes a bare pipe, leaves other backslash escapes alone, and round-trips", () => {
    expect(escapeCellText("a | b")).toBe("a \\| b");
    expect(escapeCellText("\\*x\\* | y")).toBe("\\*x\\* \\| y");
    expect(unescapeCellText("a \\| b \\*")).toBe("a | b \\*");
    expect(escapeCellText(unescapeCellText("a \\| b"))).toBe("a \\| b");
  });
});

describe("review fixes (#1172 Unit 2)", () => {
  /** A real island over `table` (rendered by renderBlockHtml) and a selection over rendered `text` in it. */
  function renderedSelection(table: string, text: string) {
    const root = document.createElement("div");
    root.innerHTML = `<div class="pm-island"><div class="pm-island-content"><div data-dm-render-root="">${renderBlockHtml(table, 0)}</div></div></div>`;
    document.body.appendChild(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Text | null = null;
    while (walker.nextNode()) {
      if ((walker.currentNode.textContent ?? "").includes(text)) {
        node = walker.currentNode as Text;
        break;
      }
    }
    expect(node).not.toBeNull();
    const at = node!.textContent!.indexOf(text);
    const sel = selectionOver(node!, at, node!, at + text.length);
    return { sel, island: { kind: "Table", rawText: table, sourceFrom: 0 }, cleanup: () => root.remove() };
  }

  /** Apply a cell target's payload for `typed` and count the edited row's cells. */
  function cellsAfter(source: string, target: ReturnType<typeof islandSuggestTarget>, typed: string): number {
    expect(target.ok).toBe(true);
    if (!target.ok) return -1;
    const payload = target.toPayload(typed);
    expect(payload).not.toBeNull();
    if (payload === null || "refused" in payload) return -1;
    const { quote, spliceByteOffset: at } = target.anchor;
    const replacement = payload.op === "replace" ? payload.replacement : "";
    const next = source.slice(0, at) + replacement + source.slice(at + quote.length);
    return tableCellAt(next, at)?.rowCellCount ?? -1;
  }

  it("never splits an escaped pipe, so the replaced cell keeps its row's shape", () => {
    const table = "| ID | Note |\n| --- | --- |\n| R1 | a\\|b |";
    const source = `${table}\n`;
    for (const [text, typed] of [["a", "x"], ["|b", "|x"]] as const) {
      const { sel, island, cleanup } = renderedSelection(table, text);
      const target = islandSuggestTarget(sel, source, island, true);
      cleanup();
      expect(target.ok).toBe(true);
      if (!target.ok) continue;
      expect(target.cellText.endsWith("\\")).toBe(false);
      expect(cellsAfter(source, target, typed)).toBe(2);
    }
  });

  it("doubles a typed trailing backslash so it can't escape the closing pipe", () => {
    expect(escapeCellText("abc\\")).toBe("abc\\\\");
    expect(escapeCellText("abc\\\\")).toBe("abc\\\\");
    const table = "|ID|Note|X|\n|---|---|---|\n|R1|abc|x|";
    const source = `${table}\n`;
    const { sel, island, cleanup } = renderedSelection(table, "abc");
    const target = islandSuggestTarget(sel, source, island, true);
    cleanup();
    expect(cellsAfter(source, target, "abc\\")).toBe(3);
  });

  it("keeps a marker inside a row out of every quote and payload", () => {
    const marker = '<!-- @draftmesh{"type":"comment","id":"c1"} -->';
    const table = `| ID | Done |\n| --- | --- |\n| R1 | ${marker}Yes |\n| R2 | Yes |`;
    const source = `${table}\n`;
    const { sel, island, cleanup } = renderedSelection(table, "Yes");
    expect(islandSuggestTarget(sel, source, island, true)).toEqual({ ok: false, reason: TABLE_ROW_HAS_MARKER_REASON });
    const comment = islandCommentAnchor(sel, source, island);
    cleanup();
    expect(comment?.quote.includes("<!--")).toBe(false);
  });
});

describe("the composer refuses typed text the row can't carry (#1172 Unit 5)", () => {
  it("a blanked edge cell of a pipe-less row, or line-start syntax in its first cell, is refused with the reason; a piped row takes both", () => {
    const pipeless = "h1 | h2\n-- | --\na | b\nc | d";
    const source = `${pipeless}\n`;
    const at = (text: string): number => source.indexOf(text);
    const span = { start: 0, end: pipeless.length };
    const first = tableCellSuggestTarget(source, at("a"), at("a") + 1, span);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.toPayload("")).toEqual({ refused: TABLE_CELL_CANNOT_WRITE_REASON });
    expect(first.toPayload("# x")).toEqual({ refused: TABLE_CELL_CANNOT_WRITE_REASON });
    expect(first.toPayload("x")).toEqual({ op: "replace", replacement: "x" });
    const last = tableCellSuggestTarget(source, at("b"), at("b") + 1, span);
    expect(last.ok && last.toPayload("")).toEqual({ refused: TABLE_CELL_CANNOT_WRITE_REASON });
    const header = tableCellSuggestTarget(source, at("h1"), at("h1") + 2, span);
    expect(header.ok && header.toPayload("")).toEqual({ refused: TABLE_CELL_CANNOT_WRITE_REASON });

    const piped = "| h1 | h2 |\n| -- | -- |\n| a | b |";
    const pipedSource = `${piped}\n`;
    const pipedFirst = tableCellSuggestTarget(pipedSource, pipedSource.indexOf("a"), pipedSource.indexOf("a") + 1, { start: 0, end: piped.length });
    expect(pipedFirst.ok && pipedFirst.toPayload("")).toEqual({ op: "delete" });
    expect(pipedFirst.ok && pipedFirst.toPayload("# x")).toEqual({ op: "replace", replacement: "# x" });
  });
});
