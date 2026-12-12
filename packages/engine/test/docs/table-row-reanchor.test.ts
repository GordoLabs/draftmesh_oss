/**
 * A row-line comment follows a one-cell change (issue #1295, spec
 * table-editing-and-row-anchors D14, invariant 14).
 *
 * A comment on a table cell whose text repeats is anchored on the whole row
 * line. Editing another cell of that row rewrote the line, so the quote no
 * longer occurred and the read stamped the comment orphaned, although its own
 * bytes were never touched. `reanchorTableRowMarkers` moves the anchor on the
 * write that moved the row, when the move is provable, and returns every other
 * input byte-identical.
 */
import { describe, expect, it } from "vitest";
import { parseMarkers, serializeMarker, type Annotation, type MarkerPayload, type MarkerType } from "@draftmesh/contracts";

import { computeAddMarker } from "../../src/docs/marker-ops.js";
import { buildReadResult, findOrphanedMarkers } from "../../src/docs/read-result.js";
import { reanchorTableRowMarkers } from "../../src/docs/table-row-reanchor.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";

const PATH = "enclosure.md";

const STAMP: AuthorStamp = {
  marker: { author: "Grace", principalId: "01GRACE", principalKind: "user" },
  commitAuthor: { name: "Grace", email: "grace@e.local" },
  usedFallback: false,
};

const HEADER = "| Feature | Value | Owner | Status |";
const DELIM = "| --- | --- | --- | --- |";
const ROW1 = "| Boss wall at port | 2.60 mm | | **TBD** |";
const ROW2 = "| Boss wall at lid | 2.60 mm | | **TBD** |";
const ROW1_EDITED = "| Boss wall at port | 2.68 mm | | **TBD** |";
const ROW1_EDITED_AGAIN = "| Boss wall at port | 2.68 mm | Kenji | **TBD** |";
const ROWS = [HEADER, DELIM, ROW1, ROW2];
const EDITED = [HEADER, DELIM, ROW1_EDITED, ROW2];

function doc(rows: readonly string[], markers: readonly string[] = [], eol = "\n"): string {
  return ["# Enclosure", "", "Wall thickness by feature.", "", ...rows, ...markers, "", "Tail."].join(eol) + eol;
}

function annotation(type: MarkerType, id: string, anchor: string | undefined, extra: Partial<Annotation> = {}): Annotation {
  const payloads: Record<string, MarkerPayload> = {
    comment: { text: "Compliance hold: do not change without Grace" } as MarkerPayload,
    question: { prompt: "Is 2.60 the floor?" } as MarkerPayload,
    suggestion: { op: "replace", replacement: "| Boss wall at port | 2.80 mm | | **TBD** |" } as MarkerPayload,
    approval: { decision: "approved", contentHash: "a".repeat(64) } as MarkerPayload,
  };
  return {
    type,
    id,
    author: "Grace",
    principalId: "01GRACE",
    principalKind: "user",
    timestamp: "2026-10-25T09:00:00.000Z",
    status: "open",
    replies: [
      {
        id: "r-1",
        author: "Hugo",
        principalId: "01HUGO",
        principalKind: "user",
        timestamp: "2026-10-25T09:05:00.000Z",
        text: "Agreed, keep it",
      },
    ],
    payload: payloads[type]!,
    spliceByteOffset: 0,
    ...(anchor !== undefined ? { anchor } : {}),
    ...extra,
  };
}

function envelope(a: Annotation): string {
  const res = serializeMarker(a);
  if (!res.ok) throw new Error(res.error);
  return res.marker;
}

const C1 = annotation("comment", "c-hold", ROW1);
const C1_ENV = envelope(C1);
const C1_MOVED_ENV = envelope({ ...C1, anchor: ROW1_EDITED });

function expectUnchanged(stored: string, incoming: string): void {
  const res = reanchorTableRowMarkers(stored, incoming);
  expect(res.content).toBe(incoming);
  expect(res.reanchored).toEqual([]);
}

