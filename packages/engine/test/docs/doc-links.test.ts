/**
 * Issue #1174 (spec specs/decision-log-document-links-design.md, ACs 1–2):
 * the map's per-document link, row and pin extraction.
 */
import { describe, expect, it } from "vitest";
import { parseMarkers, serializeMarker, type Annotation } from "@draftmesh/contracts";
import {
  DOC_LINKS_MAX,
  extractDocLinks,
  isRowKey,
  parsePinTitle,
  resolveInternalHref,
} from "../../src/docs/doc-links.js";
import { extractDocFacts, outlineHeadings } from "../../src/docs/workspace-map.js";
import { computeAddMarker } from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";

function facts(path: string, content: string) {
  return extractDocLinks(path, content, outlineHeadings(content));
}

function marker(a: Partial<Annotation> & Pick<Annotation, "type" | "id" | "payload">): string {
  const res = serializeMarker({
    author: "Marisol Vega",
    status: "open",
    replies: [],
    spliceByteOffset: 0,
    ...a,
  } as Annotation);
  if (!res.ok) throw new Error(res.error);
  return res.marker;
}

const LOG = [
  "# W-7 decision log",
  "",
  "| ID | Decision | Affects |",
  "| --- | --- | --- |",
  "| D-003 | Gasket supplier | BOM |",
  "| D-004 | Datasheet IP67 wording: certification in progress | [datasheet](datasheet.md) |",
  "| **ECO-0142** | Housing revision | [test plan](plans/test-plan.md#2-claims) |",
  "",
].join("\n");

describe("extractDocLinks — rows (D2)", () => {
  it("records keyed body rows with raw offsets, labels and pins; the header row never", () => {
    const { rows } = facts("w7/decision-log.md", LOG);
    expect(rows.map((r) => r.key)).toEqual(["D-003", "D-004", "ECO-0142"]);
    const d004 = rows.find((r) => r.key === "D-004");
    expect(d004?.start).toBe(LOG.indexOf("| D-004"));
    expect(d004?.label).toBe("Datasheet IP67 wording: certification in progress · datasheet");
    expect(d004?.pin).toMatch(/^[0-9a-f]{12}$/);
  });

  it("drops a key that appears twice (case-insensitively) rather than guess, and ignores non-keys", () => {
    const doc = [
      "| ID | What |",
      "| --- | --- |",
      "| D-1 | first |",
      "| d-1 | second |",
      "| D-2 | ok |",
      "| Notes | not a key |",
      "| 1-D | not a key |",
      `| ${"A".repeat(70)}-1 | too long |`,
    ].join("\n");
    expect(facts("log.md", doc).rows.map((r) => r.key)).toEqual(["D-2"]);
  });

  it("row start is a RAW offset when markers sit before the table", () => {
    const m = marker({ type: "comment", id: "c-1", payload: { text: "see [log](decision-log.md#D-004)" } });
    const doc = `Intro ${m} text.\n\n${LOG}`;
    const d004 = facts("w7/other.md", doc).rows.find((r) => r.key === "D-004");
    expect(d004?.start).toBe(doc.indexOf("| D-004"));
  });

  it("isRowKey follows the spec's pattern exactly", () => {
    for (const ok of ["D-004", "ECO-0142", "ADR-008", "R-12", "a-1"]) expect(isRowKey(ok)).toBe(true);
    for (const no of ["D004", "-1", "D-", "D-1234567", "1A-2", "ABCDEFGHIJKLMNOPQ-1", "D-004 x"]) {
      expect(isRowKey(no)).toBe(false);
    }
  });
});

