// Issue #1490: a comment or suggestion anchored mid-way through a 340 KB
// document answered `server_error`, while the same call near the start or the
// end succeeded. Size was a red herring (as in #1241). One line of prose held
// a `<!--` in a code span, and the marker scan paired it with the `-->` of the
// next real marker hundreds of lines later: that marker was hidden, every byte
// between became "comment", and a marker spliced there was swallowed, so the
// re-parse missed it. A `<!--` that opens no marker no longer swallows one
// that does.

import { describe, it, expect } from "vitest";
import { findCommentRegions, findMarkerRegions, parseMarkers } from "@draftmesh/contracts";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import { contentHash } from "../../src/docs/content-hash.js";
import { computeAddMarker } from "../../src/docs/marker-ops.js";
import { rawCommentRegions } from "../../src/docs/text-edits.js";
import { stripMarkers, stripMarkersForReparse } from "../../src/docs/strip-markers.js";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

const STAMP: AuthorStamp = {
  marker: { author: "Hugo", principalId: "user_hugo", principalKind: "user" },
  commitAuthor: { name: "Hugo", email: "hugo@e.local" },
  usedFallback: false,
};

const PATH = "product/backlog.md";
const LINES = 1300;
const STRAY_LINE = 261;
const MID_LINE = 704;
const MARKED_LINES = [949, 1118, 1131, 1192];

function paragraph(n: number): string {
  return `Paragraph ${n} states item ${n} of the ranking in full. ` + `It carries the reasoning for row ${n}, at length. `.repeat(4);
}

function body(type: "comment" | "suggestion", quote: string, extra: Partial<AddMarkerBody> = {}): AddMarkerBody {
  return {
    type,
    baseVersionId: "v-1",
    anchor: { quote, spliceByteOffset: 0 },
    payload: type === "comment" ? { text: "Is this still right?" } : { op: "replace", replacement: "replaced" },
    ...extra,
  } as AddMarkerBody;
}

/**
 * A large document of the failing shape: real markers in its last third, and,
 * saved later, one line of prose above them that mentions `<!--` in a code
 * span. `withStray: false` is the same document before that line was written.
 */
function largeDocument(withStray = true): string {
  const blocks: string[] = ["# Backlog priorities"];
  for (let n = 1; n <= LINES / 2; n++) blocks.push(paragraph(n));
  let doc = blocks.join("\n\n") + "\n";
  for (const line of MARKED_LINES) {
    const seeded = computeAddMarker(doc, body("comment", `item ${(line + 1) / 2 | 0} of the ranking`), STAMP, PATH);
    if (!seeded.ok) throw new Error(`fixture marker at line ${line}: ${seeded.code}`);
    doc = seeded.newContent;
  }
  if (!withStray) return doc;
  const strayParagraph = `item ${(STRAY_LINE + 1) / 2 | 0} of the ranking`;
  return doc.replace(strayParagraph, `${strayParagraph} (the parser pairs \`<!--\` with the next close)`);
}

const MID_QUOTE = `item ${MID_LINE / 2} of the ranking`;

describe("a `<!--` in prose ahead of a real marker (#1490)", () => {
  const doc = largeDocument();

  it("builds the failing shape: a large document, the stray opener above the markers", () => {
    expect(doc.length).toBeGreaterThan(150_000);
    const stray = doc.indexOf("`<!--`");
    const firstMarker = doc.indexOf("<!-- @draftmesh{");
    expect(stray).toBeGreaterThan(0);
    expect(stray).toBeLessThan(doc.indexOf(MID_QUOTE));
    expect(doc.indexOf(MID_QUOTE)).toBeLessThan(firstMarker);
  });

  it("still reads every existing marker, and none of the prose as a comment", () => {
    const parsed = parseMarkers(doc);
    expect(parsed.annotations).toHaveLength(MARKED_LINES.length);
    expect(parsed.annotations.every((a) => a.id.startsWith("c-"))).toBe(true);
    expect(parsed.degradedCount).toBe(0);
    // One region per marker: the stray opener is literal text.
    expect(findCommentRegions(doc)).toEqual(findMarkerRegions(doc));
    expect(findMarkerRegions(doc)).toHaveLength(MARKED_LINES.length);
    expect(rawCommentRegions(doc)).toEqual(findCommentRegions(doc));
  });

  it("keeps the approval hash a marker-only value: the stray line is the only difference", () => {
    const before = largeDocument(false);
    // Stripped prose differs from the pre-stray document by exactly that edit.
    expect(contentHash(doc)).not.toBe(contentHash(before));
    expect(contentHash(doc.replace(" (the parser pairs `<!--` with the next close)", ""))).toBe(contentHash(before));
  });

  for (const type of ["comment", "suggestion"] as const) {
    it(`adds a ${type} mid-document, anchored, between the stray opener and the next marker`, () => {
      const result = computeAddMarker(doc, body(type, MID_QUOTE, { requireAnchor: true }), STAMP, PATH);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.orphaned).toBe(false);
      expect(result.marker.anchor).toBe(MID_QUOTE);
      const reparsed = parseMarkers(result.newContent);
      expect(reparsed.annotations).toHaveLength(MARKED_LINES.length + 1);
      expect(reparsed.annotations.some((a) => a.id === result.marker.id)).toBe(true);
      // A marker-only write: the prose hash does not move.
      expect(contentHash(result.newContent)).toBe(contentHash(doc));
      // The marker sits on the line after its passage, not at a fallback offset.
      const at = result.newContent.indexOf(`"id":"${result.marker.id}"`);
      const passage = result.newContent.indexOf(MID_QUOTE);
      expect(at).toBeGreaterThan(passage);
      expect(result.newContent.slice(passage, at).split("\n").length).toBeLessThanOrEqual(3);
    });
  }

  it("adds near the start and near the end as before", () => {
    for (const quote of ["item 2 of the ranking", `item ${LINES / 2} of the ranking`]) {
      const result = computeAddMarker(doc, body("comment", quote, { requireAnchor: true }), STAMP, PATH);
      expect(result.ok).toBe(true);
    }
  });
});