describe("a one-cell change moves the row-line comment", () => {
  const stored = doc(ROWS, [C1_ENV]);
  const incoming = doc(EDITED, [C1_ENV]);

  it("rewrites only the anchor, so the comment resolves to the new row", () => {
    expect(findOrphanedMarkers(PATH, incoming).map((m) => m.markerId)).toEqual(["c-hold"]);
    const res = reanchorTableRowMarkers(stored, incoming);
    expect(res.content).toBe(doc(EDITED, [C1_MOVED_ENV]));
    expect(findOrphanedMarkers(PATH, res.content)).toEqual([]);
    const marker = buildReadResult(PATH, res.content, "v2").markers.find((m) => m.id === "c-hold");
    expect(marker?.orphaned).toBeUndefined();
    expect(marker?.anchor).toBe(ROW1_EDITED);
  });

  it("keeps the envelope's stamp, payload and replies exactly", () => {
    const res = reanchorTableRowMarkers(stored, incoming);
    const moved = parseMarkers(res.content).annotations[0]!;
    const { anchor: _a, spliceByteOffset: _s, ...rest } = moved;
    const { anchor: _a0, spliceByteOffset: _s0, ...original } = C1;
    expect(rest).toEqual(original);
    // Every byte outside the envelope is the incoming byte.
    const at = incoming.indexOf(C1_ENV);
    expect(res.content.slice(0, at)).toBe(incoming.slice(0, at));
    expect(res.content.slice(at + C1_MOVED_ENV.length)).toBe(incoming.slice(at + C1_ENV.length));
    // The stamp and replies serialize to the same bytes; only the anchor value differs.
    expect(res.content.slice(at, at + C1_MOVED_ENV.length).replace(JSON.stringify(ROW1_EDITED), "")).toBe(
      C1_ENV.replace(JSON.stringify(ROW1), ""),
    );
  });

  it("lists the moved marker with from and to", () => {
    expect(reanchorTableRowMarkers(stored, incoming).reanchored).toEqual([
      { markerId: "c-hold", type: "comment", from: ROW1, to: ROW1_EDITED },
    ]);
  });

  it("moves a question the same way", () => {
    const q = annotation("question", "q-floor", ROW1);
    const res = reanchorTableRowMarkers(doc(ROWS, [envelope(q)]), doc(EDITED, [envelope(q)]));
    expect(res.content).toBe(doc(EDITED, [envelope({ ...q, anchor: ROW1_EDITED })]));
    expect(res.reanchored).toEqual([{ markerId: "q-floor", type: "question", from: ROW1, to: ROW1_EDITED }]);
  });

  it("moves a comment placed by computeAddMarker on a repeating cell's row", () => {
    const plain = doc(ROWS);
    const body = {
      type: "comment",
      baseVersionId: "",
      anchor: { quote: ROW1, spliceByteOffset: plain.indexOf(ROW1) },
      payload: { text: "Hold" },
    } as AddMarkerBody;
    const added = computeAddMarker(plain, body, STAMP, PATH);
    if (!added.ok) throw new Error(JSON.stringify(added));
    const edited = added.newContent.replace(ROW1, ROW1_EDITED);
    const res = reanchorTableRowMarkers(added.newContent, edited);
    expect(res.reanchored).toEqual([{ markerId: added.marker.id, type: "comment", from: ROW1, to: ROW1_EDITED }]);
    expect(buildReadResult(PATH, res.content, "v2").markers[0]?.orphaned).toBeUndefined();
  });
});

