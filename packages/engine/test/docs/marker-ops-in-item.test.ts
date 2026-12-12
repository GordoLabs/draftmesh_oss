import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { commentEndAt, parseMarkers, resolveAnchor, findCommentRegions } from "@draftmesh/contracts";
import { computeAddMarker, computeDecideSuggestion, computePatchMarker, computeApproval, planSpliceOffset, removeMarkerSpan } from "../../src/docs/marker-ops.js";
import { stripMarkers } from "../../src/docs/strip-markers.js";
import { contentHash } from "../../src/docs/content-hash.js";
import { planSectionWrite } from "../../src/docs/section-write.js";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";

const stamp: AuthorStamp = { marker: { author: "Dana", principalId: "dana", principalKind: "user" }, commitAuthor: { name: "Dana", email: "dana@example.test" }, usedFallback: false };
function add(content: string, quote: string, type: "comment" | "question" | "suggestion" = "comment", at = content.indexOf(quote)) {
  const body = { type, baseVersionId: "base", anchor: { quote, spliceByteOffset: at }, payload: type === "comment" ? { text: "note" } : type === "question" ? { prompt: "when?" } : { op: "replace", replacement: "shipped" } } as AddMarkerBody;
  const result = computeAddMarker(content, body, stamp, "test.md");
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result;
}
function tree(content: string) { return fromMarkdown(content, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }); }
const shapes = [
  ["bullets", "- one\n- two TBD\n- three\n", "TBD", "  "],
  ["ordered", "1. one\n2. two TBD\n3. three\n", "TBD", "   "],
  ["wide ordered", "10. one\n11. two TBD\n12. three\n", "TBD", "    "],
  ["tasks", "- [ ] one\n- [x] two TBD\n- [ ] three\n", "TBD", "  "],
  ["nested", "- parent\n  - two TBD\n  - three\n- sibling\n", "TBD", "    "],
  ["parent", "- parent TBD\n  - nested\n- sibling\n", "TBD", "  "],
  ["wrapped", "- one\n- two TBD\n  continuation\n- three\n", "TBD", "  "],
  ["lazy", "- one\n- two TBD\ncontinuation\n- three\n", "TBD", "  "],
  ["loose", "- one\n\n- two TBD\n\n- three\n", "TBD", "  "],
  ["last item", "- one\n- two TBD\n", "TBD", "  "],
] as const;