describe("extractDocLinks — links (D4)", () => {
  it("records body links with resolved path, fragment, pin and the source anchor", () => {
    const doc = [
      "# Datasheet",
      "",
      "## Key features",
      "",
      'IP67 per [D-004](decision-log.md#D-004 "as of 2026-10-19 3f9a1c07b2de") and [plan](../w8/plan.md).',
      "",
      "Also [ref link][log] and [root](/w7/eco.md).",
      "",
      "[log]: ./decision-log.md#D-003",
    ].join("\n");
    const { links } = facts("w7/datasheet.md", doc);
    expect(links).toEqual([
      {
        target: "w7/decision-log.md",
        fragment: "D-004",
        pin: "3f9a1c07b2de",
        pinnedOn: "2026-10-19",
        start: doc.indexOf("[D-004]"),
        from: "key-features",
      },
      { target: "w8/plan.md", start: doc.indexOf("[plan]"), from: "key-features" },
      { target: "w7/decision-log.md", fragment: "D-003", start: doc.indexOf("[ref link]"), from: "key-features" },
      { target: "w7/eco.md", start: doc.indexOf("[root]"), from: "key-features" },
    ]);
  });

  it("never records an image, code, an external URL, a fragment-only link or a non-document target", () => {
    const doc = [
      "![shot](img/a.png) and `[code](x.md)` and [web](https://example.com/x.md)",
      "",
      "```",
      "[fenced](y.md)",
      "```",
      "",
      "[here](#section) [mail](mailto:a@b.c) [proto](//cdn/x.md) [asset](logo.png) www.example.com",
    ].join("\n");
    expect(facts("a.md", doc).links).toEqual([]);
  });

  it("a malformed title is an ordinary title, not a pin", () => {
    expect(parsePinTitle("as of 2026-10-19 3F9A1C07B2DE")).toBeUndefined();
    expect(parsePinTitle("as of 2026-10-19 3f9a1c07b2d")).toBeUndefined();
    expect(parsePinTitle("as of 2026-10-19 3f9a1c07b2de extra")).toBeUndefined();
    expect(parsePinTitle("Decision log")).toBeUndefined();
    expect(parsePinTitle("as of 2026-10-19 3f9a1c07b2de")).toEqual({ pin: "3f9a1c07b2de", pinnedOn: "2026-10-19" });
    const { links } = facts("a.md", '[x](b.md "as of yesterday 3f9a1c07b2de")');
    expect(links).toEqual([{ target: "b.md", start: 0 }]);
  });

  it("percent-decodes the path once and resolves it against the citing document", () => {
    expect(resolveInternalHref("w7/a.md", "test%20plan.md#2-claims")).toEqual({
      target: "w7/test plan.md",
      fragment: "2-claims",
    });
    expect(resolveInternalHref("w7/a.md", "/root.md")).toEqual({ target: "root.md" });
    expect(resolveInternalHref("w7/a.md", "100%.md")).toEqual({ target: "w7/100%.md" });
    expect(resolveInternalHref("w7/a.md", "b.md?x=1#y")).toEqual({ target: "w7/b.md", fragment: "y" });
  });

  it("records thread links with the marker, its type, author and open state — every thread field", () => {
    const comment = marker({
      type: "comment",
      id: "c-1",
      payload: { text: "Logged as [D-004](decision-log.md#D-004)." },
      replies: [{ author: "Noor", text: "Also see [plan](test-plan.md)." }],
    });
    const question = marker({
      type: "question",
      id: "q-1",
      status: "resolved",
      author: "Gauge",
      payload: { prompt: "Does [ECO-0142](eco.md) still hold?" },
    });
    const doc = `# Datasheet\n\nIP67 rating.${comment}\n\n## Tests\n\nPlan.${question}\n`;
    const { links } = facts("w7/datasheet.md", doc);
    expect(links).toEqual([
      {
        target: "w7/decision-log.md",
        fragment: "D-004",
        start: doc.indexOf("<!--"),
        from: "datasheet",
        thread: { markerId: "c-1", type: "comment", author: "Marisol Vega", open: true },
      },
      {
        target: "w7/test-plan.md",
        start: doc.indexOf("<!--"),
        from: "datasheet",
        thread: { markerId: "c-1", type: "comment", author: "Marisol Vega", open: true },
      },
      {
        target: "w7/eco.md",
        start: doc.lastIndexOf("<!--"),
        from: "tests",
        thread: { markerId: "q-1", type: "question", author: "Gauge", open: false },
      },
    ]);
  });

  it("a link inside a keyed row takes the row key as its source anchor", () => {
    const { links } = facts("w7/decision-log.md", LOG);
    expect(links.map((l) => [l.target, l.from])).toEqual([
      ["w7/datasheet.md", "D-004"],
      ["w7/plans/test-plan.md", "ECO-0142"],
    ]);
  });

  it("a comment glued to the end of a keyed row takes that row's key as its source anchor", () => {
    const m = marker({ type: "comment", id: "c-row", payload: { text: "Per [plan](test-plan.md)." } });
    const doc = LOG.replace("| D-003 | Gasket supplier | BOM |", `| D-003 | Gasket supplier | BOM |${m}`);
    const link = facts("w7/decision-log.md", doc).links.find((l) => l.thread?.markerId === "c-row");
    expect(link?.start).toBe(doc.indexOf("<!--"));
    expect(link?.from).toBe("D-003");
  });

  // The host places a marker written on a table cell on its own line AFTER
  // the table (#1172), so its offset is never inside the row; its quote binds
  // it there, and so must name the row as its `from`.
  it("a thread the host writes on a table cell takes that row's key, though its marker sits after the table", () => {
    const stamp: AuthorStamp = {
      marker: { author: "Raj", principalId: "01RAJ", principalKind: "user" },
      commitAuthor: { name: "Raj", email: "raj@e.local" },
      usedFallback: false,
    };
    const add = (content: string, quote: string, text: string) => {
      const res = computeAddMarker(
        content,
        { type: "comment", baseVersionId: "", anchor: { quote }, payload: { text } } as AddMarkerBody,
        stamp,
        "w7/decision-log.md"
      );
      if (!res.ok) throw new Error(res.code);
      return res;
    };
    const onD004 = add(LOG, "IP67 wording", "See [sheet](sheet.md).");
    expect(onD004.newContent.indexOf("<!--")).toBeGreaterThan(onD004.newContent.indexOf("| **ECO-0142**"));
    const onD003 = add(onD004.newContent, "Gasket supplier", "Per [plan](test-plan.md).");
    const { links } = facts("w7/decision-log.md", onD003.newContent);
    const byMarker = (id: string) => links.find((l) => l.thread?.markerId === id);
    expect(byMarker(onD004.marker.id)).toMatchObject({ target: "w7/sheet.md", from: "D-004" });
    // `start` stays the marker's own offset, after the table.
    const spliced = parseMarkers(onD003.newContent).annotations.find((a) => a.id === onD004.marker.id);
    expect(byMarker(onD004.marker.id)?.start).toBe(spliced?.spliceByteOffset);
    expect(spliced?.spliceByteOffset).toBeGreaterThan(onD003.newContent.indexOf("| **ECO-0142**"));
    expect(byMarker(onD003.marker.id)).toMatchObject({ target: "w7/test-plan.md", from: "D-003" });
  });

  it("a thread after a table whose quote is no longer in it falls back to the marker's own anchor", () => {
    const m = marker({ type: "comment", id: "c-gone", anchor: "not in the table", payload: { text: "[x](x.md)" } });
    const doc = `# Log\n\n| ID | Decision |\n| --- | --- |\n| D-001 | Kept |\n${m}\n`;
    expect(facts("log.md", doc).links[0]).toMatchObject({ target: "x.md", from: "log" });
  });

  it("an ordinary human HTML comment is not a thread, and a link inside it is not a link", () => {
    expect(facts("a.md", "Text <!-- see [x](b.md) --> more.").links).toEqual([]);
  });

  it("caps the links it records", () => {
    const doc = Array.from({ length: DOC_LINKS_MAX + 50 }, (_, i) => `[l${i}](d${i}.md)`).join("\n\n");
    const { links } = facts("a.md", doc);
    expect(links).toHaveLength(DOC_LINKS_MAX);
    expect(links[0]?.target).toBe("d0.md");
  });
});

