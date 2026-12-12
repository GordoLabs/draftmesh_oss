/**
 * Table anchors bind to the cell they were written on (#1172 slice 1, spec
 * table-editing-and-row-anchors D3/D4).
 *
 * A marker on a table cell is placed on its own line after the whole table,
 * and every later resolution takes the quote's occurrence nearest at or before
 * the marker. So a quote that repeats in the table resolved to its LAST copy:
 * a comment or suggestion on the first `Yes` attached to the second, and
 * Accept edited the wrong requirement row with no warning. The table walk had
 * no equivalent of the paragraph walk's `quoteEndsBetween` guard.
 *
 * The fix refuses the create, and stales the read and Accept, of any quote
 * that occurs more than once in the table its marker follows.
 */
import { describe, expect, it } from "vitest";
import { AMBIGUOUS_TABLE_QUOTE_DETAIL, parseMarkers, serializeMarker, type Annotation } from "@draftmesh/contracts";

import { computeAddMarker, computeDecideSuggestion, planSpliceOffset } from "../../src/docs/marker-ops.js";
import { buildReadResult, findOrphanedMarkers } from "../../src/docs/read-result.js";
import { planSectionWrite } from "../../src/docs/section-write.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";

const STAMP: AuthorStamp = {
  marker: { author: "Raj", principalId: "01RAJ", principalKind: "user" },
  commitAuthor: { name: "Raj", email: "raj@e.local" },
  usedFallback: false,
};

const ROW_R1 = "| R1 | Export to PDF | Yes |";
const ROW_R2 = "| R2 | Offline sync  | No  |";
const ROW_R3 = "| R3 | SSO login     | Yes |";
const DOC = [
  "# Requirements",
  "",
  "Every row says Yes or No.",
  "",
  "| ID | Requirement   | Must |",
  "| -- | ------------- | ---- |",
  ROW_R1,
  ROW_R2,
  ROW_R3,
  "",
  "Notes follow.",
  "",
].join("\n");

const FIRST_YES = DOC.indexOf("Yes |", DOC.indexOf(ROW_R1));
const LAST_YES = DOC.indexOf("Yes |", DOC.indexOf(ROW_R3));

function body(type: "comment" | "suggestion", quote: string, hint: number, replacement = "No"): AddMarkerBody {
  return (
    type === "comment"
      ? { type, baseVersionId: "", anchor: { quote, spliceByteOffset: hint }, payload: { text: "Should this be a must?" } }
      : { type, baseVersionId: "", anchor: { quote, spliceByteOffset: hint }, payload: { op: "replace", replacement } }
  ) as AddMarkerBody;
}

function add(content: string, b: AddMarkerBody) {
  return computeAddMarker(content, b, STAMP, "requirements.md");
}

function addOk(content: string, b: AddMarkerBody) {
  const res = add(content, b);
  if (!res.ok) throw new Error(`computeAddMarker failed: ${JSON.stringify(res)}`);
  return res;
}

function suggestionEnvelope(id: string, quote: string, replacement: string): string {
  const annotation: Annotation = {
    type: "suggestion",
    id,
    author: "Caliper",
    principalId: "agent-1",
    principalKind: "agent",
    timestamp: "2026-10-22T00:00:00.000Z",
    anchor: quote,
    status: "open",
    replies: [],
    payload: { op: "replace", replacement },
    spliceByteOffset: 0,
  };
  const res = serializeMarker(annotation);
  if (!res.ok) throw new Error(res.error);
  return res.marker;
}

function commentEnvelope(id: string, quote: string): string {
  const annotation: Annotation = {
    type: "comment",
    id,
    author: "Kenji",
    principalId: "user-2",
    principalKind: "user",
    timestamp: "2026-10-22T00:00:00.000Z",
    anchor: quote,
    status: "open",
    replies: [],
    payload: { text: "Check this" },
    spliceByteOffset: 0,
  };
  const res = serializeMarker(annotation);
  if (!res.ok) throw new Error(res.error);
  return res.marker;
}

/** The document with a marker line spliced right after the table, as the create path places one. */
function withMarkerAfterTable(content: string, marker: string): string {
  const after = content.indexOf(ROW_R3) + ROW_R3.length + 1;
  return content.slice(0, after) + marker + "\n" + content.slice(after);
}

