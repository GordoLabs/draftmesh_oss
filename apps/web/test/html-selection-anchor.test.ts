// Parent-side mapping of a doc-frame selection onto a raw-HTML AnchorHint.
//
// The frame is opaque-origin, so the ONLY inputs are the rendered text and up
// to 64 chars of rendered context. Every case below is a shape the rendered
// projection and the raw source genuinely disagree about — that disagreement
// is the whole problem this module exists to solve.

import { describe, expect, it } from "vitest";
import type { DocFrameSelectionMessage } from "@draftmesh/contracts";
import { htmlSelectionToAnchor } from "../src/workspaces/html-selection-anchor";

function selection(
  text: string,
  over: Partial<Pick<DocFrameSelectionMessage, "before" | "after">> = {}
): DocFrameSelectionMessage {
  return {
    dm: "selection",
    text,
    before: over.before ?? "",
    after: over.after ?? "",
    rect: { top: 10, left: 20, width: 30, height: 40 },
  };
}

describe("htmlSelectionToAnchor", () => {
  it("maps a unique verbatim selection straight onto its source offset", () => {
    const source = "<h1>Plan</h1>\n<p>ship by Q3</p>\n";
    const result = htmlSelectionToAnchor(source, selection("ship by Q3"));

    expect(result).not.toBeNull();
    expect(result!.fallback).toBe(false);
    expect(result!.strategy).toBe("direct");
    expect(result!.anchor).toEqual({
      quote: "ship by Q3",
      spliceByteOffset: source.indexOf("ship by Q3"),
    });
    // The anchor must actually address the quoted bytes — the invariant every
    // downstream splice depends on.
    expect(
      source.slice(result!.anchor.spliceByteOffset, result!.anchor.spliceByteOffset + result!.anchor.quote.length)
    ).toBe("ship by Q3");
  });

  it("disambiguates repeated text using the rendered before-context", () => {
    const source = "<p>alpha ready now</p>\n<p>beta ready now</p>\n";
    const second = source.lastIndexOf("ready");

    const result = htmlSelectionToAnchor(source, selection("ready", { before: "beta ", after: " now" }));

    expect(result!.fallback).toBe(false);
    expect(result!.anchor.spliceByteOffset).toBe(second);
    // Sanity: it is genuinely the SECOND occurrence, not first-wins luck.
    expect(second).not.toBe(source.indexOf("ready"));
  });

  it("decodes entities, so a selection of `Q&A` maps onto `Q&amp;A`", () => {
    const source = "<p>Q&amp;A session</p>";
    const result = htmlSelectionToAnchor(source, selection("Q&A"));

    expect(result!.fallback).toBe(false);
    expect(result!.strategy).toBe("normalized");
    expect(result!.anchor).toEqual({
      quote: "Q&amp;A",
      spliceByteOffset: source.indexOf("Q&amp;A"),
    });
  });

  it("matches whitespace-collapsed prose that the source wraps across lines", () => {
    const source = "<p>\n  ship the\n  release by Q3\n</p>\n";
    const result = htmlSelectionToAnchor(source, selection("ship the release by Q3"));

    expect(result!.fallback).toBe(false);
    expect(result!.strategy).toBe("normalized");
    expect(result!.anchor.spliceByteOffset).toBe(source.indexOf("ship the"));
    // The quote is the RAW span (newlines and all) — never the rendered text,
    // which does not exist anywhere in the bytes the daemon holds.
    expect(result!.anchor.quote).toBe("ship the\n  release by Q3");
    expect(
      source.slice(result!.anchor.spliceByteOffset, result!.anchor.spliceByteOffset + result!.anchor.quote.length)
    ).toBe(result!.anchor.quote);
  });

  it("maps a selection spanning inline tags onto the full raw span, tags included", () => {
    const source = "<p>a<b>b</b>c</p>";
    const result = htmlSelectionToAnchor(source, selection("abc"));

    expect(result!.fallback).toBe(false);
    expect(result!.strategy).toBe("normalized");
    expect(result!.anchor).toEqual({ quote: "a<b>b</b>c", spliceByteOffset: source.indexOf("a<b>") });
  });

  it("maps to the rendered occurrence, never an identical string inside a <script>", () => {
    const source =
      '<script>var t = "Total: 42";</script>\n<div id="out">Total: 42</div>\n';
    const rendered = source.lastIndexOf("Total: 42");

    const result = htmlSelectionToAnchor(source, selection("Total: 42"));

    expect(result!.fallback).toBe(false);
    expect(result!.anchor.spliceByteOffset).toBe(rendered);
    expect(result!.anchor.spliceByteOffset).not.toBe(source.indexOf("Total: 42"));
  });

  it("ignores text that exists only inside markup (a title, an attribute value)", () => {
    const source = '<title>Roadmap</title>\n<img alt="Roadmap">\n';
    const result = htmlSelectionToAnchor(source, selection("Roadmap"));

    // Neither occurrence bears rendered body text, so nothing is locatable —
    // an orphan is the correct outcome, NOT an anchor into the <title>.
    expect(result!.fallback).toBe(true);
    expect(result!.anchor).toEqual({ quote: "Roadmap", spliceByteOffset: source.length });
  });

  it("falls back to an end-of-document orphan when the text was never in the source", () => {
    const source = "<div id=\"app\"></div>\n";
    const result = htmlSelectionToAnchor(source, selection("rendered by JS at runtime"));

    expect(result!.fallback).toBe(true);
    expect(result!.strategy).toBe("fallback");
    expect(result!.anchor).toEqual({
      quote: "rendered by JS at runtime",
      spliceByteOffset: source.length,
    });
  });

  it("maps a selection across a block boundary in pretty-printed source", () => {
    // `Range.toString()` puts a `\n` between the two paragraphs; the source has
    // a newline, two tags and more whitespace there. Both must project to the
    // same single space or the selection orphans.
    const source =
      "<html>\n<body>\n  <p>\n    Hello world.\n  </p>\n  <p>\n    Second para.\n  </p>\n</body>\n</html>\n";
    const result = htmlSelectionToAnchor(source, selection("Hello world.\nSecond para."));

    expect(result!.fallback).toBe(false);
    expect(result!.strategy).toBe("normalized");
    expect(result!.anchor.spliceByteOffset).toBe(source.indexOf("Hello"));
    // The quote is the raw span across BOTH paragraphs, tags included.
    expect(result!.anchor.quote).toBe(
      source.slice(source.indexOf("Hello"), source.indexOf("Second para.") + "Second para.".length)
    );
    expect(
      source.slice(
        result!.anchor.spliceByteOffset,
        result!.anchor.spliceByteOffset + result!.anchor.quote.length
      )
    ).toBe(result!.anchor.quote);
  });

  it("maps a block-boundary selection when the source has NO whitespace there", () => {
    // `</p><p>` — zero whitespace characters in the source, yet the browser
    // still reports a `\n` between the two paragraphs.
    const source = "<p>Hello world.</p><p>Second para.</p>";
    const result = htmlSelectionToAnchor(source, selection("Hello world.\nSecond para."));

    expect(result!.fallback).toBe(false);
    expect(result!.strategy).toBe("normalized");
    expect(result!.anchor.spliceByteOffset).toBe(source.indexOf("Hello"));
    expect(result!.anchor.quote).toBe("Hello world.</p><p>Second para.");
  });

  it("maps a selection mixing an inline tag and a block boundary", () => {
    const source = "<p>Hello <b>bold</b> world.</p><p>Next</p>";
    const result = htmlSelectionToAnchor(source, selection("Hello bold world.\nNext"));

    expect(result!.fallback).toBe(false);
    expect(result!.strategy).toBe("normalized");
    expect(result!.anchor.spliceByteOffset).toBe(source.indexOf("Hello"));
    expect(result!.anchor.quote).toBe("Hello <b>bold</b> world.</p><p>Next");
  });

  it("still excludes <script> text once block boundaries collapse to a space", () => {
    // The spaced projection must not turn a `<script>` run into a joinable gap
    // that lets script source masquerade as rendered text.
    const source =
      '<p>Intro.</p>\n<script>var t = "Intro. Total: 42";</script>\n<p>Total: 42</p>\n';
    const result = htmlSelectionToAnchor(source, selection("Intro.\nTotal: 42"));

    expect(result!.fallback).toBe(false);
    expect(result!.anchor.spliceByteOffset).toBe(source.indexOf("Intro."));
    expect(result!.anchor.quote).toContain("<script>");
    // The anchor addresses the bytes it quotes, and the quote ENDS at the
    // rendered occurrence — not the one inside the script string.
    expect(
      source.slice(
        result!.anchor.spliceByteOffset,
        result!.anchor.spliceByteOffset + result!.anchor.quote.length
      )
    ).toBe(result!.anchor.quote);
    expect(result!.anchor.quote.endsWith("Total: 42")).toBe(true);
    expect(source.indexOf(result!.anchor.quote) + result!.anchor.quote.length).toBe(
      source.lastIndexOf("Total: 42") + "Total: 42".length
    );
  });

  it("orphans rather than erroring when the raw span swallows an author comment", () => {
    // The mapped span would quote `Hello <!-- note -->world`, and a quote
    // containing `-->` is rejected outright by serializeMarker (opaque 400).
    const source = "<p>Hello <!-- note -->world</p>";
    const result = htmlSelectionToAnchor(source, selection("Hello world"));

    expect(result!.fallback).toBe(true);
    expect(result!.strategy).toBe("fallback");
    expect(result!.anchor.quote).not.toContain("-->");
    expect(result!.anchor).toEqual({ quote: "Hello world", spliceByteOffset: source.length });
  });

  it("returns null for an empty or whitespace-only selection", () => {
    expect(htmlSelectionToAnchor("<p>x</p>", selection(""))).toBeNull();
    expect(htmlSelectionToAnchor("<p>x</p>", selection("  \n "))).toBeNull();
  });

  it("uses JS-string (UTF-16) indices, not UTF-8 bytes", () => {
    // "€" is 3 UTF-8 bytes but 1 UTF-16 code unit — a byte-based offset would
    // land 2 characters late and splice a marker into the middle of a word.
    const source = "<p>€€€ ship by Q3</p>";
    const result = htmlSelectionToAnchor(source, selection("ship by Q3"));

    expect(result!.anchor.spliceByteOffset).toBe(source.indexOf("ship by Q3"));
    expect(new TextEncoder().encode(source.slice(0, result!.anchor.spliceByteOffset)).length).toBeGreaterThan(
      result!.anchor.spliceByteOffset
    );
  });
});