describe("anything the rule cannot prove is returned byte-identical", () => {
  const ROW2_EDITED = "| Boss wall at lid | 2.68 mm | | **TBD** |";
  const ROW3 = "| Rib at port | 1.20 mm | | **TBD** |";

  it.each([
    ["a two-row change", [HEADER, DELIM, ROW1_EDITED, ROW2_EDITED]],
    ["a row delete", [HEADER, DELIM, ROW2]],
    ["a row insert", [HEADER, DELIM, ROW1_EDITED, ROW2, ROW3]],
    ["a new row that repeats another row", [HEADER, DELIM, ROW2, ROW2]],
  ])("%s", (_name, rows) => {
    expectUnchanged(doc(ROWS, [C1_ENV]), doc(rows, [C1_ENV]));
  });

  // F1 (#1295 fix round): the one differing line must still be the marker's
  // row with a cell edited, not an unrelated row that took its place.
  it.each([
    ["the last row deleted and a blank row inserted in one save", "|  |  |  |  |"],
    ["the row replaced by an unrelated row", "| Gasket | 1.0 mm | Kenji | Done |"],
    ["a row with a different number of cells", "| Boss wall at lid | 2.60 mm | **TBD** |"],
    // Narrow round (#1295): a replacement that merely shares a categorical
    // cell (Status = TBD) is not the same row.
    ["an unrelated row sharing only the Status cell", "| Gasket groove | 1.00 mm | Kenji | **TBD** |"],
    // The first cell names the row: a row whose name changed along with
    // another cell is not provably the same row.
    ["the row's name and another cell both changed", "| Lid wall | 2.60 mm | Kenji | **TBD** |"],
  ])("%s under a comment on that row", (_name, replacement) => {
    const onLid = envelope(annotation("comment", "c-lid", ROW2));
    expectUnchanged(doc(ROWS, [onLid]), doc([HEADER, DELIM, ROW1, replacement], [onLid]));
  });

  // Narrow round 2 (#1295): the empty-cell guard holds on the one-cell path
  // too, and a repeated first-cell label names no row.
  it("a sparse row replaced by a blank row stays orphaned (empty cells prove nothing)", () => {
    const sparse = ["| Who | A | B |", "| --- | --- | --- |", "| Alice | | |", "| Bob | x | y |"];
    const onAlice = envelope(annotation("comment", "c-alice", "| Alice | | |"));
    expectUnchanged(doc(sparse, [onAlice]), doc(["| Who | A | B |", "| --- | --- | --- |", "|  |  |  |", "| Bob | x | y |"], [onAlice]));
  });

  it("a repeated first-cell label does not make a replacement row the same row", () => {
    const grouped = ["| Group | Part | Wall | Status |", "| --- | --- | --- | --- |", "| — | port | 2.6 | TBD |", "| — | lid | 2.6 | Done |"];
    const onPort = envelope(annotation("comment", "c-port", "| — | port | 2.6 | TBD |"));
    expectUnchanged(
      doc(grouped, [onPort]),
      doc(["| Group | Part | Wall | Status |", "| --- | --- | --- | --- |", "| — | hinge | 3.0 | TBD |", "| — | lid | 2.6 | Done |"], [onPort])
    );
  });

  it("a row whose first cell alone was edited still moves (one differing cell)", () => {
    const renamed = "| Boss wall at the port | 2.60 mm | | **TBD** |";
    const res = reanchorTableRowMarkers(doc(ROWS, [C1_ENV]), doc([HEADER, DELIM, renamed, ROW2], [C1_ENV]));
    expect(res.reanchored).toEqual([{ markerId: "c-hold", type: "comment", from: ROW1, to: renamed }]);
  });

  it("a row with two cells edited, its name and half its cells kept, still moves", () => {
    const twoCells = "| Boss wall at port | 2.68 mm | Kenji | **TBD** |";
    const res = reanchorTableRowMarkers(doc(ROWS, [C1_ENV]), doc([HEADER, DELIM, twoCells, ROW2], [C1_ENV]));
    expect(res.reanchored).toEqual([{ markerId: "c-hold", type: "comment", from: ROW1, to: twoCells }]);
  });

  it("a delimiter-row change under a comment on the delimiter row", () => {
    const onDelim = envelope(annotation("comment", "c-delim", DELIM));
    expectUnchanged(doc(ROWS, [onDelim]), doc([HEADER, "| :-- | --- | --- | --- |", ROW1, ROW2], [onDelim]));
  });

  it("a change in a different table of the same document", () => {
    const other = ["| Part | Qty |", "| --- | --- |", "| Screw | 4 |"];
    const build = (rowsA: readonly string[], rowsB: readonly string[]): string =>
      [...rowsB, "", "Between.", "", ...rowsA, C1_ENV, "", "Tail."].join("\n") + "\n";
    // The comment's own table is unchanged: the quote still occurs, nothing to do.
    expectUnchanged(build(ROWS, other), build(ROWS, ["| Part | Qty |", "| --- | --- |", "| Screw | 6 |"]));
    // A comment whose quote was a row of the OTHER table follows the unchanged one: it stays orphaned.
    const stray = envelope(annotation("comment", "c-stray", "| Screw | 4 |"));
    const build2 = (rowsB: readonly string[]): string =>
      [...rowsB, "", "Between.", "", ...ROWS, stray, "", "Tail."].join("\n") + "\n";
    expectUnchanged(build2(other), build2(["| Part | Qty |", "| --- | --- |", "| Screw | 6 |"]));
  });

  it("a quote that still occurs", () => {
    const onRow2 = envelope(annotation("comment", "c-lid", ROW2));
    expectUnchanged(doc(ROWS, [onRow2]), doc(EDITED, [onRow2]));
  });

  it("a quote with no pipe", () => {
    const onCell = envelope(annotation("comment", "c-cell", "Boss wall at port"));
    expectUnchanged(doc(ROWS, [onCell]), doc([HEADER, DELIM, "| Boss wall at bay | 2.60 mm | | **TBD** |", ROW2], [onCell]));
  });

  it("a quote whose only pipe is escaped", () => {
    const rows = [HEADER, DELIM, "| Seal | a \\| b | | **TBD** |", ROW2];
    const onCell = envelope(annotation("comment", "c-esc", "a \\| b"));
    expectUnchanged(doc(rows, [onCell]), doc([HEADER, DELIM, "| Seal | a \\| c | | **TBD** |", ROW2], [onCell]));
  });

  it.each([
    ["a suggestion", annotation("suggestion", "s-row", ROW1)],
    ["an approval", annotation("approval", "a-row", ROW1, { replies: [] })],
    ["a resolved comment", annotation("comment", "c-done", ROW1, { status: "resolved" })],
  ])("%s on the row", (_name, a) => {
    const env = envelope(a);
    expect(parseMarkers(env).annotations[0]).toMatchObject({ type: a.type, status: a.status, anchor: ROW1 });
    expectUnchanged(doc(ROWS, [env]), doc(EDITED, [env]));
  });

  it("a legacy or md-redline marker, even one carrying an id", () => {
    const mdredline = `<!-- @comment{"id":"c-old","text":"hold","anchor":${JSON.stringify(ROW1)}} -->`;
    const mdredlineNoId = `<!-- @comment{"text":"hold","anchor":${JSON.stringify(ROW1)}} -->`;
    for (const env of [mdredline, mdredlineNoId]) {
      expect(parseMarkers(env).annotations[0]?.anchor).toBe(ROW1);
      expectUnchanged(doc(ROWS, [env]), doc(EDITED, [env]));
    }
  });

  it("an incoming envelope the stored document does not hold", () => {
    expectUnchanged(doc(ROWS), doc(EDITED, [C1_ENV]));
  });

  it("a stored marker of another type under the same id", () => {
    const asSuggestion = envelope(annotation("suggestion", "c-hold", ROW1));
    expectUnchanged(doc(ROWS, [asSuggestion]), doc(EDITED, [C1_ENV]));
  });

  it("an id that occurs twice", () => {
    expectUnchanged(doc(ROWS, [C1_ENV, C1_ENV]), doc(EDITED, [C1_ENV, C1_ENV]));
  });

  it("a marker that does not directly follow the table", () => {
    const build = (rows: readonly string[]): string =>
      ["# Enclosure", "", ...rows, "", "A paragraph.", C1_ENV, ""].join("\n");
    expectUnchanged(build(ROWS), build(EDITED));
  });

  it("a new row line that holds a marker comment", () => {
    const inline = envelope(annotation("comment", "c-inline", "2.68 mm"));
    expectUnchanged(doc(ROWS, [C1_ENV]), doc([HEADER, DELIM, `| Boss wall at port | 2.68 mm ${inline} | | **TBD** |`, ROW2], [C1_ENV]));
  });
});