describe("extractDocLinks — pins (D3, AC 2)", () => {
  const rowPin = (doc: string, key: string) => facts("log.md", doc).rows.find((r) => r.key === key)?.pin;

  it("a marker-only write leaves row and section pins alone", () => {
    const doc = `# Log\n\n## Decisions\n\n${LOG}`;
    const commented = doc.replace(
      "| D-004 | Datasheet",
      `| D-004 | ${marker({ type: "comment", id: "c-9", payload: { text: "pipe | inside" } })}Datasheet`
    );
    expect(commented).not.toBe(doc);
    expect(rowPin(commented, "D-004")).toBe(rowPin(doc, "D-004"));
    const approval = `${doc}\n${marker({ type: "approval", id: "a-1", payload: { decision: "approved", contentHash: "sha256:x" } })}\n`;
    expect(facts("log.md", approval).headingPins).toEqual(facts("log.md", doc).headingPins);
  });

  it("a prose edit to a row moves that row's pin and no other row's", () => {
    const edited = LOG.replace("certification in progress", "certified");
    expect(rowPin(edited, "D-004")).not.toBe(rowPin(LOG, "D-004"));
    expect(rowPin(edited, "D-003")).toBe(rowPin(LOG, "D-003"));
    expect(rowPin(edited, "ECO-0142")).toBe(rowPin(LOG, "ECO-0142"));
  });

  it("a prose edit to a section moves that section's pin and not a sibling's", () => {
    const doc = "# T\n\n## A\n\nalpha\n\n## B\n\nbeta\n";
    const before = facts("t.md", doc).headingPins;
    const after = facts("t.md", doc.replace("beta", "gamma")).headingPins;
    expect(after[1]).toBe(before[1]);
    expect(after[2]).not.toBe(before[2]);
  });

  it("extractDocFacts carries pins on the outline and links/rows only when there are any", () => {
    const withLinks = extractDocFacts("w7/decision-log.md", LOG);
    expect(withLinks.headings[0]?.pin).toMatch(/^[0-9a-f]{12}$/);
    expect(withLinks.rows?.length).toBe(3);
    expect(withLinks.links?.length).toBe(2);
    const plain = extractDocFacts("a.md", "# A\n\nJust prose here.\n");
    expect(plain.links).toBeUndefined();
    expect(plain.rows).toBeUndefined();
  });
});