describe("create refuses a quote that repeats in the table", () => {
  it.each(["comment", "suggestion"] as const)("a %s on the first of two Yes cells is refused, not bound to the second", (type) => {
    const res = add(DOC, body(type, "Yes", FIRST_YES));
    expect(res).toEqual({ ok: false, code: "bad_request", detail: AMBIGUOUS_TABLE_QUOTE_DETAIL });
  });

  it.each(["comment", "suggestion"] as const)("a %s on the last copy is refused too, so read never stales a marker create allowed", (type) => {
    const res = add(DOC, body(type, "Yes", LAST_YES));
    expect(res).toEqual({ ok: false, code: "bad_request", detail: AMBIGUOUS_TABLE_QUOTE_DETAIL });
  });

  it("the detail names the fix", () => {
    expect(AMBIGUOUS_TABLE_QUOTE_DETAIL).toMatch(/whole row/);
  });

  it("planSpliceOffset reports the same verdict, so a validator cannot disagree with the splice", () => {
    const plan = planSpliceOffset(DOC, "Yes", FIRST_YES, "requirements.md", { withinOffset: FIRST_YES, markerType: "comment" });
    expect(plan.ambiguousTable).toBe(true);
    const unique = planSpliceOffset(DOC, ROW_R1, DOC.indexOf(ROW_R1), "requirements.md", { withinOffset: DOC.indexOf(ROW_R1) });
    expect(unique.ambiguousTable).toBeUndefined();
  });

  it("a copy inside a marker comment does not count", () => {
    const existing = withMarkerAfterTable(DOC.replace(ROW_R3, "| R3 | SSO login     | Maybe |"), commentEnvelope("c-old", "Yes"));
    const hint = existing.indexOf("Yes |");
    const res = addOk(existing, body("comment", "Yes", hint));
    expect(parseMarkers(res.newContent).annotations.map((a) => a.id)).toContain(res.marker.id);
  });

  it("a quote that repeats only in prose outside the table is not a table problem", () => {
    const doc = DOC.replace(ROW_R3, "| R3 | SSO login     | Maybe |");
    // "Yes" also occurs in the paragraph above the table, but once in the table.
    const added = addOk(doc, body("suggestion", "Yes", doc.indexOf("Yes |")));
    const decided = computeDecideSuggestion(added.newContent, added.marker.id, "accept", STAMP);
    expect(decided.ok && decided.newContent).toBe(doc.replace(ROW_R1, "| R1 | Export to PDF | No |"));
  });
});

describe("a quote unique in the table binds to the selected cell everywhere", () => {
  const quote = "Export to PDF";
  const hint = DOC.indexOf(quote);

  it("create places it after the table and read does not stale it", () => {
    const added = addOk(DOC, body("suggestion", quote, hint, "Export to PDF and DOCX"));
    const read = buildReadResult("requirements.md", added.newContent, "v1");
    const marker = read.markers.find((m) => m.id === added.marker.id);
    expect(marker?.orphaned).toBeUndefined();
  });

  it("Accept changes only that cell's bytes", () => {
    const added = addOk(DOC, body("suggestion", quote, hint, "Export to PDF and DOCX"));
    const decided = computeDecideSuggestion(added.newContent, added.marker.id, "accept", STAMP);
    expect(decided.ok && decided.newContent).toBe(DOC.replace(quote, "Export to PDF and DOCX"));
  });

  it("a whole row line is a unique quote even when its cells repeat", () => {
    const added = addOk(DOC, body("suggestion", ROW_R1, DOC.indexOf(ROW_R1), "| R1 | Export to PDF | No |"));
    const decided = computeDecideSuggestion(added.newContent, added.marker.id, "accept", STAMP);
    expect(decided.ok && decided.newContent).toBe(DOC.replace(ROW_R1, "| R1 | Export to PDF | No |"));
  });
});