describe("#738 parser-proven list markers", () => {
  beforeEach(() => vi.stubEnv("DRAFTMESH_IN_ITEM_MARKERS", "1"));
  afterEach(() => vi.unstubAllEnvs());
  it.each(shapes)("preserves list, stripped bytes, hash and removal: %s", (_name, doc, quote, indent) => {
    for (const type of ["comment", "question", "suggestion"] as const) {
      const result = add(doc, quote, type);
      const at = result.marker.spliceByteOffset;
      const lineStart = result.newContent.lastIndexOf("\n", at - 1) + 1;
      expect(result.newContent.slice(lineStart, at)).toBe(indent);
      const list = tree(result.newContent).children.filter(node => node.type === "list");
      expect(list).toHaveLength(1);
      const original = tree(doc).children.find(node => node.type === "list")!;
      expect(list[0]!.children).toHaveLength(original.children.length);
      expect(list[0]!.spread).toBe(original.spread);
      expect(stripMarkers(result.newContent)).toBe(doc);
      expect(contentHash(result.newContent)).toBe(contentHash(doc));
      expect(removeMarkerSpan(result.newContent, at)).toBe(doc);
      const preview = planSpliceOffset(doc, quote, doc.indexOf(quote), "test.md", { withinOffset: doc.indexOf(quote), markerType: type });
      expect(preview.offset + (preview.indent?.length ?? 0)).toBe(at);
      if (type === "suggestion") {
        const rejected = computeDecideSuggestion(result.newContent, result.marker.id, "reject", stamp);
        expect(rejected.ok && rejected.newContent).toBe(doc);
      }
    }
  });
  it("keeps the parent marker before its nested list", () => {
    expect(add(shapes[5][1], "TBD").newContent).toMatch(/parent TBD\n  <!-- @draftmesh.*-->\n  - nested/);
  });
  it("binds to the first repeated wrapped quote and accepts only that occurrence", () => {
    const doc = "- one\n- TBD first\n  TBD again\n- TBD later\n";
    const result = add(doc, "TBD", "suggestion");
    expect(result.newContent).toMatch(/TBD first\n  <!-- @draftmesh.*-->\n  TBD again/);
    const accepted = computeDecideSuggestion(result.newContent, result.marker.id, "accept", stamp);
    expect(accepted.ok && accepted.newContent).toBe(doc.replace("TBD first", "shipped first"));
  });
  it("later repeated items cannot steal a suggestion", () => {
    const doc = "- one\n- TBD\n- three\n";
    const result = add(doc, "TBD", "suggestion");
    const later = result.newContent.replace("- three\n", "- three\n- TBD\n");
    const accepted = computeDecideSuggestion(later, result.marker.id, "accept", stamp);
    expect(accepted.ok && accepted.newContent).toBe("- one\n- shipped\n- three\n- TBD\n");
  });
  it("short nested quotes do not bind to following bytes after indentation removal", () => {
    const doc = "- parent\n  - a x\n  - x\n- next\n";
    const result = add(doc, "x", "suggestion");
    const accepted = computeDecideSuggestion(result.newContent, result.marker.id, "accept", stamp);
    expect(accepted.ok && accepted.newContent).toBe(doc.replace("a x", "a shipped"));
  });
  it("orders stacked markers by anchor and patches without moving any surrounding byte", () => {
    let doc = "- one alpha beta\n- next\n";
    for (const quote of ["beta", "alpha", "beta"]) doc = add(doc, quote).newContent;
    const markers = parseMarkers(doc).annotations;
    expect(markers.map(marker => marker.anchor)).toEqual(["alpha", "beta", "beta"]);
    const target = markers[1]!;
    const close = commentEndAt(doc, target.spliceByteOffset);
    const patched = computePatchMarker(doc, target.id, { baseVersionId: "base", addReply: { text: "reply" } }, stamp, "test.md");
    if (!patched.ok || patched.kind !== "write") throw new Error("patch");
    expect(patched.newContent.slice(0, target.spliceByteOffset)).toBe(doc.slice(0, target.spliceByteOffset));
    expect(patched.newContent.slice(commentEndAt(patched.newContent, target.spliceByteOffset))).toBe(doc.slice(close));
    expect(contentHash(patched.newContent)).toBe(contentHash(doc));
  });
  it("places in-item by default and keeps 0 as the legacy rollback", () => {
    vi.stubEnv("DRAFTMESH_IN_ITEM_MARKERS", undefined);
    expect(add(shapes[0][1], "TBD").newContent).toContain("two TBD\n  <!-- @draftmesh");
    vi.stubEnv("DRAFTMESH_IN_ITEM_MARKERS", "0");
    expect(add(shapes[0][1], "TBD").newContent).toContain("two TBD\n<!-- @draftmesh");
  });
  it("leaves quoted lists and tables with their existing placement", () => {
    expect(add("> - TBD\n> - two\n\nAfter.\n", "TBD").newContent).toContain("> - two\n<!-- @draftmesh");
    expect(add("| x |\n| - |\n| TBD |\n\nAfter.\n", "TBD").newContent).toContain("| TBD |\n<!-- @draftmesh");
  });
  it("fails closed when the parser-proven placement leaves a scoped window", () => {
    const doc = shapes[0][1];
    const result = computeAddMarker(doc, { type: "comment", baseVersionId: "base", anchor: { quote: "TBD", spliceByteOffset: doc.indexOf("TBD") }, payload: { text: "note" } }, stamp, "test.md", { searchWindow: { start: 0, end: doc.indexOf("TBD") + 3 } });
    expect(result).toEqual({ ok: false, code: "resolution_invalid" });
  });
  it("carries omitted section markers using the same in-item insertion", () => {
    const plain = "# Title\n\n- one\n- two TBD\n- three\n";
    const commented = add(plain, "TBD").newContent;
    const result = planSectionWrite({ path: "test.md", currentContent: commented, baseContent: commented, section: "title", content: plain.replace("three", "last"), append: false });
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.content).toMatch(/two TBD\n  <!-- @draftmesh.*-->\n- last/);
    expect(stripMarkers(result.content)).toBe(plain.replace("three", "last"));
  });
  it("supersedes an indented approval without leaving its indentation as prose", () => {
    const approved = computeApproval("- one\n- two\n", "test.md", { baseVersionId: "base", decision: "approved" }, stamp);
    if (!approved.ok) throw new Error(JSON.stringify(approved));
    const marker = parseMarkers(approved.newContent).annotations.find(value => value.type === "approval")!;
    const envelope = approved.newContent.slice(marker.spliceByteOffset, commentEndAt(approved.newContent, marker.spliceByteOffset));
    const indented = `- one\n  ${envelope}\n- two\n`;
    const again = computeApproval(indented, "test.md", { baseVersionId: "base", decision: "approved" }, stamp);
    if (!again.ok) throw new Error(JSON.stringify(again));
    expect(stripMarkers(again.newContent)).toBe("- one\n- two\n");
  });
});