describe("re-sending an envelope the host already moved converges", () => {
  it("rows equal: the old anchor in the incoming envelope takes the stored anchor", () => {
    const stored = doc(EDITED, [C1_MOVED_ENV]);
    const res = reanchorTableRowMarkers(stored, doc(EDITED, [C1_ENV]));
    expect(res.content).toBe(stored);
    expect(res.reanchored).toEqual([{ markerId: "c-hold", type: "comment", from: ROW1, to: ROW1_EDITED }]);
  });

  it("the moved row edited again: the stored anchor's row is the one that changed", () => {
    const stored = doc(EDITED, [C1_MOVED_ENV]);
    const res = reanchorTableRowMarkers(stored, doc([HEADER, DELIM, ROW1_EDITED_AGAIN, ROW2], [C1_ENV]));
    expect(res.content).toBe(doc([HEADER, DELIM, ROW1_EDITED_AGAIN, ROW2], [envelope({ ...C1, anchor: ROW1_EDITED_AGAIN })]));
    expect(res.reanchored).toEqual([{ markerId: "c-hold", type: "comment", from: ROW1, to: ROW1_EDITED_AGAIN }]);
  });

  // F2/F3 (#1295 fix round): a stale envelope re-sent with an edit to a
  // DIFFERENT row (or a row added or removed) must not write the old quote
  // back over the anchor the host already moved.
  it.each([
    ["another row of the table edited", [HEADER, DELIM, ROW1_EDITED, "| Boss wall at lid | 2.68 mm | | **TBD** |"]],
    ["a row added", [HEADER, DELIM, ROW1_EDITED, ROW2, "| Rib at port | 1.20 mm | | **TBD** |"]],
    ["another row removed", [HEADER, DELIM, ROW1_EDITED]],
  ])("rows otherwise changed (%s): the old anchor still takes the stored anchor", (_name, rows) => {
    const stored = doc(EDITED, [C1_MOVED_ENV]);
    const res = reanchorTableRowMarkers(stored, doc(rows, [C1_ENV]));
    expect(res.content).toBe(doc(rows, [C1_MOVED_ENV]));
    expect(res.reanchored).toEqual([{ markerId: "c-hold", type: "comment", from: ROW1, to: ROW1_EDITED }]);
    expect(findOrphanedMarkers(PATH, res.content)).toEqual([]);
  });

  it("the stored anchor's row gone from the incoming table: nothing to converge to", () => {
    const stored = doc(EDITED, [C1_MOVED_ENV]);
    expectUnchanged(stored, doc([HEADER, DELIM, ROW2], [C1_ENV]));
  });

  it("an identical re-send is a no-op", () => {
    const stored = doc(EDITED, [C1_MOVED_ENV]);
    expectUnchanged(stored, stored);
  });
});