describe("an existing suggestion whose quote repeats in the table is stale on read and Accept", () => {
  const marker = suggestionEnvelope("s-amb", "Yes", "No");
  const content = withMarkerAfterTable(DOC, marker);

  it("read stamps it orphaned", () => {
    const read = buildReadResult("requirements.md", content, "v1");
    expect(read.markers.find((m) => m.id === "s-amb")?.orphaned).toBe(true);
    expect(findOrphanedMarkers("requirements.md", content).map((m) => m.markerId)).toEqual(["s-amb"]);
  });

  it("Accept answers suggestion_orphaned and writes nothing", () => {
    expect(computeDecideSuggestion(content, "s-amb", "accept", STAMP)).toEqual({ ok: false, code: "suggestion_orphaned" });
  });

  it("Reject still works", () => {
    const decided = computeDecideSuggestion(content, "s-amb", "reject", STAMP);
    expect(decided.ok && decided.newContent).toBe(DOC);
  });

  it("goes stale when a later edit makes its quote repeat", () => {
    const doc = DOC.replace(ROW_R3, "| R3 | SSO login     | Maybe |");
    const added = addOk(doc, body("suggestion", "Yes", doc.indexOf("Yes |")));
    expect(buildReadResult("requirements.md", added.newContent, "v1").markers[0]?.orphaned).toBeUndefined();

    const edited = added.newContent.replace("| R3 | SSO login     | Maybe |", ROW_R3);
    expect(buildReadResult("requirements.md", edited, "v2").markers[0]?.orphaned).toBe(true);
    expect(computeDecideSuggestion(edited, added.marker.id, "accept", STAMP)).toEqual({ ok: false, code: "suggestion_orphaned" });
  });

  it("other marker lines between the table and the suggestion do not hide the table", () => {
    const stacked = withMarkerAfterTable(content, commentEnvelope("c-other", "Offline sync"));
    expect(buildReadResult("requirements.md", stacked, "v1").markers.find((m) => m.id === "s-amb")?.orphaned).toBe(true);
    expect(computeDecideSuggestion(stacked, "s-amb", "accept", STAMP)).toEqual({ ok: false, code: "suggestion_orphaned" });
  });

  it("an existing comment keeps its highlight: comments are not restamped", () => {
    const withComment = withMarkerAfterTable(DOC, commentEnvelope("c-amb", "Yes"));
    expect(buildReadResult("requirements.md", withComment, "v1").markers.find((m) => m.id === "c-amb")?.orphaned).toBeUndefined();
  });
});

describe("section-save marker carry agrees with create", () => {
  // The carry already requires a quote to occur once in the submitted section,
  // and a table never extends past its section, so the placement's
  // `ambiguousTable` verdict is a backstop here: the outcome is pinned either way.
  it("does not carry a marker whose quote repeats in the table", () => {
    const current = `# Doc\n\n## target\n\n${["| A | B |", "| - | - |", "| Yes | 1 |", "| Yes | 2 |"].join("\n")}\n${suggestionEnvelope("s-1", "Yes", "No")}\n\n## after\n\nTail.\n`;
    const submitted = `${["| A | B |", "| - | - |", "| Yes | 1 |", "| Yes | 3 |"].join("\n")}\n`;
    const res = planSectionWrite({ path: "doc.md", currentContent: current, baseContent: current, section: "target", content: submitted, append: false });
    expect(res).toEqual({ ok: false, code: "bad_request", detail: { reason: "marker_not_carried", markerIds: ["s-1"] } });
  });
});

describe("review round: what is and is not a table, and the copies counted", () => {
  it("a quote that runs into the last row's newline is counted, so read and Accept refuse it", () => {
    const content = withMarkerAfterTable(DOC, suggestionEnvelope("s-nl", "Yes |\n", "No |\n"));
    expect(buildReadResult("requirements.md", content, "v1").markers.find((m) => m.id === "s-nl")?.orphaned).toBe(true);
    expect(computeDecideSuggestion(content, "s-nl", "accept", STAMP)).toEqual({ ok: false, code: "suggestion_orphaned" });
    const last = DOC.indexOf("Yes |\n", DOC.indexOf(ROW_R3));
    expect(add(DOC, body("suggestion", "Yes |\n", last))).toMatchObject({ ok: false, code: "bad_request" });
  });

  it.each([
    ["prose with a pipe", "Run `retry || retry` to loop.\n\nTail.\n", "retry"],
    ["list items with pipes", "- use a | b\n- use a | c\n\nTail.\n", "use a"],
  ])("%s is not a table: the last copy is accepted, as before", (_name, doc, quote) => {
    const last = doc.lastIndexOf(quote);
    const added = addOk(doc, body("comment", quote, last));
    expect(buildReadResult("doc.md", added.newContent, "v1").markers[0]?.orphaned).toBeUndefined();
  });

  it("a heading with a pipe directly above a table is not one of its rows", () => {
    const doc = "## Pros | Cons\n| Pros | Cons |\n| ---- | ---- |\n| fast | big  |\n\nTail.\n";
    const hint = doc.indexOf("Pros", doc.indexOf("\n"));
    const added = addOk(doc, body("suggestion", "Pros", hint, "Upsides"));
    const decided = computeDecideSuggestion(added.newContent, added.marker.id, "accept", STAMP);
    expect(decided.ok && decided.newContent).toBe(doc.replace("| Pros | Cons |", "| Upsides | Cons |"));
  });
});

