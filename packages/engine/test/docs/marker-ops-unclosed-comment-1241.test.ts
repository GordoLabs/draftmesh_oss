// Issue #1241: every marker write on one hosted spec answered `server_error`.
// The size was a red herring. The spec quotes a lone `` `<!--` `` in a code
// span, the parser's `<!--`/`-->` scan stops there, and a marker spliced after
// it lent that `<!--` its own `-->`: the re-parse never found the new id. The
// write is now a typed `bad_request` naming the line, before anything changes.

import { describe, it, expect } from "vitest";
import { parseMarkers, unclosedCommentStart } from "@draftmesh/contracts";
import type { AddMarkerBody, ApprovalBody } from "../../src/docs/doc-store.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import { computeAddMarker, computeApproval } from "../../src/docs/marker-ops.js";

const STAMP: AuthorStamp = {
  marker: { author: "Alice", principalId: "01ALICE", principalKind: "user" },
  commitAuthor: { name: "Alice", email: "alice@e.local" },
  usedFallback: true,
};

function comment(quote: string): AddMarkerBody {
  return { type: "comment", baseVersionId: "v-base", anchor: { quote }, payload: { text: "Looks right." } } as AddMarkerBody;
}

const STRAY =
  "# Spec\n\n" +
  "Intro paragraph before the stray.\n\n" +
  "There is no naive `<!--` pairing in the strip rule.\n\n" +
  "## Later\n\n" +
  "A paragraph after the stray.\n";

describe("unclosedCommentStart", () => {
  it("is -1 when there is no comment, or every comment is closed", () => {
    expect(unclosedCommentStart("plain\n")).toBe(-1);
    expect(unclosedCommentStart("a <!-- x --> b <!-- y -->\n")).toBe(-1);
  });

  it("names the `<!--` the parser's scan stops at", () => {
    const doc = "a <!-- x --> b `<!--` c\n";
    expect(unclosedCommentStart(doc)).toBe(doc.indexOf("`<!--`") + 1);
  });
});

describe("a marker write past an unclosed `<!--` (#1241)", () => {
  it("refuses a comment after it with a typed, actionable bad_request, not server_error", () => {
    const result = computeAddMarker(STRAY, comment("A paragraph after the stray."), STAMP, "specs/x.md");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("bad_request");
    expect(result.detail).toContain("Line 5 has a `<!--` with no closing `-->`");
    expect(result.detail).toContain("Close it with `-->` or remove it");
  });

  it("names no line to a section-scoped write, whose slice may not hold the stray", () => {
    const start = STRAY.indexOf("## Later");
    const result = computeAddMarker(STRAY, comment("A paragraph after the stray."), STAMP, "specs/x.md", {
      searchWindow: { start, end: STRAY.length },
    });
    expect(result).toMatchObject({ ok: false, code: "bad_request" });
    if (result.ok) return;
    expect(result.detail).toMatch(/^This document has a `<!--`/);
    expect(result.detail).not.toMatch(/Line \d/);
  });

  it("still places a comment anchored before it", () => {
    const result = computeAddMarker(STRAY, comment("Intro paragraph before the stray."), STAMP, "specs/x.md");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(parseMarkers(result.newContent).annotations.map((a) => a.id)).toContain(result.marker.id);
  });

  it("refuses a sign-off request and an approval, which go at the end of the document", () => {
    const request = computeAddMarker(
      STRAY,
      { type: "approval_request", baseVersionId: "v-base", anchor: { quote: "", spliceByteOffset: 0 }, payload: {} } as AddMarkerBody,
      STAMP,
      "specs/x.md",
    );
    expect(request).toMatchObject({ ok: false, code: "bad_request" });

    const approval = computeApproval(STRAY, "specs/x.md", { decision: "approved", baseVersionId: "v-base" } as ApprovalBody, STAMP);
    expect(approval).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("succeeds once the stray is closed", () => {
    const closed = STRAY.replace("`<!--` pairing", "`<!--`/`-->` pairing");
    const result = computeAddMarker(closed, comment("A paragraph after the stray."), STAMP, "specs/x.md");
    expect(result.ok).toBe(true);
  });
});

describe("marker writes are unbounded by document size (#1241 acceptance)", () => {
  it("places and reads back a comment at the end of a 200 KB document", () => {
    const section = (n: number) => `## Section ${n}\n\n${"Body text that runs on for a while. ".repeat(40)}\n\n`;
    let doc = "# Large\n\n";
    for (let n = 0; doc.length < 200_000; n++) doc += section(n);
    doc += "The final paragraph.\n";

    const result = computeAddMarker(doc, comment("The final paragraph."), STAMP, "specs/large.md");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(parseMarkers(result.newContent).annotations.map((a) => a.id)).toEqual([result.marker.id]);
  });
});
