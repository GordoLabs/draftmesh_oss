// Issue #208 part A — WHICH marker bytes the render path is allowed to remove.
//
// The parser-driven span list (`markerSpans`) is right for `contentHash` and
// export, where removing a byte too many is conservative. On a render surface
// it is the bug: measured over the live DraftMesh Docs workspace, stripping the
// full list removed rendered prose from 7 of 29 marker-bearing documents and
// added it to none — a whole step of an acceptance procedure, and the entire
// fenced example in `architecture/reference/marker-format.md`.
//
// So the render strip is the INTERSECTION of the marker spans with the byte
// ranges markdown itself parsed as `html`. These tests pin both halves: the
// prose that must survive, and the swallowed-line bug that must stay fixed.

import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import ReactMarkdown from "react-markdown";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import { renderStrippedSpans, stripMarkersForRender } from "../src/ui/markdown-strip";

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"private note"}} -->';
const MARKER_2 =
  '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCE","author":"Ada","payload":{"text":"visible example"}} -->';

/** The render both surfaces perform, minus the sourcepos stamping. */
function renderStripped(content: string): string {
  return renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      { remarkPlugins: [remarkGfm, remarkFrontmatter], skipHtml: true },
      stripMarkersForRender(content).text
    )
  );
}

describe("renderStrippedSpans — only what markdown would have hidden", () => {
  it("removes a marker markdown parsed as an html BLOCK", () => {
    const content = `para one\n\n${MARKER}\npara two\n`;
    expect(renderStrippedSpans(content)).toHaveLength(1);
    expect(stripMarkersForRender(content).text).not.toContain("@draftmesh");
  });

  it("removes a marker markdown parsed as INLINE html", () => {
    const content = `Risks are d ${MARKER} and listed below.\n`;
    expect(renderStrippedSpans(content)).toHaveLength(1);
    expect(stripMarkersForRender(content).text).toBe("Risks are d  and listed below.\n");
  });

  it("leaves a marker inside a FENCED CODE BLOCK completely alone", () => {
    // marker-format.md shows the canonical envelope this way. Stripping it
    // deleted 393 characters of the reference's own example.
    const content = "The envelope:\n\n```md\n" + MARKER + "\n```\n\nAfter.\n";
    expect(renderStrippedSpans(content)).toEqual([]);
    expect(stripMarkersForRender(content).text).toBe(content);
    expect(renderStripped(content)).toContain("@draftmesh");
  });

  it("leaves an indented marker example in a fenced block completely alone", () => {
    const content = "```md\n   " + MARKER + "\n```\n";
    expect(renderStrippedSpans(content)).toEqual([]);
    expect(stripMarkersForRender(content).text).toBe(content);
  });

  it("proves touching own-line markers independently before widening", () => {
    const content = `  ${MARKER}\n    ${MARKER_2}\n`;
    const stripped = stripMarkersForRender(content).text;
    expect(stripped).toBe(`    ${MARKER_2}\n`);

    const html = renderStripped(content);
    expect(html).not.toContain("01HZXK7M2QW9RT5Y8N3P6B4VCD");
    expect(html).toContain("01HZXK7M2QW9RT5Y8N3P6B4VCE");
  });

  it("leaves an indented malformed envelope visible", () => {
    const malformed = "   <!-- @draftmesh{not json} -->\n";
    expect(renderStrippedSpans(malformed)).toEqual([]);
    expect(stripMarkersForRender(malformed).text).toBe(malformed);
  });

  it("leaves an unmatched `<!--` inside an INLINE CODE span alone", () => {
    // `commentEndAt` pairs this open with the NEXT `-->` anywhere later, so the
    // parser-driven span crossed 167 bytes of real procedure text in
    // acceptance/acceptance_comments.md and deleted them.
    const content =
      "1. Search the raw markdown for `<!--` bytes.\n" +
      "2. Confirm they never appear as body text.\n" +
      "3. Return to Viewing mode.\n\n" +
      "The arrow `-->` closes it.\n";
    expect(renderStrippedSpans(content)).toEqual([]);
    expect(renderStripped(content)).toContain("Return to Viewing mode.");
  });

  it("leaves a literal `-->` in prose alone (no open, nothing to strip)", () => {
    const content = "The pipeline goes source --> parse --> render and then stops.\n";
    expect(renderStrippedSpans(content)).toEqual([]);
    expect(stripMarkersForRender(content).text).toBe(content);
  });
});

describe("the swallowed line stays fixed (issue #208 part A)", () => {
  it("keeps the sentence that shares a line-start marker's line", () => {
    const content =
      `- **R3.** Invitations sent during setup are d\n` +
      `${MARKER} Pilot partners are listed in product/pilot-partners.md.\n`;
    const html = renderStripped(content);
    expect(html).toContain("Pilot partners are listed in product/pilot-partners.md.");
    expect(html).toContain("Invitations sent during setup are d");
    expect(html).not.toContain("@draftmesh");
  });

  it("keeps the item text when the marker sits just past the list prefix", () => {
    const html = renderStripped(`- ${MARKER}**R3.** Invitations\n`);
    expect(html).toContain("Invitations");
    expect(html).toContain("<strong");
    expect(html).not.toContain("@draftmesh");
  });

  it("does not merge two list items when a marker ends the first one", () => {
    // `markerSpans` consumes the newline after a marker (correct for the
    // daemon's own-line placement); an INLINE html node's range stops before
    // it, so the list stays a list.
    const html = renderStripped(`- item one ${MARKER}\n- item two\n`);
    expect(html.match(/<li>/g)).toHaveLength(2);
    expect(html).toContain("item two");
    expect(html).not.toContain("@draftmesh");
  });
});

describe("offsets still map back to RAW document positions", () => {
  it("re-adds only the bytes it actually removed", () => {
    const content = `foo ${MARKER} bar`;
    const map = stripMarkersForRender(content);
    expect(map.text).toBe("foo  bar");
    // "bar" starts at stripped 5; raw start is past the whole envelope.
    expect(content.slice(map.toSourceStart(5), map.toSourceStart(5) + 3)).toBe("bar");
    // The end of "foo" must NOT swallow the marker that follows it.
    expect(map.toSourceEnd(3)).toBe(3);
  });

  it("is the identity map when nothing is stripped", () => {
    const content = "```md\n" + MARKER + "\n```\n";
    const map = stripMarkersForRender(content);
    expect(map.text).toBe(content);
    expect(map.toSourceStart(10)).toBe(10);
    expect(map.toSourceEnd(10)).toBe(10);
  });

  it("survives leading YAML frontmatter (parsed as a yaml node, not markdown)", () => {
    const content = `---\ntitle: Rollout\n---\n\nBody text.\n\n${MARKER}\nTail.\n`;
    const map = stripMarkersForRender(content);
    expect(map.text).not.toContain("@draftmesh");
    expect(map.text).toContain("Body text.");
    expect(map.text).toContain("Tail.");
  });

  it("removes a genuine indented own-line marker and maps following prose to its original offset", () => {
    const content = `Before.\n   ${MARKER}\nFollowing prose.\n`;
    const map = stripMarkersForRender(content);
    expect(map.text).toBe("Before.\nFollowing prose.\n");
    const strippedStart = map.text.indexOf("Following prose.");
    const rawStart = content.indexOf("Following prose.");
    expect(map.toSourceStart(strippedStart)).toBe(rawStart);
    expect(map.toSourceEnd(strippedStart + "Following prose.".length)).toBe(
      rawStart + "Following prose.".length
    );
  });
});
