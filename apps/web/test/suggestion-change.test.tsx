// @vitest-environment jsdom
//
// Issue #762: the shared suggestion change — lane model, card budget, safe
// rendering, Source fidelity, the reason slot and the --dm-sc-* tokens.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  PresentationToggle,
  SuggestionChange,
  SuggestionReason,
} from "../src/ui/suggestion-change";
import {
  CARD_DIFF_LINES,
  LANE_LINE_CHARS,
  lanePreview,
  reasonNeedsClamp,
  reasonText,
  suggestionFullColumns,
  suggestionLanes,
} from "../src/ui/suggestion-diff";
import { FragmentMarkdown, InertImage } from "../src/ui/markdown-view";
import { anchorDisplayText } from "../src/workspaces/anchor-display";
import { tableSuggestionView } from "../src/ui/suggestion-table";
import { TABLE_DOC, tableSuggestionFixture } from "./fixtures/table-suggestion-fixture";
import { parseMarkers, type Annotation } from "@draftmesh/contracts";
import { computeAddMarker } from "@draftmesh/engine/docs/marker-ops";
import {
  DELETE,
  EMPTY_REASON,
  HOSTILE,
  HOSTILE_REASON,
  INSERT_6000,
  INSERT_INLINE,
  INSERT_LIST_6,
  INSERT_LONG_LINE,
  INSERT_SHORT,
  LONG_REASON,
  MARKDOWN_ANCHOR_DELETE,
  MARKDOWN_ANCHOR_REPLACE,
  ORPHANED,
  PAYLOAD_INVALID,
  REPLACE,
  REPLACE_EMPTY,
  UNICODE,
} from "./fixtures/suggestion-fixtures";

const __dirname = dirname(fileURLToPath(import.meta.url));

afterEach(() => {
  cleanup();
});

function replacementOf(m: { payload: unknown }): string {
  return (m.payload as { replacement: string }).replacement;
}

