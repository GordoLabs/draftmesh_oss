// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { renderBlockHtml } from "../../src/editor/block-render";
import { applySuggestionSpans, type SuggestionSpanItem } from "../../src/editor/pm/suggestion-spans";

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"private note"}} -->';

describe("renderBlockHtml", () => {
  it("renders a block to HTML with markup applied (bold is <strong>)", () => {
    const html = renderBlockHtml("A **bold** word.", 0);
    expect(html).toContain("<strong");
    expect(html).toContain("bold");
    expect(html).not.toContain("**"); // syntax not shown
  });

  it("stamps ABSOLUTE data-sourcepos offsets (blockStartOffset added)", () => {
    const base = 100;
    const html = renderBlockHtml("Hello world.", base);
    // the paragraph's start offset must reflect the absolute base, not 0
    expect(html).toMatch(/data-sourcepos="[^"]*:100-/);
  });

  // Issue #208 part A. CommonMark HTML block kind 2: a `<!--` at the start of a
  // line — or right after a list-item prefix, which is where `markdownSafeOffset`
  // puts a marker — opens a block that runs to the END of the line containing
  // `-->`, so `skipHtml` alone dropped the marker AND the prose sharing its line.
  describe("prose sharing a line with a marker (issue #208 part A)", () => {
    it("keeps the sentence that follows a line-start marker", () => {
      const source = `- **R3.** Invitations sent during setup are d\n${MARKER} Pilot partners are listed in product/pilot-partners.md.`;
      const html = renderBlockHtml(source, 0);
      // Text, not markup: #883 wraps the path in a `span[data-dm-docref]`.
      expect(html.replace(/<[^>]*>/g, "")).toContain("Pilot partners are listed in product/pilot-partners.md.");
      expect(html).toContain("Invitations sent during setup are d");
      expectNoMarkerBytes(html);
    });

    it("renders the item text when the marker sits just past the list prefix", () => {
      // A hand edit or a foreign tool puts a marker here (the daemon's own
      // `ownLineMarker` never does); it used to render an EMPTY list item.
      const html = renderBlockHtml(`- ${MARKER}**R3.** Invitations`, 0);
      expect(html).toContain("Invitations");
      expect(html).toContain("<strong");
      expectNoMarkerBytes(html);
    });

    it("keeps a mid-line marker's surrounding prose (unchanged behaviour)", () => {
      const html = renderBlockHtml(`Risks are d ${MARKER} and listed below.`, 0);
      expect(html).toContain("Risks are d");
      expect(html).toContain("and listed below.");
      expectNoMarkerBytes(html);
    });

    it("still stamps RAW document offsets through the strip", () => {
      const base = 1000;
      const source = `- ${MARKER}**R3.** Invitations`;
      const html = renderBlockHtml(source, base);
      const strongPos = /<strong data-sourcepos="\d+:\d+:(\d+)-\d+:\d+:(\d+)"/.exec(html);
      expect(strongPos).not.toBeNull();
      const start = Number(strongPos![1]) - base;
      const end = Number(strongPos![2]) - base;
      // The offsets must index the RAW block source — i.e. slicing it there
      // yields the emphasised source span, markers re-added.
      expect(source.slice(start, end)).toBe("**R3.**");
    });

    it("leaves a DEGRADED marker-shaped span to skipHtml (the parser keeps it in prose)", () => {
      // The strip is parser-driven, so an unparseable envelope is not a span.
      // It still never reaches the DOM — skipHtml is the second gate — and the
      // known cost is that its line's prose is still swallowed. Documented as a
      // residual on #208 rather than papered over with a regex strip.
      const html = renderBlockHtml("<!-- @draftmesh{not json --> tail\n", 0);
      expect(html).not.toContain("@draftmesh");
      expect(html).not.toContain("<!--");
    });
  });
});

/** Neither the envelope nor its innards may appear anywhere in the markup. */
function expectNoMarkerBytes(html: string): void {
  expect(html).not.toContain("@draftmesh");
  expect(html).not.toContain("&#x3C;!--");
  expect(html).not.toContain("<!--");
  expect(html).not.toContain("-->");
  expect(html).not.toContain("private note");
}

