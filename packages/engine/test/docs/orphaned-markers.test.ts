// Issue #453: a save that deletes the text an OPEN marker quotes must not
// leave that marker silently pointing at nothing. The read path stamps it
// `orphaned` (whatever its type) and the save response names it through
// `orphanedMarkers` — one shared rule for both hosts.
import { describe, expect, it } from "vitest";
import { serializeMarker } from "@draftmesh/contracts";
import type { Annotation, MarkerPayload, MarkerStatus, MarkerType } from "@draftmesh/contracts";
import {
  buildReadResult,
  findOrphanedMarkers,
  saveOrphanedMarkersField,
} from "../../src/docs/read-result.js";

function marker(
  type: MarkerType,
  id: string,
  anchor: string | undefined,
  payload: MarkerPayload,
  status: MarkerStatus = "open"
): string {
  const annotation: Annotation = {
    type,
    id,
    author: null,
    status,
    replies: [],
    payload,
    spliceByteOffset: 0,
    ...(anchor !== undefined ? { anchor } : {}),
  };
  const ser = serializeMarker(annotation);
  if (!ser.ok) throw new Error(ser.error);
  return ser.marker;
}

const QUESTION = marker("question", "q1", "I have not decided", { prompt: "When will you decide?" } as MarkerPayload);
const COMMENT = marker("comment", "c1", "the budget line", { text: "Source?" } as MarkerPayload);

const ORIGINAL = `# Plan\n\nOn pricing I have not decided yet.\n${QUESTION}\n\nSee the budget line below.\n${COMMENT}\n`;
// The agent's rewrite: the question's anchored phrase is gone, the comment's survives.
const REWRITTEN = `# Plan\n\nPricing is settled at $10.\n${QUESTION}\n\nSee the budget line below.\n${COMMENT}\n`;

describe("orphaned anchors (issue #453)", () => {
  it("names the open question whose anchored phrase a save deleted", () => {
    expect(findOrphanedMarkers("plan.md", ORIGINAL)).toEqual([]);
    expect(findOrphanedMarkers("plan.md", REWRITTEN)).toEqual([
      { markerId: "q1", type: "question", quote: "I have not decided" },
    ]);
  });

  it("stamps the same marker orphaned on read, and only that one", () => {
    const read = buildReadResult("plan.md", REWRITTEN, "v2");
    const byId = new Map(read.markers.map((m) => [m.id, m]));
    expect(byId.get("q1")?.orphaned).toBe(true);
    expect(byId.get("c1")?.orphaned).toBeUndefined();
    // degradedCount keeps its meaning — marker spans that failed to PARSE. The
    // question parsed fine; its staleness is the per-marker `orphaned` flag.
    expect(read.degradedCount).toBe(0);
    // The clean original has no stamp at all.
    expect(buildReadResult("plan.md", ORIGINAL, "v1").markers.every((m) => m.orphaned === undefined)).toBe(true);
  });

  it("leaves a RESOLVED thread and a quote-less marker alone", () => {
    const resolved = marker("comment", "c-done", "long gone words", { text: "done" } as MarkerPayload, "resolved");
    const docLevel = marker("comment", "c-doc", undefined, { text: "whole doc" } as MarkerPayload);
    const content = `Body text.\n${resolved}\n${docLevel}\n`;
    expect(findOrphanedMarkers("notes.md", content)).toEqual([]);
    const read = buildReadResult("notes.md", content, "v1");
    expect(read.markers.map((m) => m.orphaned)).toEqual([undefined, undefined]);
  });

  it("does not count the quote occurring only inside another marker's comment", () => {
    // The phrase survives only as the question's own `anchor` JSON — which is
    // inside an HTML comment, not prose.
    expect(REWRITTEN.includes("I have not decided")).toBe(true);
    expect(findOrphanedMarkers("plan.md", REWRITTEN).map((m) => m.markerId)).toEqual(["q1"]);
  });

  it("reports an open suggestion whose anchor was edited away", () => {
    const suggestion = marker("suggestion", "s1", "old wording", {
      op: "replace",
      replacement: "new wording",
    } as MarkerPayload);
    expect(findOrphanedMarkers("a.md", `Some old wording here.\n${suggestion}\n`)).toEqual([]);
    expect(findOrphanedMarkers("a.md", `Some other text here.\n${suggestion}\n`)).toEqual([
      { markerId: "s1", type: "suggestion", quote: "old wording" },
    ]);
  });

  it("saveOrphanedMarkersField is additive: absent on a clean save, a binary save, or a markerless format", () => {
    expect(saveOrphanedMarkersField("plan.md", { content: ORIGINAL })).toEqual({});
    expect(saveOrphanedMarkersField("plan.md", { content: REWRITTEN })).toEqual({
      orphanedMarkers: [{ markerId: "q1", type: "question", quote: "I have not decided" }],
    });
    expect(saveOrphanedMarkersField("deck.docx", { contentBase64: "AAAA" })).toEqual({});
    expect(saveOrphanedMarkersField("script.py", { content: `# ${QUESTION}\n` })).toEqual({});
  });

  it("saveOrphanedMarkersField leaves out markers the store re-anchored on this save (#1295)", () => {
    // The body still carries the old quote; the stored bytes moved the marker.
    expect(saveOrphanedMarkersField("plan.md", { content: REWRITTEN }, ["q1"])).toEqual({});
    expect(saveOrphanedMarkersField("plan.md", { content: REWRITTEN }, ["c1", "other"])).toEqual({
      orphanedMarkers: [{ markerId: "q1", type: "question", quote: "I have not decided" }],
    });
    expect(saveOrphanedMarkersField("plan.md", { content: REWRITTEN }, [])).toEqual({
      orphanedMarkers: [{ markerId: "q1", type: "question", quote: "I have not decided" }],
    });
  });
});