// #1172 Unit 6 (spec D9, invariant 13 Suggest half): a row insert or delete
// as a suggestion. Insert anchors on the row line (or, below the header, on
// the delimiter row) and inserts `EOL + new row` after it; delete removes
// `EOL + row line`, the preceding line's EOL with it, so the line vanishes
// cleanly even when it is the table's last.
describe("row suggestions: insert below and delete, through create and Accept", () => {
  const ROWS = ["| Name  | Answer |", "| ----- | ------ |", "| Raj   | Yes    |", "| Kenji | Maybe  |", "| Ana   | No     |"];
  const tableDoc = (eol: string, rows: string[] = ROWS): string => ["# Poll", "", ...rows, "", "Tail."].join(eol) + eol;
  const decide = (content: string, b: AddMarkerBody): string => {
    const added = addOk(content, b);
    expect(buildReadResult("poll.md", added.newContent, "v1").markers.find((m) => m.id === added.marker.id)?.orphaned).toBeUndefined();
    const decided = computeDecideSuggestion(added.newContent, added.marker.id, "accept", STAMP);
    if (!decided.ok) throw new Error(`accept failed: ${JSON.stringify(decided)}`);
    return decided.newContent;
  };
  const suggestion = (quote: string, hint: number, payload: { op: "delete" } | { op: "insert"; replacement: string }): AddMarkerBody =>
    ({ type: "suggestion", baseVersionId: "", anchor: { quote, spliceByteOffset: hint }, payload }) as AddMarkerBody;

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("delete of the last row (%s) removes exactly its line", (_name, eol) => {
    const doc = tableDoc(eol);
    const quote = `${eol}| Ana   | No     |`;
    expect(decide(doc, suggestion(quote, doc.indexOf(quote), { op: "delete" }))).toBe(tableDoc(eol, ROWS.slice(0, 4)));
  });

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("delete of a middle row (%s) removes exactly its line", (_name, eol) => {
    const doc = tableDoc(eol);
    const quote = `${eol}| Kenji | Maybe  |`;
    expect(decide(doc, suggestion(quote, doc.indexOf(quote), { op: "delete" }))).toBe(tableDoc(eol, [...ROWS.slice(0, 3), ROWS[4]!]));
  });

  it("delete of the first body row takes the delimiter row's EOL, never the delimiter", () => {
    const doc = tableDoc("\n");
    const quote = "\n| Raj   | Yes    |";
    expect(decide(doc, suggestion(quote, doc.indexOf(quote), { op: "delete" }))).toBe(tableDoc("\n", [...ROWS.slice(0, 2), ...ROWS.slice(3)]));
  });

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("insert below a body row (%s) adds exactly the new line", (_name, eol) => {
    const doc = tableDoc(eol);
    const quote = "| Kenji | Maybe  |";
    const out = decide(doc, suggestion(quote, doc.indexOf(quote), { op: "insert", replacement: `${eol}| Bob | Maybe |` }));
    expect(out).toBe(tableDoc(eol, [...ROWS.slice(0, 4), "| Bob | Maybe |", ROWS[4]!]));
  });

  it("insert below the last row lands before the blank line after the table", () => {
    const doc = tableDoc("\n");
    const quote = "| Ana   | No     |";
    const out = decide(doc, suggestion(quote, doc.indexOf(quote), { op: "insert", replacement: "\n| Bob | Maybe |" }));
    expect(out).toBe(tableDoc("\n", [...ROWS, "| Bob | Maybe |"]));
  });

  it("insert below the header anchors on the delimiter row, so the new row is the first body row", () => {
    const doc = tableDoc("\n");
    const quote = "| ----- | ------ |";
    const out = decide(doc, suggestion(quote, doc.indexOf(quote), { op: "insert", replacement: "\n| Bob | Maybe |" }));
    expect(out).toBe(tableDoc("\n", [...ROWS.slice(0, 2), "| Bob | Maybe |", ...ROWS.slice(2)]));
  });

  it("both shapes on a row that repeats in the table are refused on create with the D4 detail", () => {
    const rows = [...ROWS, "| Raj   | Yes    |"];
    const doc = tableDoc("\n", rows);
    const line = "| Raj   | Yes    |";
    const refused = { ok: false, code: "bad_request", detail: AMBIGUOUS_TABLE_QUOTE_DETAIL };
    expect(add(doc, suggestion(`\n${line}`, doc.indexOf(`\n${line}`), { op: "delete" }))).toEqual(refused);
    expect(add(doc, suggestion(line, doc.indexOf(line), { op: "insert", replacement: "\n| Bob | Maybe |" }))).toEqual(refused);
  });
});

