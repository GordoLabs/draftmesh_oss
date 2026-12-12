// Issue #1245: an agent's add_comment / ask_question whose quote is not in the
// document succeeded, wrote its envelope at offset 0 (above the H1) and
// flagged it `orphaned`, a field no tool description mentioned. A body that
// sets `requireAnchor` (the MCP door, when the agent gave no offset) is now
// refused with `anchor_not_found` before any bytes change. Without the flag,
// placement is exactly as before.

import { describe, it, expect } from "vitest";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import { ANCHOR_QUOTE_NOT_FOUND_DETAIL, computeAddMarker } from "../../src/docs/marker-ops.js";

const STAMP: AuthorStamp = {
  marker: { author: "Aria", principalId: "agent:aria", principalKind: "agent" },
  commitAuthor: { name: "Aria", email: "aria@e.local" },
  usedFallback: false,
};

const DOC = "# Launch plan\n\nThe launch is on Thursday.\n\n## Risks\n\nNone yet.\n";

function body(quote: string, extra: Partial<AddMarkerBody> = {}): AddMarkerBody {
  return {
    type: "comment",
    baseVersionId: "v-1",
    anchor: { quote, spliceByteOffset: 0 },
    payload: { text: "Check this." },
    ...extra,
  };
}

describe("requireAnchor on a marker add (#1245)", () => {
  it("refuses a quote that is not in the document, for a comment and a question", () => {
    for (const extra of [{}, { type: "question", payload: { prompt: "Which day?" } }] as Partial<AddMarkerBody>[]) {
      const result = computeAddMarker(DOC, body("launch is on Wednesday", { ...extra, requireAnchor: true }), STAMP, "plan.md");
      expect(result).toEqual({ ok: false, code: "anchor_not_found", detail: ANCHOR_QUOTE_NOT_FOUND_DETAIL });
    }
  });

  it("refuses a quote that occurs only inside an existing marker", () => {
    const seeded = computeAddMarker(DOC, body("launch is on Thursday."), STAMP, "plan.md");
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;
    // The comment text lives only inside the envelope, never in the prose.
    const result = computeAddMarker(seeded.newContent, body("Check this.", { requireAnchor: true }), STAMP, "plan.md");
    expect(result).toMatchObject({ ok: false, code: "anchor_not_found" });
  });

  it("places a quote that is present exactly as without the flag", () => {
    const required = computeAddMarker(DOC, body("launch is on Thursday.", { requireAnchor: true }), STAMP, "plan.md");
    const plain = computeAddMarker(DOC, body("launch is on Thursday."), STAMP, "plan.md");
    expect(required.ok && plain.ok).toBe(true);
    if (!required.ok || !plain.ok) return;
    expect(required.orphaned).toBe(false);
    expect(required.marker.spliceByteOffset).toBe(plain.marker.spliceByteOffset);
    expect(required.newContent.startsWith("# Launch plan\n")).toBe(true);
  });

  it("leaves the unflagged fallback unchanged: orphaned at the requested offset", () => {
    const result = computeAddMarker(DOC, body("launch is on Wednesday"), STAMP, "plan.md");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.orphaned).toBe(true);
    expect(result.marker.spliceByteOffset).toBe(0);
  });

  it("keeps a section-scoped write's own no-leak refusal", () => {
    const start = DOC.indexOf("## Risks");
    const result = computeAddMarker(DOC, body("launch is on Thursday.", { requireAnchor: true }), STAMP, "plan.md", {
      searchWindow: { start, end: DOC.length },
    });
    expect(result).toMatchObject({ ok: false, code: "resolution_invalid" });
  });
});