function isHigh(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLow(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

describe("fixtures", () => {
  it("INSERT_6000 matches the observed marker", () => {
    const r = replacementOf(INSERT_6000);
    expect(r.startsWith("\n\n## 13. As built (")).toBe(true);
    expect(r.length).toBeGreaterThan(5500);
    expect(r.length).toBeLessThan(5900);
    expect(r.split("\n").length - 1).toBe(17);
    expect(r).toContain("**");
    expect(r).toContain("`");
    expect((INSERT_6000.payload as { text: string }).text.length).toBe(239);
  });

  it("UNICODE puts a surrogate pair across the hard cut", () => {
    const r = replacementOf(UNICODE);
    const cap = CARD_DIFF_LINES * LANE_LINE_CHARS;
    expect(isHigh(r.charCodeAt(cap - 1))).toBe(true);
    expect(isLow(r.charCodeAt(cap))).toBe(true);
    expect(/\s/.test(r)).toBe(false);
  });
});

describe("suggestionLanes", () => {
  it("insert: raw anchor as context, raw replacement as added", () => {
    expect(suggestionLanes(INSERT_INLINE)).toEqual({
      op: "insert",
      context: "Status: done.",
      removed: null,
      added: " Shipped.",
    });
  });

  it("delete: raw anchor removed, nothing added", () => {
    expect(suggestionLanes(DELETE)).toEqual({
      op: "delete",
      context: null,
      removed: DELETE.anchor,
      added: null,
    });
  });

  it("replace: both, and an empty replacement is valid", () => {
    expect(suggestionLanes(REPLACE)).toEqual({
      op: "replace",
      context: null,
      removed: "Ship in Q3.",
      added: "Ship in Q4.",
    });
    expect(suggestionLanes(REPLACE_EMPTY)?.added).toBe("");
  });

  it("returns the RAW markdown anchor, never anchorDisplayText output", () => {
    expect(suggestionLanes(MARKDOWN_ANCHOR_DELETE)?.removed).toBe(MARKDOWN_ANCHOR_DELETE.anchor);
    expect(suggestionLanes(MARKDOWN_ANCHOR_REPLACE)?.removed).toBe("- **bold** item\n- second item");
  });

  it("narrows invalid payloads to null (#758)", () => {
    expect(suggestionLanes(PAYLOAD_INVALID)).toBeNull();
    expect(suggestionLanes({ type: "comment", anchor: "a", payload: { op: "delete" } })).toBeNull();
    expect(suggestionLanes({ anchor: "a", payload: null })).toBeNull();
    expect(suggestionLanes({ anchor: "a", payload: "x" })).toBeNull();
    expect(suggestionLanes({ anchor: "a", payload: { op: "move" } })).toBeNull();
    expect(suggestionLanes({ anchor: "a", payload: { op: "replace" } })).toBeNull();
    expect(suggestionLanes({ anchor: "a", payload: { op: "insert", replacement: "" } })).toBeNull();
    // type absent is allowed
    expect(suggestionLanes({ anchor: "a", payload: { op: "delete" } })?.op).toBe("delete");
  });
});

describe("lanePreview", () => {
  it("keeps at most maxLines non-blank lines", () => {
    const text = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n\n");
    const six = lanePreview(text, 6);
    expect(six.preview.split("\n").filter((l) => l.trim() !== "").length).toBe(6);
    expect(six.clipped).toBe(true);
    const three = lanePreview(text, 3);
    expect(three.preview.split("\n").filter((l) => l.trim() !== "").length).toBe(3);
  });

  it("caps characters at maxLines × 80 and cuts on a word boundary", () => {
    const text = "word ".repeat(200);
    const { preview, clipped } = lanePreview(text, 6);
    expect(preview.length).toBeLessThanOrEqual(6 * LANE_LINE_CHARS);
    expect(preview.endsWith("word")).toBe(true);
    expect(clipped).toBe(true);
  });

  it("is not clipped when everything fits (trailing newline ignored)", () => {
    expect(lanePreview("one\ntwo\n", 6)).toEqual({ preview: "one\ntwo", clipped: false });
  });

  it("closes an unterminated fence", () => {
    const text = "intro\n```js\nconst a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n```";
    const { preview } = lanePreview(text, 4);
    expect(preview.endsWith("\n```")).toBe(true);
    expect(lanePreview("```\ncode\n```\nafter", 6).preview).toBe("```\ncode\n```\nafter");
    expect(lanePreview("~~~~\ncode", 6).preview).toBe("~~~~\ncode\n~~~~");
  });

  it("never splits a surrogate pair (UNICODE)", () => {
    const { preview, clipped } = lanePreview(replacementOf(UNICODE), 6);
    expect(clipped).toBe(true);
    expect(isHigh(preview.charCodeAt(preview.length - 1))).toBe(false);
    expect(preview.length).toBe(479);
  });
});

describe("reasonText / reasonNeedsClamp", () => {
  it("reads payload.text when it says something", () => {
    expect(reasonText(REPLACE)).toBe("The date moved.");
    expect(reasonText(EMPTY_REASON)).toBeNull();
    expect(reasonText({ payload: { text: 3 } })).toBeNull();
    expect(reasonText({ payload: null })).toBeNull();
  });

  it("clamps above 180 characters or 3 lines", () => {
    expect(reasonNeedsClamp("x".repeat(180))).toBe(false);
    expect(reasonNeedsClamp("x".repeat(181))).toBe(true);
    expect(reasonNeedsClamp("a\nb\nc")).toBe(false);
    expect(reasonNeedsClamp("a\nb\nc\nd")).toBe(true);
  });
});

describe("SuggestionChange — lanes per op", () => {
  it("insert: caption, context row and a + lane only", () => {
    const { container } = render(<SuggestionChange marker={INSERT_SHORT} budget="card" />);
    const root = container.querySelector(".dm-sc")!;
    expect(root.hasAttribute("data-dm-suggestion-summary")).toBe(true);
    expect(root.getAttribute("data-dm-suggestion-op")).toBe("insert");
    expect(root.getAttribute("data-dm-sc-budget")).toBe("card");
    expect(container.querySelector(".dm-sc-caption")?.textContent).toBe("Adds after (new line)");
    expect(container.querySelector(".dm-sc-context")?.getAttribute("data-dm-sc-raw")).toBe(
      INSERT_SHORT.anchor
    );
    expect(container.querySelectorAll("del")).toHaveLength(0);
    expect(container.querySelectorAll("ins")).toHaveLength(1);
    expect(container.querySelector("ins .dm-sc-sr")?.textContent).toBe("Added text:");
  });

  it("delete: a − lane only, captioned Removes", () => {
    const { container } = render(<SuggestionChange marker={DELETE} budget="card" />);
    expect(container.querySelector(".dm-sc-caption")?.textContent).toBe("Removes");
    expect(container.querySelectorAll("del")).toHaveLength(1);
    expect(container.querySelectorAll("ins")).toHaveLength(0);
    expect(container.querySelector(".dm-sc-context")).toBeNull();
    expect(container.querySelector("del .dm-sc-mk")?.textContent).toBe("−");
    expect(container.querySelector("del .dm-sc-sr")?.textContent).toBe("Removed text:");
  });

  it("replace: both lanes, captioned Replaces, 3 lines per lane", () => {
    const { container } = render(<SuggestionChange marker={REPLACE} budget="card" />);
    expect(container.querySelector(".dm-sc-caption")?.textContent).toBe("Replaces");
    expect(container.querySelectorAll("del")).toHaveLength(1);
    expect(container.querySelectorAll("ins")).toHaveLength(1);
    const root = container.querySelector<HTMLElement>(".dm-sc")!;
    expect(root.style.getPropertyValue("--dm-sc-lines")).toBe("3");
  });

  it("insert and delete budget 6 lines", () => {
    const { container } = render(<SuggestionChange marker={DELETE} budget="card" />);
    expect(container.querySelector<HTMLElement>(".dm-sc")!.style.getPropertyValue("--dm-sc-lines")).toBe(
      "6"
    );
  });

  it("REPLACE_EMPTY shows (nothing) in the + lane", () => {
    const { container } = render(<SuggestionChange marker={REPLACE_EMPTY} budget="card" />);
    expect(container.querySelector("ins .dm-sc-nothing")?.textContent).toBe("(nothing)");
    expect(container.querySelector("ins")?.getAttribute("data-dm-sc-raw")).toBe("");
  });

  it("invalid payload: the anchor as context only, no lanes, raw op kept", () => {
    const { container } = render(<SuggestionChange marker={PAYLOAD_INVALID} budget="card" />);
    expect(container.querySelector(".dm-sc")?.getAttribute("data-dm-suggestion-op")).toBe("insert");
    expect(container.querySelector(".dm-sc-caption")).toBeNull();
    expect(container.querySelector(".dm-sc-context")?.getAttribute("data-dm-sc-raw")).toBe(
      PAYLOAD_INVALID.anchor
    );
    expect(container.querySelectorAll("del, ins")).toHaveLength(0);
    const none = render(<SuggestionChange marker={{ anchor: "a", payload: null }} budget="card" />);
    expect(none.container.querySelector(".dm-sc")?.hasAttribute("data-dm-suggestion-op")).toBe(false);
  });

  it("ORPHANED still draws its lanes", () => {
    const { container } = render(<SuggestionChange marker={ORPHANED} budget="card" />);
    expect(container.querySelectorAll("del")).toHaveLength(1);
    expect(container.querySelectorAll("ins")).toHaveLength(1);
  });

  it("lane test ids and footer", () => {
    const { container, getByTestId } = render(
      <SuggestionChange
        marker={REPLACE}
        budget="full"
        laneTestIds={{ del: "suggestion-del", ins: "suggestion-ins" }}
        footer={<button type="button">Show full change</button>}
      />
    );
    expect(getByTestId("suggestion-del").tagName).toBe("DEL");
    expect(getByTestId("suggestion-ins").tagName).toBe("INS");
    expect(container.querySelector(".dm-sc > .dm-sc-foot button")?.textContent).toBe("Show full change");
  });
});

describe("SuggestionChange — card budget", () => {
  it("INSERT_6000 is clipped and renders its heading without raw markdown", () => {
    const { container } = render(<SuggestionChange marker={INSERT_6000} budget="card" />);
    const ins = container.querySelector("ins")!;
    expect(ins.hasAttribute("data-dm-sc-clipped")).toBe(true);
    expect(ins.getAttribute("data-dm-sc-raw")).toBe(replacementOf(INSERT_6000));
    const h2 = container.querySelector(".dm-sc h2");
    expect(h2?.textContent).toBe("13. As built (2026-10-01)");
    const body = ins.querySelector(".dm-sc-body")!.textContent ?? "";
    expect(body).not.toContain("**");
    expect(body).not.toContain("`");
    expect(body.length).toBeLessThan(6 * LANE_LINE_CHARS);
    expect(container.querySelector("strong")).not.toBeNull();
    expect(container.querySelector("code")).not.toBeNull();
  });

  it("the card is always Rendered, even when asked for Source", () => {
    const { container } = render(
      <SuggestionChange marker={REPLACE} budget="card" presentation="source" />
    );
    expect(container.querySelector("pre.dm-sc-src")).toBeNull();
  });

  it("the card context row is one-line display text, tail-cut with a leading …", () => {
    const anchor = `**Lead** ${"alpha beta gamma ".repeat(10)}end.`;
    const marker = { type: "suggestion", anchor, payload: { op: "insert", replacement: " x" } };
    const { container } = render(<SuggestionChange marker={marker} budget="card" />);
    const ctx = container.querySelector(".dm-sc-context")!;
    expect(ctx.getAttribute("data-dm-sc-raw")).toBe(anchor);
    const shown = ctx.textContent ?? "";
    expect(shown.startsWith("…")).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(81);
    expect(anchorDisplayText(anchor).endsWith(shown.slice(1))).toBe(true);
    expect(shown).not.toContain("**");
  });

  // Issue #1156: anchors stored before the word-boundary snap can start mid-word.
  it("a full-window (32-char) insert anchor gets a leading … on the card; the raw bytes are untouched", () => {
    const anchor = "uggestion shows who proposed it.";
    expect(anchor.length).toBe(32);
    const marker = { type: "suggestion", anchor, payload: { op: "insert", replacement: " Always." } };
    const { container } = render(<SuggestionChange marker={marker} budget="card" />);
    const ctx = container.querySelector(".dm-sc-context")!;
    expect(ctx.textContent).toBe("…uggestion shows who proposed it.");
    expect(ctx.getAttribute("data-dm-sc-raw")).toBe(anchor);
  });

  it("a shorter insert anchor, a whitespace-led one, and the full budget are shown verbatim", () => {
    const short = { type: "suggestion", anchor: "shows who proposed it.", payload: { op: "insert", replacement: "!" } };
    const a = render(<SuggestionChange marker={short} budget="card" />);
    expect(a.container.querySelector(".dm-sc-context")?.textContent).toBe("shows who proposed it.");
    a.unmount();

    const spaced = " tail is right here, exactly ok.";
    expect(spaced.length).toBe(32);
    const lead = { type: "suggestion", anchor: spaced, payload: { op: "insert", replacement: "!" } };
    const b = render(<SuggestionChange marker={lead} budget="card" />);
    expect(b.container.querySelector(".dm-sc-context")?.textContent?.startsWith("…")).toBe(false);
    b.unmount();

    const cut = { type: "suggestion", anchor: "uggestion shows who proposed it.", payload: { op: "insert", replacement: "!" } };
    const c = render(<SuggestionChange marker={cut} budget="full" presentation="source" />);
    expect(c.container.querySelector(".dm-sc-context pre")?.textContent).toBe("uggestion shows who proposed it.");
  });

  it("no false leading … on a whole sentence, a block-start anchor, a long agent quote, or a snapped window", () => {
    const shown = (anchor: string): string | null | undefined => {
      const marker = { type: "suggestion", anchor, payload: { op: "insert", replacement: " Next." } };
      const r = render(<SuggestionChange marker={marker} budget="card" />);
      const text = r.container.querySelector(".dm-sc-context")?.textContent;
      r.unmount();
      return text;
    };
    // Exactly 32 characters, starting at a block/sentence start (uppercase).
    expect("The release ships on October 30.".length).toBe(32);
    expect(shown("The release ships on October 30.")).toBe("The release ships on October 30.");
    // A longer agent quote (MCP suggest_edit) that is a whole sentence.
    expect(shown("Keep the release notes short and focused.")).toBe("Keep the release notes short and focused.");
    // A longer lowercase-led anchor: a grown window starts on a word boundary.
    expect(shown("suggestion shows who proposed it.")).toBe("suggestion shows who proposed it.");
    // A legacy 32-char window cut mid-word still gets the … (digit and lowercase starts).
    expect(shown("0, and the suggestion shows who.")).toBe("…0, and the suggestion shows who.");
  });

  it("the full budget is not clipped", () => {
    const { container } = render(<SuggestionChange marker={INSERT_6000} budget="full" />);
    expect(container.querySelector("ins")?.hasAttribute("data-dm-sc-clipped")).toBe(false);
  });
});

describe("SuggestionChange — safe rendering", () => {
  it("no heading id, no render root, no sourcepos, no <img>", () => {
    for (const budget of ["card", "full"] as const) {
      const { container, unmount } = render(<SuggestionChange marker={INSERT_6000} budget={budget} />);
      const root = container.querySelector(".dm-sc")!;
      expect(root.querySelectorAll("h1, h2, h3, h4, h5, h6").length).toBeGreaterThan(0);
      expect(root.querySelectorAll("[id]")).toHaveLength(0);
      expect(container.querySelector("[data-dm-render-root]")).toBeNull();
      expect(container.querySelector("[data-sourcepos]")).toBeNull();
      unmount();
    }
  });

  it("HOSTILE: no <img>, no onerror, no javascript: href, no marker text", () => {
    const { container } = render(<SuggestionChange marker={HOSTILE} budget="full" />);
    expect(container.querySelector("img")).toBeNull();
    // The raw bytes live (escaped) in data-dm-sc-raw; no element carries a handler.
    expect(container.querySelectorAll("[onerror]")).toHaveLength(0);
    expect(container.querySelector(".dm-sc-body")?.innerHTML).not.toContain("onerror");
    for (const a of container.querySelectorAll("a")) {
      expect((a.getAttribute("href") ?? "").toLowerCase()).not.toContain("javascript:");
    }
    expect(container.querySelector("[data-dm-inert-image]")?.textContent).toBe("[image: remote]");
    expect(container.querySelector(".dm-sc-body")?.textContent).not.toContain("@draftmesh");
  });

  it("HOSTILE at the card budget closes the fence", () => {
    const { container } = render(<SuggestionChange marker={HOSTILE} budget="card" />);
    expect(container.querySelector("img")).toBeNull();
  });

  it("InertImage and FragmentMarkdown never emit <img>", () => {
    const { container } = render(
      <>
        <InertImage src="https://example.invalid/a.png" alt="" />
        <FragmentMarkdown content="![pic](https://example.invalid/b.png)" />
      </>
    );
    expect(container.querySelector("img")).toBeNull();
    const placeholders = container.querySelectorAll("[data-dm-inert-image]");
    expect(placeholders[0]?.textContent).toBe("[image: image]");
    expect(placeholders[1]?.textContent).toBe("[image: pic]");
  });
});

describe("SuggestionChange — Source presentation", () => {
  it("<pre> text equals the bytes exactly", () => {
    const { container } = render(
      <SuggestionChange marker={INSERT_6000} budget="full" presentation="source" />
    );
    const pre = container.querySelector("ins pre.dm-sc-src")!;
    expect(pre.textContent).toBe(replacementOf(INSERT_6000));
  });

  it("replace: word marks join back to before and after; no nested del/ins", () => {
    const { container } = render(
      <SuggestionChange marker={REPLACE} budget="full" presentation="source" />
    );
    expect(container.querySelectorAll("del")).toHaveLength(1);
    expect(container.querySelectorAll("ins")).toHaveLength(1);
    expect(container.querySelector("del pre")?.textContent).toBe("Ship in Q3.");
    expect(container.querySelector("ins pre")?.textContent).toBe("Ship in Q4.");
    expect(container.querySelector(".dm-sc-word-del")?.textContent).toContain("Q3");
    expect(container.querySelector(".dm-sc-word-ins")?.textContent).toContain("Q4");
    expect(container.querySelector(".dm-sc-word-del")?.textContent).not.toContain("Ship");
    expect(container.querySelector(".dm-sc-cols")).not.toBeNull();
    const cols = suggestionFullColumns("Ship in Q3.", "Ship in Q4.");
    expect(cols.before.map((s) => s.text).join("")).toBe("Ship in Q3.");
    expect(cols.after.map((s) => s.text).join("")).toBe("Ship in Q4.");
  });

  it("MARKDOWN_ANCHOR: the − lane keeps every byte in Source and data-dm-sc-raw", () => {
    for (const marker of [MARKDOWN_ANCHOR_DELETE, MARKDOWN_ANCHOR_REPLACE]) {
      const { container, unmount } = render(
        <SuggestionChange marker={marker} budget="full" presentation="source" />
      );
      const del = container.querySelector("del")!;
      expect(del.getAttribute("data-dm-sc-raw")).toBe(marker.anchor);
      expect(del.querySelector("pre")?.textContent).toBe(marker.anchor);
      unmount();
    }
    const rendered = render(<SuggestionChange marker={MARKDOWN_ANCHOR_DELETE} budget="card" />);
    expect(rendered.container.querySelector("del")?.getAttribute("data-dm-sc-raw")).toBe(
      "- **bold** item\n- second item"
    );
  });

  it("full-budget insert context renders the raw anchor in Source", () => {
    const marker = { type: "suggestion", anchor: "- **a**\n- b", payload: { op: "insert", replacement: "\nc" } };
    const { container } = render(
      <SuggestionChange marker={marker} budget="full" presentation="source" />
    );
    expect(container.querySelector(".dm-sc-context pre")?.textContent).toBe("- **a**\n- b");
  });
});

describe("SuggestionChange — whitespace joins (INSERT_INLINE)", () => {
  it("keeps the leading space, captions same line, and marks the edge", () => {
    for (const presentation of ["rendered", "source"] as const) {
      const { container, unmount } = render(
        <SuggestionChange marker={INSERT_INLINE} budget="full" presentation={presentation} />
      );
      expect(container.querySelector(".dm-sc-caption")?.textContent).toBe("Adds after (same line)");
      const ins = container.querySelector("ins")!;
      expect(ins.getAttribute("data-dm-sc-raw")).toBe(" Shipped.");
      const edge = ins.querySelector(".dm-sc-edge");
      expect(edge?.textContent).toBe("␣");
      expect(edge?.getAttribute("aria-hidden")).toBe("true");
      expect(edge?.nextElementSibling?.textContent).toBe("leading space");
      if (presentation === "source") expect(ins.querySelector("pre")?.textContent).toBe(" Shipped.");
      unmount();
    }
  });

  it("marks a trailing newline", () => {
    const { container } = render(<SuggestionChange marker={INSERT_6000} budget="card" />);
    const srs = [...container.querySelectorAll("ins .dm-sc-sr")].map((n) => n.textContent);
    expect(srs).toContain("leading newline");
    expect(srs).toContain("trailing newline");
  });
});

describe("SuggestionReason", () => {
  it("renders the reason with the desktop hook", () => {
    const { container } = render(<SuggestionReason marker={REPLACE} budget="card" testId="note" />);
    const root = container.querySelector(".dm-sc-reason")!;
    expect(root.hasAttribute("data-dm-suggestion-note")).toBe(true);
    expect(root.getAttribute("data-testid")).toBe("note");
    expect(root.textContent).toBe("The date moved.");
    expect(container.querySelector(".dm-sc-more")).toBeNull();
  });

  it("phone has no desktop hook", () => {
    const { container } = render(<SuggestionReason marker={REPLACE} budget="card" surface="phone" />);
    expect(container.querySelector(".dm-sc-reason")?.hasAttribute("data-dm-suggestion-note")).toBe(false);
  });

  it("EMPTY_REASON: omitted", () => {
    const { container } = render(<SuggestionReason marker={EMPTY_REASON} budget="card" />);
    expect(container.innerHTML).toBe("");
  });

  it("HOSTILE_REASON: inert images, no onerror", () => {
    const { container } = render(<SuggestionReason marker={HOSTILE_REASON} budget="full" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelectorAll("[onerror]")).toHaveLength(0);
    expect(container.innerHTML).not.toContain("onerror");
    const placeholders = [...container.querySelectorAll("[data-dm-inert-image]")].map((n) => n.textContent);
    expect(placeholders).toContain("[image: x]");
  });

  it("LONG_REASON: More/Less toggles aria-expanded, independent of the diff", () => {
    const { container, getByRole } = render(
      <>
        <SuggestionReason marker={LONG_REASON} budget="card" />
        <SuggestionChange marker={LONG_REASON} budget="card" />
      </>
    );
    const body = container.querySelector(".dm-sc-reason-body")!;
    const more = getByRole("button", { name: "More" });
    expect(more.className).toContain("dm-hit-target");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(more.getAttribute("aria-controls")).toBe(body.id);
    expect(body.hasAttribute("data-dm-sc-collapsed")).toBe(true);
    const laneBefore = container.querySelector(".dm-sc")!.innerHTML;
    fireEvent.click(more);
    const less = getByRole("button", { name: "Less" });
    expect(less.getAttribute("aria-expanded")).toBe("true");
    expect(body.hasAttribute("data-dm-sc-collapsed")).toBe(false);
    expect(container.querySelector(".dm-sc")!.innerHTML).toBe(laneBefore);
    fireEvent.click(less);
    expect(getByRole("button", { name: "More" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("LONG_REASON: phone toggle has no dm-hit-target; full budget never clamps", () => {
    const phone = render(<SuggestionReason marker={LONG_REASON} budget="card" surface="phone" />);
    expect(phone.getByRole("button", { name: "More" }).className).not.toContain("dm-hit-target");
    phone.unmount();
    const full = render(<SuggestionReason marker={LONG_REASON} budget="full" />);
    expect(full.container.querySelector(".dm-sc-more")).toBeNull();
    expect(full.container.querySelector("[data-dm-sc-collapsed]")).toBeNull();
  });
});

describe("PresentationToggle", () => {
  it("is a stateless Rendered | Source group", () => {
    const calls: string[] = [];
    const { getByRole, container, rerender } = render(
      <PresentationToggle value="rendered" onChange={(v) => calls.push(v)} />
    );
    expect(getByRole("group", { name: "Change view" }).className).toBe("dm-sc-toggle");
    expect(getByRole("button", { name: "Rendered" }).getAttribute("aria-pressed")).toBe("true");
    expect(getByRole("button", { name: "Source" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(getByRole("button", { name: "Source" }));
    expect(calls).toEqual(["source"]);
    // No internal state: the value prop alone decides.
    expect(getByRole("button", { name: "Source" }).getAttribute("aria-pressed")).toBe("false");
    rerender(<PresentationToggle value="source" onChange={() => {}} surface="phone" />);
    expect(container.querySelector(".dm-sc-toggle-phone")).not.toBeNull();
    expect(getByRole("button", { name: "Source" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("--dm-sc-* tokens", () => {
  const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ");

  it("are declared on :root", () => {
    const rootBlocks = [...css.matchAll(/:root \{([^}]*)\}/g)].map((m) => m[1] ?? "");
    const decl = rootBlocks.join(" ");
    expect(decl).toMatch(/--dm-sc-removed-ink: var\(--color-zinc-600\)/);
    expect(decl).toMatch(/--dm-sc-added-ink: #166534/);
    expect(decl).toMatch(/--dm-sc-added-bg: rgb\(22 163 74 \/ 0\.12\)/);
  });

  it("the lane rules use the tokens, never red, and no line-clamp", () => {
    expect(css).toMatch(/\.dm-sc-ins \{[^}]*var\(--dm-sc-added-ink\)/);
    expect(css).toMatch(/\.dm-sc-del \{[^}]*var\(--dm-sc-removed-ink\)/);
    expect(css).toMatch(/\.dm-sc-del > \.dm-sc-body \{[^}]*line-through/);
    // The cap adds the lane's 8px vertical padding back (border-box), so a
    // preview lanePreview kept whole is never cut.
    expect(css).toMatch(/max-height: calc\(var\(--dm-sc-lines\) \* 1\.5em \+ 8px\)/);
    // No second tint inside the + lane (#762 F1): word-ins is weight + underline.
    const wordIns = /\.dm-sc-word-ins \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(wordIns).not.toMatch(/background/);
    expect(wordIns).toMatch(/underline/);
    expect(css).toMatch(/\.dm-sc-reason-body\[data-dm-sc-collapsed\] \{[^}]*max-height: 4\.35em/);
    expect(css).toMatch(/\.dm-sc-toggle-phone button \{[^}]*min-height: 44px/);
    expect(css).toMatch(/\.dm-sc-src \{[^}]*white-space: pre-wrap/);
    const scRules = css.match(/\.dm-sc[^{]*\{[^}]*\}/g) ?? [];
    for (const rule of scRules) expect(rule).not.toMatch(/line-clamp/);
  });
});

// §9: lane ink is at least 4.5:1 on its tint over the card background, on a
// plain (white) card and a selected (blue-50) card. Values are the repo's
// Tailwind tokens; the test reads the declared inks so a regression fails here.
describe("§9 lane contrast", () => {
  const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8");
  function token(name: string): string | undefined {
    return new RegExp(`--color-${name}: (#[0-9a-f]{6})`, "i").exec(css)?.[1];
  }
  function hex(h: string): [number, number, number] {
    const n = parseInt(h.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function over(fg: [number, number, number], a: number, bg: [number, number, number]) {
    return fg.map((c, i) => c * a + (bg[i] ?? 0) * (1 - a)) as [number, number, number];
  }
  function lum(rgb: [number, number, number]): number {
    const [r, g, b] = rgb.map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function ratio(a: [number, number, number], b: [number, number, number]): number {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  }
  const addedInk = /--dm-sc-added-ink: (#[0-9a-f]{6})/i.exec(css)?.[1] ?? "";
  const removedTok = /--dm-sc-removed-ink: var\(--color-zinc-(\d+)\)/.exec(css)?.[1] ?? "";
  const cards: Record<string, [number, number, number]> = {
    white: [255, 255, 255],
    selected: hex(token("blue-50") ?? ""),
  };

  for (const [name, card] of Object.entries(cards)) {
    it(`added ink on the added tint, ${name} card`, () => {
      const tint = over([22, 163, 74], 0.12, card);
      expect(ratio(hex(addedInk), tint)).toBeGreaterThanOrEqual(4.5);
    });
    it(`removed ink on the ${name} card`, () => {
      const ink = token(`zinc-${removedTok}`);
      expect(ink).toBeDefined();
      expect(ratio(hex(ink!), card)).toBeGreaterThanOrEqual(4.5);
    });
  }
});

// F2/F3: lanePreview counts source lines, never rendered height, so a wrapped
// line can still overflow the CSS cap. Lane measures it and flags the lane, so
// the fade shows whenever anything is cut.
describe("card lane — measured overflow sets data-dm-sc-clipped", () => {
  function stubHeights(scroll: number, client: number): () => void {
    const proto = HTMLElement.prototype;
    const prevS = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
    const prevC = Object.getOwnPropertyDescriptor(proto, "clientHeight");
    Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => scroll });
    Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => client });
    return () => {
      if (prevS) Object.defineProperty(proto, "scrollHeight", prevS);
      else delete (proto as unknown as Record<string, unknown>)["scrollHeight"];
      if (prevC) Object.defineProperty(proto, "clientHeight", prevC);
      else delete (proto as unknown as Record<string, unknown>)["clientHeight"];
    };
  }

  it("the rendered-height fixtures are ones lanePreview keeps whole", () => {
    for (const m of [INSERT_LIST_6, INSERT_LONG_LINE]) {
      expect(lanePreview(replacementOf(m), CARD_DIFF_LINES).clipped, m.id).toBe(false);
    }
  });

  it("a short lane lanePreview kept whole is flagged when it overflows the cap", () => {
    expect(lanePreview(replacementOf(INSERT_SHORT), CARD_DIFF_LINES).clipped).toBe(false);
    const restore = stubHeights(400, 120);
    try {
      const { container } = render(<SuggestionChange marker={INSERT_SHORT} budget="card" />);
      expect(container.querySelector("ins")!.hasAttribute("data-dm-sc-clipped")).toBe(true);
    } finally {
      restore();
    }
  });

  it("is not flagged when the content fits", () => {
    const restore = stubHeights(120, 120);
    try {
      const { container } = render(<SuggestionChange marker={INSERT_SHORT} budget="card" />);
      expect(container.querySelector("ins")!.hasAttribute("data-dm-sc-clipped")).toBe(false);
    } finally {
      restore();
    }
  });

  it("the full budget never measures or flags", () => {
    const restore = stubHeights(400, 120);
    try {
      const { container } = render(<SuggestionChange marker={INSERT_SHORT} budget="full" />);
      expect(container.querySelector("ins")!.hasAttribute("data-dm-sc-clipped")).toBe(false);
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// #1172 Unit 3 (invariant 5): a suggestion on a table's rows draws as a table.
// ---------------------------------------------------------------------------

describe("SuggestionChange — table lane", () => {
  const { content, marker } = tableSuggestionFixture();
  const view = tableSuggestionView(content, marker);

  it("draws the header, a − row and a + row, with only the changed cell struck and tinted", () => {
    expect(view).not.toBeNull();
    const { container } = render(
      <SuggestionChange
        marker={marker}
        budget="full"
        table={view}
        laneTestIds={{ del: "suggestion-del", ins: "suggestion-ins" }}
      />
    );
    const box = container.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(box.getAttribute("data-dm-suggestion-op")).toBe("replace");
    expect(box.getAttribute("data-dm-sc-table-view")).toBe("change");
    expect(box.querySelector(".dm-sc-caption")?.textContent).toBe("Changes row");

    const table = box.querySelector("table") as HTMLTableElement;
    expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(["ID", "Requirement", "Status"]);
    const rows = table.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(2);
    // Never a line of pipes.
    expect(table.textContent).not.toContain("|");

    const removed = screen.getByTestId("suggestion-del");
    const added = screen.getByTestId("suggestion-ins");
    expect(removed.tagName).toBe("TR");
    expect(added.tagName).toBe("TR");
    // The exact bytes Accept applies ride on the rows, as on the lanes.
    expect(removed.getAttribute("data-dm-sc-raw")).toBe("Guest links expire");
    expect(added.getAttribute("data-dm-sc-raw")).toBe("Guest links expire after 30 days");

    // One del and one ins in the whole lane, both in the Requirement column.
    expect(box.querySelectorAll("del")).toHaveLength(1);
    expect(box.querySelectorAll("ins")).toHaveLength(1);
    expect(removed.querySelector("del")?.textContent).toBe("Removed text:Guest links expire");
    expect(added.querySelector("ins")?.textContent).toBe("Added text:Guest links expire after 30 days");
    expect(removed.querySelectorAll("[data-dm-sc-changed]")).toHaveLength(1);
    expect([...added.querySelectorAll(".dm-sc-tcell-same")].map((td) => td.textContent)).toEqual(["R2", "No"]);
  });

  it("is the same table at the card budget, on the phone too", () => {
    for (const surface of ["desktop", "phone"] as const) {
      const { container } = render(<SuggestionChange marker={marker} budget="card" surface={surface} table={view} />);
      expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
      expect(container.querySelector(".dm-sc-caption")?.textContent).toBe("Changes row");
      cleanup();
    }
  });

  it("Source keeps today's lanes with the exact bytes", () => {
    const { container } = render(<SuggestionChange marker={marker} budget="full" presentation="source" table={view} />);
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector("[data-dm-sc-table-view]")).toBeNull();
    expect(container.querySelector("del pre")?.textContent).toBe("Guest links expire");
    expect(container.querySelector("ins pre")?.textContent).toBe("Guest links expire after 30 days");
  });

  it("no view draws the lanes exactly as before", () => {
    const { container } = render(<SuggestionChange marker={marker} budget="full" table={null} />);
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector(".dm-sc-caption")?.textContent).toBe("Replaces");
    expect(container.querySelector("del")?.getAttribute("data-dm-sc-raw")).toBe("Guest links expire");
  });

  it("cells read as the document's table parser reads them (review repros)", () => {
    const view = {
      kind: "change" as const,
      caption: "Changes row",
      header: ["Ref", "Code", "Note"],
      align: [null, null, null],
      removed: ["[a]: https://x.test", "`a \\| b`", "[^1]: note"],
      added: ["[a]: https://x.test", "`a \\| c`", "[^1]: note"],
      changed: [1],
      row: 0,
    };
    const marker = { type: "suggestion", anchor: "`a \\| b`", payload: { op: "replace", replacement: "`a \\| c`" } };
    const { container } = render(<SuggestionChange marker={marker} budget="full" table={view} />);
    const cells = [...container.querySelectorAll("tbody tr")[0]!.querySelectorAll("td:not(.dm-sc-mk)")].map(
      (td) => td.textContent
    );
    // Not swallowed as definitions, and GFM drops the backslash of \| inside a code span in a table.
    expect(cells).toEqual(["[a]: https://x.test", "Removed text:a | b", "[^1]: note"]);
    expect(container.querySelector("tbody code")?.textContent).toBe("a | b");
  });

  it("an added row has a + row only, and a cell that would open a block reads as text", () => {
    const addView = {
      kind: "add" as const,
      caption: "Adds row",
      header: ["ID", "Note"],
      align: [null, "right" as const],
      removed: null,
      added: ["R3", "# not a heading"],
      changed: [0, 1],
      row: 1,
    };
    const insert = { type: "suggestion", anchor: "| R2 | x |", payload: { op: "insert", replacement: "\n| R3 | # not a heading |" } };
    const { container } = render(<SuggestionChange marker={insert} budget="full" table={addView} />);
    expect(container.querySelector(".dm-sc-caption")?.textContent).toBe("Adds row");
    expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(container.querySelector("del")).toBeNull();
    expect(container.querySelectorAll("ins")).toHaveLength(2);
    expect(container.querySelector("tbody h1")).toBeNull();
    expect(container.querySelector("tbody")?.textContent).toContain("# not a heading");
    expect((container.querySelectorAll("tbody td")[2] as HTMLElement).style.textAlign).toBe("right");
  });
});

// ---------------------------------------------------------------------------
// #1172 Unit 6 (invariant 13): the Phase 3 row shapes draw as + / − rows.
// ---------------------------------------------------------------------------

describe("SuggestionChange — Phase 3 row suggestions", () => {
  function rowSuggestion(
    quote: string,
    payload: { op: "insert"; replacement: string } | { op: "delete" }
  ): { content: string; marker: Annotation } {
    const added = computeAddMarker(
      TABLE_DOC,
      {
        type: "suggestion",
        baseVersionId: "v1",
        anchor: { quote, spliceByteOffset: TABLE_DOC.indexOf(quote) + quote.length },
        payload,
      },
      {
        marker: { author: "Aria", principalId: "01ARIA", principalKind: "agent" },
        commitAuthor: { name: "Aria", email: "aria@example.test" },
        usedFallback: false,
      },
      "specs/r.md"
    );
    if (!added.ok) throw new Error(`computeAddMarker refused the fixture: ${added.code}`);
    const marker = parseMarkers(added.newContent).annotations.find((m) => m.id === added.marker.id)!;
    return { content: added.newContent, marker };
  }

  it("an insert of EOL + row is an \"Adds row\" card: the header and a + row only", () => {
    const { content, marker } = rowSuggestion("| R2 | Guest links expire | No |", {
      op: "insert",
      replacement: "\n| R3 | Tables can be redlined | Yes |",
    });
    const view = tableSuggestionView(content, marker);
    expect(view?.kind).toBe("add");
    const { container } = render(
      <SuggestionChange marker={marker} budget="full" table={view} laneTestIds={{ del: "suggestion-del", ins: "suggestion-ins" }} />
    );
    const table = container.querySelector("table[data-dm-sc-table='add']") as HTMLTableElement;
    expect(table).not.toBeNull();
    expect(container.querySelector(".dm-sc-caption")?.textContent).toBe("Adds row");
    expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(["ID", "Requirement", "Status"]);
    expect(table.querySelectorAll("tbody tr")).toHaveLength(1);
    const plus = screen.getByTestId("suggestion-ins");
    expect(plus.tagName).toBe("TR");
    expect(plus.querySelector(".dm-sc-mk")?.textContent).toBe("+");
    expect(plus.querySelectorAll("ins")).toHaveLength(3);
    expect(table.querySelector("del")).toBeNull();
    expect(table.textContent).not.toContain("|");
  });

  it("a delete of EOL + row is a \"Removes row\" card: the header and a − row only", () => {
    const { content, marker } = rowSuggestion("\n| R1 | Export keeps the signed record | Yes |", { op: "delete" });
    const view = tableSuggestionView(content, marker);
    expect(view).toMatchObject({ kind: "remove", row: 0 });
    const { container } = render(
      <SuggestionChange marker={marker} budget="card" table={view} laneTestIds={{ del: "suggestion-del", ins: "suggestion-ins" }} />
    );
    const table = container.querySelector("table[data-dm-sc-table='remove']") as HTMLTableElement;
    expect(table).not.toBeNull();
    expect(container.querySelector(".dm-sc-caption")?.textContent).toBe("Removes row");
    expect(table.querySelectorAll("tbody tr")).toHaveLength(1);
    const minus = screen.getByTestId("suggestion-del");
    expect(minus.querySelector(".dm-sc-mk")?.textContent).toBe("−");
    expect([...minus.querySelectorAll("del")].map((d) => d.textContent?.replace(/^Removed text:/, ""))).toEqual([
      "R1",
      "Export keeps the signed record",
      "Yes",
    ]);
    // The exact bytes Accept removes, the leading EOL included.
    expect(minus.getAttribute("data-dm-sc-raw")).toBe("\n| R1 | Export keeps the signed record | Yes |");
    expect(table.querySelector("ins")).toBeNull();
  });
});