// #1295 (spec D14): Accept of a cell suggestion rewrites its row line. A
// comment anchored on that whole row line follows the row on the same write;
// a row-line SUGGESTION on it stays orphaned (its payload was written against
// the old bytes).
describe("Accept of a cell suggestion and the row-line markers on its row", () => {
  const ROWS = [
    "| Feature | Value | Owner | Status |",
    "| --- | --- | --- | --- |",
    "| Boss wall at port | 2.60 mm | | **TBD** |",
    "| Boss wall at lid | 2.60 mm | | **TBD** |",
  ];
  const ROW = ROWS[2]!;
  const ACCEPTED_ROW = "| Boss wall at port boss | 2.60 mm | | **TBD** |";
  const doc = ["# Enclosure", "", ...ROWS, "", "Tail.", ""].join("\n");
  const cellSuggestion = (content: string) =>
    addOk(content, body("suggestion", "Boss wall at port", content.indexOf("Boss wall at port"), "Boss wall at port boss"));

  it("moves a row-line comment to the accepted row, and the suggestion is gone", () => {
    const commented = addOk(doc, body("comment", ROW, doc.indexOf(ROW)));
    const suggested = cellSuggestion(commented.newContent);
    const decided = computeDecideSuggestion(suggested.newContent, suggested.marker.id, "accept", STAMP);
    if (!decided.ok) throw new Error(JSON.stringify(decided));
    expect(decided.reanchoredMarkers).toEqual([{ markerId: commented.marker.id, type: "comment", from: ROW, to: ACCEPTED_ROW }]);
    const read = buildReadResult("enclosure.md", decided.newContent, "v3");
    expect(read.markers.map((m) => m.id)).toEqual([commented.marker.id]);
    expect(read.markers[0]?.anchor).toBe(ACCEPTED_ROW);
    expect(read.markers[0]?.orphaned).toBeUndefined();
    expect(read.markers[0]?.author).toBe(commented.marker.author);
    expect(decided.newContent).toContain(ACCEPTED_ROW);
  });

  it("leaves a row-line suggestion on that row orphaned, its bytes untouched", () => {
    const rowSuggestion = addOk(doc, body("suggestion", ROW, doc.indexOf(ROW), "| Boss wall at port | 2.80 mm | | **TBD** |"));
    const suggested = cellSuggestion(rowSuggestion.newContent);
    const decided = computeDecideSuggestion(suggested.newContent, suggested.marker.id, "accept", STAMP);
    if (!decided.ok) throw new Error(JSON.stringify(decided));
    expect(decided.reanchoredMarkers).toBeUndefined();
    const envelope = suggested.newContent.match(/<!-- @draftmesh\{"type":"suggestion","id":"[^"]+"[^\n]*?-->/g)!;
    const rowEnvelope = envelope.find((e) => e.includes(rowSuggestion.marker.id))!;
    expect(decided.newContent).toContain(rowEnvelope);
    const read = buildReadResult("enclosure.md", decided.newContent, "v3");
    expect(read.markers.find((m) => m.id === rowSuggestion.marker.id)?.orphaned).toBe(true);
  });

  it("Reject reports nothing moved", () => {
    const commented = addOk(doc, body("comment", ROW, doc.indexOf(ROW)));
    const suggested = cellSuggestion(commented.newContent);
    const decided = computeDecideSuggestion(suggested.newContent, suggested.marker.id, "reject", STAMP);
    expect(decided.ok && decided.newContent).toBe(commented.newContent);
    expect(decided.ok && decided.reanchoredMarkers).toBeUndefined();
  });
});