describe("extractDocLinks — linear on adversarial input (the #1051 bar)", () => {
  // The bar is "no quadratic blow-up", so it is measured as scaling, not as a
  // wall-clock ceiling: a ceiling is a statement about the machine (a shared
  // CI runner took 3.2 s over a 3 s one), while the ratio between two sizes is
  // not — load slows both. Each shape runs at 8 KB and at 64 KB, eight times
  // the input: linear work costs ~8x, quadratic work ~64x. The best of a few
  // runs is taken at each size (a GC pause or a cold JIT only ever adds time).
  // At the large size each shape is the document this bar has always used.
  //
  // Measured here: 8x–12x. Nearly all of it is the Markdown parse (micromark),
  // which is slightly worse than linear on unclosed `[x](` (~2.2x per
  // doubling); the extraction over it adds under a tenth. MAX_RATIO sits
  // between that and quadratic's 64x with room on both sides: over three times
  // the measured worst, and a quadratic pass still fails by more than half.
  const SMALL = 8_192;
  const FACTOR = 8;
  const MAX_RATIO = 40;
  /** A measurement below this is timer noise; the small size is floored to it. */
  const FLOOR_MS = 2;
  const shapes: Array<[name: string, build: (chars: number) => string]> = [
    ["a long run of [", (n) => "[".repeat(n)],
    ["a table row of one-character cells", (n) => `| ${"a|".repeat(n / 2)}\n| --- |\n| ${"b|".repeat(n / 2)}`],
    ["unclosed [x](", (n) => "[x](".repeat(n / 4)],
    ["nested [a]( closed late", (n) => `${"[a](".repeat(n / 8)}${")".repeat(n / 8)}`],
    ["a run of ](", (n) => "](".repeat(n / 2)],
  ];
  const bestMs = (doc: string): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run += 1) {
      const t0 = performance.now();
      facts("a.md", doc);
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  };

  it.each(shapes)("a 64 KB pathological line costs what its length does: %s", (_name, build) => {
    const small = build(SMALL);
    const large = build(SMALL * FACTOR);
    const smallMs = Math.max(bestMs(small), FLOOR_MS);
    const largeMs = bestMs(large);
    expect(largeMs / smallMs, `${smallMs.toFixed(1)} ms at 8 KB, ${largeMs.toFixed(1)} ms at 64 KB`).toBeLessThan(MAX_RATIO);
  });
});
