/**
 * Format-aware marker splicing: an `.html` document uses `htmlSafeOffset` ONLY
 * (no markdown-structural / GFM-table logic), and a `.md` document keeps the
 * pre-HTML markdown behaviour byte-for-byte.
 */
import { describe, it, expect } from "vitest";
import {
  commentEndAt,
  htmlSafeOffset,
  markdownSafeOffset,
  resolveTableSafeOffset,
  parseMarkers,
} from "@draftmesh/contracts";
import { computeAddMarker, computePatchMarker } from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody, PatchMarkerBody } from "../../src/docs/doc-store.js";

const STAMP: AuthorStamp = {
  marker: { author: "Tester", principalId: "01TEST", principalKind: "user" },
  commitAuthor: { name: "Tester", email: "t@e.local" },
  usedFallback: false,
};

function addBody(quote: string, spliceByteOffset: number, text: string): AddMarkerBody {
  return {
    type: "comment",
    baseVersionId: "",
    anchor: { quote, spliceByteOffset },
    payload: { text },
  } as AddMarkerBody;
}

/**
 * The invariant every HTML placement must hold: with the marker's own span
 * removed (a marker is itself a comment, i.e. an unsafe region), the offset it
 * was spliced at is still outside every unsafe region of the document.
 */
function markerStartIsHtmlSafe(newContent: string, start: number): boolean {
  const end = commentEndAt(newContent, start);
  if (end === -1) return false;
  const without = newContent.slice(0, start) + newContent.slice(end);
  return htmlSafeOffset(without, start) === start;
}

/** The single marker in `content` (fails the caller's expectations if absent). */
function onlyMarker(content: string): { id: string; start: number } {
  const parsed = parseMarkers(content);
  expect(parsed.annotations).toHaveLength(1);
  const a = parsed.annotations[0]!;
  return { id: a.id, start: a.spliceByteOffset };
}

/**
 * The document with every marker removed and runs of whitespace collapsed —
 * i.e. what the browser actually renders. A marker's padding newlines land
 * mid-text in HTML (the html branch deliberately does not relocate to a line
 * boundary), and HTML collapses them, so this is the level at which "the prose
 * is untouched" is a meaningful claim.
 */
function renderedText(content: string): string {
  return content.replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, " ").trim();
}

/** The whole line `offset` sits on, marker padding included. */
function lineAt(content: string, offset: number): string {
  const from = content.lastIndexOf("\n", offset - 1) + 1;
  const to = content.indexOf("\n", offset);
  return content.slice(from, to === -1 ? content.length : to);
}