describe("line endings, escaped pipes and neighbours", () => {
  it("a CRLF document moves the comment and keeps every CRLF", () => {
    const res = reanchorTableRowMarkers(doc(ROWS, [C1_ENV], "\r\n"), doc(EDITED, [C1_ENV], "\r\n"));
    expect(res.content).toBe(doc(EDITED, [C1_MOVED_ENV], "\r\n"));
    expect(res.reanchored.map((m) => m.to)).toEqual([ROW1_EDITED]);
    expect(findOrphanedMarkers(PATH, res.content)).toEqual([]);
  });

  it("a row whose cell holds an escaped pipe moves as one row", () => {
    const row = "| Seal | a \\| b | | **TBD** |";
    const edited = "| Seal | a \\| b | Ana | **TBD** |";
    const twin = "| Seal2 | a \\| b | | **TBD** |";
    const c = annotation("comment", "c-seal", row);
    const res = reanchorTableRowMarkers(doc([HEADER, DELIM, row, twin], [envelope(c)]), doc([HEADER, DELIM, edited, twin], [envelope(c)]));
    expect(res.content).toBe(doc([HEADER, DELIM, edited, twin], [envelope({ ...c, anchor: edited })]));
  });

  it("two row-line comments on two rows: only the changed row's comment moves", () => {
    const c2 = envelope(annotation("comment", "c-lid", ROW2));
    const res = reanchorTableRowMarkers(doc(ROWS, [C1_ENV, c2]), doc(EDITED, [C1_ENV, c2]));
    expect(res.content).toBe(doc(EDITED, [C1_MOVED_ENV, c2]));
    expect(res.reanchored.map((m) => m.markerId)).toEqual(["c-hold"]);
  });

  it("both rows' comments move when each is the only change in its own table", () => {
    const tableB = ["| A | B |", "| --- | --- |", "| x | 1 |", "| x | 2 |"];
    const cB = annotation("comment", "c-b", "| x | 1 |");
    const build = (a: readonly string[], b: readonly string[], envs: [string, string]): string =>
      [...a, envs[0], "", ...b, envs[1], ""].join("\n");
    const tableBEdited = ["| A | B |", "| --- | --- |", "| y | 1 |", "| x | 2 |"];
    const res = reanchorTableRowMarkers(build(ROWS, tableB, [C1_ENV, envelope(cB)]), build(EDITED, tableBEdited, [C1_ENV, envelope(cB)]));
    expect(res.content).toBe(build(EDITED, tableBEdited, [C1_MOVED_ENV, envelope({ ...cB, anchor: "| y | 1 |" })]));
    expect(res.reanchored.map((m) => m.markerId)).toEqual(["c-hold", "c-b"]);
  });

  it("a stacked comment and suggestion on the same row: the comment moves, the suggestion does not", () => {
    const s = envelope(annotation("suggestion", "s-row", ROW1));
    const res = reanchorTableRowMarkers(doc(ROWS, [s, C1_ENV]), doc(EDITED, [s, C1_ENV]));
    expect(res.content).toBe(doc(EDITED, [s, C1_MOVED_ENV]));
    expect(res.reanchored.map((m) => m.markerId)).toEqual(["c-hold"]);
    const read = buildReadResult(PATH, res.content, "v2");
    expect(read.markers.find((m) => m.id === "s-row")?.orphaned).toBe(true);
    expect(read.markers.find((m) => m.id === "c-hold")?.orphaned).toBeUndefined();
  });
});