describe("#738 unterminated Markdown", () => {
  it.each(["plain TBD", "first\nTBD last", "# TBD", "Title TBD\n---", "```\nTBD\n```", "| x |\n| - |\nTBD", "- one\n- TBD", "TBD\\", "TBD `", "TBD [open", "\uFEFFTBD", "\uFEFF# TBD"])("uses an existing safe boundary for %s", doc => {
    const result = add(doc, "TBD", "suggestion");
    expect(stripMarkers(result.newContent)).toBe(doc);
    expect(contentHash(result.newContent)).toBe(contentHash(doc));
    expect(removeMarkerSpan(result.newContent, result.marker.spliceByteOffset)).toBe(doc);
    expect(result.newContent.endsWith(doc.startsWith("\uFEFF") ? doc.slice(1) : doc)).toBe(true);
    const rejected = computeDecideSuggestion(result.newContent, result.marker.id, "reject", stamp);
    expect(rejected.ok && rejected.newContent).toBe(doc);
    const accepted = computeDecideSuggestion(result.newContent, result.marker.id, "accept", stamp);
    expect(accepted.ok && accepted.newContent).toBe(doc.replace("TBD", "shipped"));
  });
  it("preserves stacking and a subsequent editor-added final newline", () => {
    const first = add("TBD", "TBD");
    const second = add(first.newContent, "TBD");
    expect(stripMarkers(second.newContent)).toBe("TBD");
    expect(stripMarkers(second.newContent + "\n")).toBe("TBD\n");
    const resolved = resolveAnchor(second.newContent, "TBD", findCommentRegions(second.newContent), { nearOffset: second.marker.spliceByteOffset, minSurvivingFraction: 1 });
    expect(resolved.offset).toBe(second.newContent.length);
  });
  it("refuses an unsafe repeated-quote placement rather than moving the hash", () => {
    const doc = "TBD earlier\n\nTBD last";
    const result = computeAddMarker(doc, { type: "comment", baseVersionId: "base", anchor: { quote: "TBD", spliceByteOffset: doc.lastIndexOf("TBD") }, payload: { text: "note" } }, stamp, "test.md");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result).toMatchObject({ code: "bad_request", detail: expect.stringContaining("final newline") });
  });
});

describe("#738 default writer: the 2026-10-20 focus-group scenarios", () => {
  // No stub: these run under whatever the default is, which is the point.
  beforeEach(() => vi.stubEnv("DRAFTMESH_IN_ITEM_MARKERS", undefined));
  afterEach(() => vi.unstubAllEnvs());
  function listSizes(content: string) {
    return tree(content).children.filter(node => node.type === "list").map(node => (node as { children: unknown[] }).children.length);
  }
  it("Dana: a question on an Open questions bullet keeps UL:2 + UL:1", () => {
    const doc = "## Open questions\n\n- Who signs for legal?\n- When does pilot start?\n\nNotes.\n\n- Budget owner?\n";
    expect(listSizes(doc)).toEqual([2, 1]);
    const result = add(doc, "Who signs for legal?", "question");
    expect(listSizes(result.newContent)).toEqual([2, 1]);
    expect(contentHash(result.newContent)).toBe(contentHash(doc));
  });
  it("Maya: a comment on a bullet leaves two lists as two", () => {
    const doc = "# README\n\n- install\n- configure\n- run\n\nThen:\n\n- verify\n- ship\n";
    const result = add(doc, "configure");
    expect(listSizes(result.newContent)).toEqual([3, 2]);
    expect(stripMarkers(result.newContent)).toBe(doc);
  });
  it("a whole-item block comment (the read surface's li quote, prefix included) stays in its item", () => {
    const doc = "- one\n- two TBD\n  more\n- three\n";
    const quote = "- two TBD\n  more";
    const result = add(doc, quote, "comment", doc.indexOf(quote));
    expect(result.newContent).toMatch(/two TBD\n  more\n  <!-- @draftmesh.*-->\n- three/);
    expect(listSizes(result.newContent)).toEqual([3]);
    expect(contentHash(result.newContent)).toBe(contentHash(doc));
    expect(removeMarkerSpan(result.newContent, result.marker.spliceByteOffset)).toBe(doc);
  });
  it("Aria: add_comment on the first TODO bullet parses as one list", () => {
    const doc = "## TODO\n\n- [ ] wire the importer\n- [ ] add retries\n- [x] write the README\n";
    const result = add(doc, "wire the importer");
    expect(listSizes(result.newContent)).toEqual([3]);
    expect(removeMarkerSpan(result.newContent, result.marker.spliceByteOffset)).toBe(doc);
  });
});