// Issue #883 — autodetected references and external-link treatment on the
// static View surface.
describe("renderBlockHtml — autodetected references (#883)", () => {
  function dom(html: string): HTMLDivElement {
    const host = document.createElement("div");
    host.innerHTML = html;
    return host;
  }

  it("emits an inert span[data-dm-docref] for a document path, with raw source offsets", () => {
    const host = dom(renderBlockHtml("see notes.md#intro please", 40));
    const span = host.querySelector("span[data-dm-docref]");
    expect(span).not.toBeNull();
    expect(span!.getAttribute("data-dm-docref")).toBe("notes.md");
    expect(span!.getAttribute("data-dm-docref-fragment")).toBe("intro");
    expect(span!.textContent).toBe("notes.md#intro");
    // `see ` is 4 bytes; the token spans [44, 58) in the raw document.
    expect(span!.getAttribute("data-sourcepos")).toMatch(/:44-\d+:\d+:58$/);
    // Not a link until live-preview's hydration pass resolves it.
    expect(host.querySelector("a")).toBeNull();
  });

  it("renders owner/repo#N as an external github link with target, rel and the ↗ glyph", () => {
    const host = dom(renderBlockHtml("Fixed in ExampleCo/draftmesh_example#312.", 0));
    const a = host.querySelector("a")!;
    expect(a.getAttribute("href")).toBe("https://github.com/ExampleCo/draftmesh_example/issues/312");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(a.getAttribute("data-dm-autolink")).toBe("github");
    // The ↗ is drawn TEXT-FREE here (an svg): the link's text is its source.
    expect(a.querySelector(".dm-external-icon[aria-hidden='true'] svg")).not.toBeNull();
    expect(a.textContent).toBe("ExampleCo/draftmesh_example#312");
  });

  it("gives an explicit external link target/rel/↗ and leaves an internal one a plain anchor", () => {
    const host = dom(renderBlockHtml("[site](https://example.com) and [notes](notes.md)", 0));
    const [ext, internal] = Array.from(host.querySelectorAll("a"));
    expect(ext!.getAttribute("target")).toBe("_blank");
    expect(ext!.getAttribute("rel")).toBe("noopener noreferrer");
    expect(ext!.querySelector(".dm-external-icon svg")).not.toBeNull();
    expect(ext!.textContent).toBe("site");
    expect(internal!.getAttribute("href")).toBe("notes.md");
    expect(internal!.hasAttribute("target")).toBe(false);
    expect(internal!.querySelector(".dm-external-icon")).toBeNull();
  });

  it("links bare #N only with a defaultRepo, and never a hex colour", () => {
    expect(dom(renderBlockHtml("see #12 and #ff8800", 0)).querySelector("a")).toBeNull();
    const host = dom(renderBlockHtml("see #12 and #ff8800", 0, { defaultRepo: { owner: "o", repo: "r" } }));
    const links = Array.from(host.querySelectorAll("a"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://github.com/o/r/issues/12"]);
  });

  it("detects nothing inside inline code", () => {
    const host = dom(renderBlockHtml("run `notes.md` and `o/r#1`", 0));
    expect(host.querySelector("[data-dm-docref], a")).toBeNull();
  });

  // AC 14: a suggestion anchored ACROSS an external link still decorates —
  // the ↗ adds no text the source does not have.
  it.each([
    ["Fixed by o/r#12 today.", "#12 today"],
    ["see https://example.com today", "com today"],
  ])("lets a suggestion anchored across the link in %j still find its text", (source, anchorText) => {
    const host = dom(renderBlockHtml(source, 0));
    const item: SuggestionSpanItem = { id: "s1", op: "replace", anchorText, replacement: "R", occurrenceIndex: 0 };
    applySuggestionSpans(host, [item]);
    expect(host.querySelector("[data-dm-suggestion-id='s1']")).not.toBeNull();
  });
});