describe("a stray `<!--` … `-->` pair in prose with no marker between (#1490)", () => {
  // Both tokens are prose here (two code spans). The scan is not
  // markdown-aware, so before a marker lands between them the span is a plain
  // comment and a quote inside it cannot anchor; the add still succeeds at the
  // caller's offset and parses back, where it used to answer server_error.
  const prose = "# Notes\n\nAn opener is `<!--` in HTML.\n\nThe passage to discuss sits here.\n\nA closer is `-->` in HTML.\n";

  it("writes the marker at the requested offset and reads it back", () => {
    const offset = prose.indexOf("The passage to discuss");
    const result = computeAddMarker(
      prose,
      { ...body("comment", "The passage to discuss"), anchor: { quote: "The passage to discuss", spliceByteOffset: offset } },
      STAMP,
      "notes.md"
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const reparsed = parseMarkers(result.newContent);
    expect(reparsed.annotations.map((a) => a.id)).toEqual([result.marker.id]);
    // With a marker between them, neither stray token is a comment boundary.
    expect(findCommentRegions(result.newContent)).toEqual(findMarkerRegions(result.newContent));
    // A second add inside the same span now anchors normally.
    const second = computeAddMarker(result.newContent, body("comment", "sits here", { requireAnchor: true }), STAMP, "notes.md");
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.orphaned).toBe(false);
  });
});

describe("a marker transform's server_error names its failed check (#1490)", () => {
  it("carries the cause beside the code", () => {
    // An unclosed canonical envelope ahead of the splice still swallows the
    // new marker: the one remaining way to reach the re-parse miss.
    const broken = '# Doc\n\n<!-- @draftmesh{"type":"comment" --\n\nA passage after the broken envelope.\n';
    const closed = broken + "\nTail `-->` text.\n";
    const quote = "A passage after the broken envelope";
    const result = computeAddMarker(
      closed,
      { ...body("suggestion", quote), anchor: { quote, spliceByteOffset: closed.indexOf(quote) } },
      STAMP,
      "doc.md"
    );
    expect(result).toEqual({ ok: false, code: "server_error", cause: "docs.markers.add_reparse_miss" });
  });
});

describe("a stray `<!--` that markdown reads as a comment opener (#1490)", () => {
  // Not in a code span: markdown opens an html block at the stray and closes
  // it at the marker's `-->`. Text parsed as markdown again keeps that `-->`;
  // the hash strips the whole marker, so a marker-only write cannot move it.
  const seeded = computeAddMarker("# T\n\nPara A.\n\nPara B.\n\nPara C.\n\nPara D.\n", body("comment", "Para B."), STAMP, "t.md");
  if (!seeded.ok) throw new Error(seeded.code);
  const doc = seeded.newContent.replace("Para A.", "<!-- stray opener\n\nPara A.");

  function visibleBlocks(markdown: string): string[] {
    const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
    return tree.children
      .filter((node) => node.type !== "html")
      .map((node) => markdown.slice(node.position?.start.offset, node.position?.end.offset).replace(/^# /u, ""));
  }

  it("exports the prose after the marker", () => {
    const prose = stripMarkersForReparse(doc);
    expect(prose).not.toContain("@draftmesh");
    expect(visibleBlocks(prose)).toEqual(visibleBlocks(doc));
    expect(visibleBlocks(prose)).toEqual(["T", "Para C.", "Para D."]);
  });

  it("is stripMarkers itself when no marker closes an earlier comment", () => {
    const plain = largeDocument();
    expect(stripMarkersForReparse(plain)).toBe(stripMarkers(plain));
  });

  it("does not move the hash when a second marker lands between the two", () => {
    const second = computeAddMarker(doc, body("suggestion", "Para A.", { anchor: { quote: "Para A.", spliceByteOffset: doc.indexOf("Para A.") } }), STAMP, "t.md");
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(parseMarkers(second.newContent).annotations).toHaveLength(2);
    expect(contentHash(second.newContent)).toBe(contentHash(doc));
  });
});