// Invariant 14, engine half: over seeded tables with duplicate values, a
// row-line comment placed by computeAddMarker on a random row, and a random
// one-cell rewrite of that row, either resolve to the rewritten row or (when
// the new row repeats) stay orphaned with the input returned as given.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("seeded property: a one-cell rewrite of a commented row", () => {
  // Oracle: moves iff the new row is unique in the table AND some non-empty cell was kept.
  const POOL = ["A", "B", "2.60 mm", "2.68 mm", "**TBD**", "Yes", "No", ""];
  const line = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;

  it("resolves to the rewritten row, or stays orphaned when it repeats — nothing else", () => {
    const rand = mulberry32(0x1295);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    let cases = 0;
    let moved = 0;
    let stayed = 0;
    for (let attempt = 0; attempt < 2000 && cases < 200; attempt++) {
      const cols = 2 + Math.floor(rand() * 3);
      const bodyCount = 2 + Math.floor(rand() * 4);
      const eol = rand() < 0.25 ? "\r\n" : "\n";
      const body = Array.from({ length: bodyCount }, () => Array.from({ length: cols }, () => pick(POOL)));
      const header = line(Array.from({ length: cols }, (_, i) => `H${i}`));
      const delim = line(Array.from({ length: cols }, () => "---"));
      const rows = [header, delim, ...body.map(line)];
      const plain = ["# T", "", ...rows, "", "Tail."].join(eol) + eol;
      const r = Math.floor(rand() * bodyCount);
      const oldRow = rows[r + 2]!;
      let rowStart = plain.indexOf(`${header}${eol}`);
      for (let k = 0; k < r + 2; k++) rowStart = plain.indexOf(eol, rowStart) + eol.length;
      const added = computeAddMarker(
        plain,
        { type: "comment", baseVersionId: "", anchor: { quote: oldRow, spliceByteOffset: rowStart }, payload: { text: "Hold" } } as AddMarkerBody,
        STAMP,
        PATH,
      );
      if (!added.ok) continue; // the row line repeats: create refuses it
      cases += 1;
      const stored = added.newContent;
      expect(stored.slice(rowStart, rowStart + oldRow.length)).toBe(oldRow);

      const c = Math.floor(rand() * cols);
      const others = POOL.filter((v) => v !== body[r]![c]);
      const cells = [...body[r]!];
      cells[c] = pick(others);
      const newRow = line(cells);
      const incoming = stored.slice(0, rowStart) + newRow + stored.slice(rowStart + oldRow.length);
      const newRows = [header, delim, ...body.map((b, k) => (k === r ? newRow : line(b)))];

      const res = reanchorTableRowMarkers(stored, incoming);
      const read = buildReadResult(PATH, res.content, "v2");
      const marker = read.markers.find((m) => m.id === added.marker.id)!;
      const unique = newRows.filter((x) => x === newRow).length === 1;
      // The rule's own guard: a row whose only unchanged cells are empty could
      // be a freshly inserted blank row, so it stays put (narrow round 2).
      const keptNonEmpty = body[r]!.some((v, i) => i !== c && v !== "");
      if (unique && keptNonEmpty) {
        moved += 1;
        expect(res.reanchored, `attempt ${attempt}`).toEqual([{ markerId: added.marker.id, type: "comment", from: oldRow, to: newRow }]);
        expect(marker.orphaned, `attempt ${attempt}`).toBeUndefined();
        expect(marker.anchor).toBe(newRow);
        expect(marker.author).toBe(added.marker.author);
        expect(marker.principalId).toBe(added.marker.principalId);
        expect(marker.principalKind).toBe(added.marker.principalKind);
        expect(marker.timestamp).toBe(added.marker.timestamp);
        expect(marker.payload).toEqual(added.marker.payload);
        const at = incoming.indexOf("<!--");
        expect(res.content.slice(0, at)).toBe(incoming.slice(0, at));
        expect(res.content.slice(res.content.indexOf("-->", at))).toBe(incoming.slice(incoming.indexOf("-->", at)));
      } else {
        stayed += 1;
        expect(res.content, `attempt ${attempt}`).toBe(incoming);
        expect(res.reanchored).toEqual([]);
        expect(marker.orphaned, `attempt ${attempt}`).toBe(true);
      }
    }
    expect(cases).toBe(200);
    // The seed exercises both branches.
    expect(moved).toBeGreaterThan(0);
    expect(stayed).toBeGreaterThan(0);
  });
});