describe("computeAddMarker on .html documents", () => {
  const PAGE = `<!DOCTYPE html>
<html>
<body>
<p>The quick brown fox jumps over the lazy dog.</p>
<div class="x > y">more</div>
</body>
</html>
`;

  it("never splices inside a tag, and lands on its own line near the anchor", () => {
    const quote = "quick brown fox";
    const res = computeAddMarker(
      PAGE,
      addBody(quote, PAGE.indexOf(quote) + quote.length, "near markup"),
      STAMP,
      "page.html"
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const { start } = onlyMarker(res.newContent);
    expect(markerStartIsHtmlSafe(res.newContent, start)).toBe(true);

    // padMarkerForSplice gives the marker its own line even though the html
    // branch skips ownLineMarker: the line it sits on is nothing but the marker.
    const line = lineAt(res.newContent, start);
    expect(line.startsWith("<!-- @draftmesh")).toBe(true);
    expect(line.endsWith("-->")).toBe(true);

    // ...and it stays near the anchor rather than being flung to end-of-document.
    expect(start).toBeLessThan(res.newContent.length - 40);
    // The prose survives verbatim once the marker and its padding collapse.
    expect(renderedText(res.newContent)).toBe(renderedText(PAGE));
  });

  it("nudges a quote inside a <script> block out past </script>", () => {
    const doc = `<!DOCTYPE html>
<html>
<body>
<script>
var greeting = "hello world";
</script>
<p>Body text.</p>
</body>
</html>
`;
    const quote = "hello world";
    const res = computeAddMarker(
      doc,
      addBody(quote, doc.indexOf(quote) + quote.length, "in script"),
      STAMP,
      "page.html"
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const { start } = onlyMarker(res.newContent);
    expect(markerStartIsHtmlSafe(res.newContent, start)).toBe(true);
    expect(start).toBeGreaterThanOrEqual(
      res.newContent.indexOf("</script>") + "</script>".length
    );
    // The script body itself is untouched.
    expect(res.newContent).toContain('var greeting = "hello world";\n</script>');
  });

  it("does NOT treat JS `||` lines as a GFM table (the markdown path's bug)", () => {
    const doc = `<!DOCTYPE html>
<html>
<body>
<script>
function f(a) { return a || a.x || a.y; }
function g(b) { return b || b.z || b.w; }
function h(c) { return c || c.q || c.r; }
</script>
<p>The quick brown fox jumps over the lazy dog.</p>
</body>
</html>
`;
    const quote = "a || a.x";
    const rawOffset = doc.indexOf(quote) + quote.length;
    const scriptStart = doc.indexOf("<script>");
    const scriptEnd = doc.indexOf("</script>") + "</script>".length;

    // Discrimination guard: the markdown composition this branch replaces
    // WOULD walk the offset forward across the `||` run (resolveTableSafeOffset
    // reads it as a contiguous GFM table) and still leave it inside the script
    // block. The `toBeGreaterThan(rawOffset)` is the load-bearing half — without
    // it the guard would also pass if the table walk did nothing at all, since
    // rawOffset is itself already inside the script region.
    const markdownComposed = resolveTableSafeOffset(doc, markdownSafeOffset(doc, rawOffset));
    expect(markdownComposed).toBeGreaterThan(rawOffset);
    expect(markdownComposed).toBeGreaterThanOrEqual(scriptStart);
    expect(markdownComposed).toBeLessThan(scriptEnd);

    const res = computeAddMarker(doc, addBody(quote, rawOffset, "js or"), STAMP, "page.html");
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const { start } = onlyMarker(res.newContent);
    expect(markerStartIsHtmlSafe(res.newContent, start)).toBe(true);
    // Out of the script, but NOT flung to end-of-document.
    expect(start).toBeGreaterThanOrEqual(res.newContent.indexOf("</script>") + "</script>".length);
    expect(start).toBeLessThan(res.newContent.indexOf("<p>The quick brown fox"));
    expect(res.newContent).toContain("return a || a.x || a.y;");
  });

  it("re-splices safely when a reply and a resolve patch an .html marker", () => {
    const quote = "quick brown fox";
    const added = computeAddMarker(
      PAGE,
      addBody(quote, PAGE.indexOf(quote) + quote.length, "first"),
      STAMP,
      "page.html"
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const replied = computePatchMarker(
      added.newContent,
      added.marker.id,
      { addReply: { text: "a reply" } } as PatchMarkerBody,
      STAMP,
      "page.html"
    );
    expect(replied.ok).toBe(true);
    if (!replied.ok || replied.kind !== "write") return;
    expect(replied.orphaned).toBe(false);
    expect(replied.marker.replies).toHaveLength(1);
    expect(markerStartIsHtmlSafe(replied.newContent, replied.marker.spliceByteOffset)).toBe(true);

    const resolved = computePatchMarker(
      replied.newContent,
      added.marker.id,
      { status: "resolved" } as PatchMarkerBody,
      STAMP,
      "page.html"
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || resolved.kind !== "write") return;
    expect(resolved.marker.status).toBe("resolved");
    expect(resolved.orphaned).toBe(false);
    expect(markerStartIsHtmlSafe(resolved.newContent, resolved.marker.spliceByteOffset)).toBe(true);
    // The prose is never disturbed by a marker-only patch.
    expect(renderedText(resolved.newContent)).toBe(renderedText(PAGE));
  });
});

describe("markdown splicing is unchanged by the format branch", () => {
  const DOC = `# Title

| col a | col b |
| ----- | ----- |
| one   | two   |
| three | four  |

Trailing paragraph with the quick brown fox in it.
`;

  it("an omitted docPath and an explicit .md path produce identical bytes", () => {
    const quote = "one";
    const body = addBody(quote, DOC.indexOf("| one") + "| one".length, "table comment");

    const legacy = computeAddMarker(DOC, body, STAMP);
    const explicit = computeAddMarker(DOC, body, STAMP, "notes.md");
    expect(legacy.ok && explicit.ok).toBe(true);
    if (!legacy.ok || !explicit.ok) return;

    // Marker ids embed a ULID and the body carries a wall-clock timestamp, so
    // compare the bytes with both normalized out — placement is what is under test.
    const norm = (s: string, id: string): string =>
      s.split(id).join("<ID>").replace(/"timestamp":"[^"]*"/g, '"timestamp":"<TS>"');
    expect(norm(explicit.newContent, explicit.marker.id)).toBe(
      norm(legacy.newContent, legacy.marker.id)
    );

    // And the table is still intact — the marker went past the whole block.
    expect(explicit.newContent).toContain("| one   | two   |\n| three | four  |\n");
  });
});
