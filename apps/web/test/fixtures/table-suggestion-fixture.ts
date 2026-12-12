// #1172 Unit 3: one agent suggestion on a table cell, written by the daemon's
// own create path so the marker sits where a real one does (after the whole
// table) and every surface test draws the same bytes.

import { parseMarkers, type Annotation } from "@draftmesh/contracts";
import { computeAddMarker } from "@draftmesh/engine/docs/marker-ops";

export const TABLE_DOC = [
  "# Requirements",
  "",
  "| ID | Requirement | Status |",
  "| --- | --- | --- |",
  "| R1 | Export keeps the signed record | Yes |",
  "| R2 | Guest links expire | No |",
  "",
].join("\n");

export const TABLE_REASON = "Matches [the retention policy](https://example.com/policy).";

export function tableSuggestionFixture(id = "s-table"): { content: string; marker: Annotation } {
  const quote = "Guest links expire";
  const added = computeAddMarker(
    TABLE_DOC,
    {
      type: "suggestion",
      baseVersionId: "v1",
      anchor: { quote, spliceByteOffset: TABLE_DOC.indexOf(quote) + quote.length },
      payload: { op: "replace", replacement: "Guest links expire after 30 days", text: TABLE_REASON },
    },
    {
      marker: { author: "Aria", principalId: "01ARIA", principalKind: "agent" },
      commitAuthor: { name: "Aria", email: "aria@example.test" },
      usedFallback: false,
    },
    "specs/r.md"
  );
  if (!added.ok) throw new Error(`computeAddMarker refused the fixture: ${added.code}`);
  // The create path mints a random id; pin it so a surface can address it.
  const content = added.newContent.split(added.marker.id).join(id);
  const marker = parseMarkers(content).annotations.find((m) => m.id === id);
  if (marker === undefined) throw new Error("the fixture marker did not parse");
  return { content, marker: { ...marker, timestamp: "2026-10-24T10:00:00.000Z" } };
}
