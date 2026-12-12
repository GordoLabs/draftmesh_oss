/**
 * Byte integrity of the marker/patch offset path (issue #86).
 *
 * THE INVARIANT UNDER TEST: a marker binds to the passage its author selected —
 * and only to that passage. When the selected span still exists verbatim, both
 * the marker's own placement and `accept`'s splice resolve to THAT span, and
 * every byte outside it is unchanged.
 *
 * Every assertion here is on WHOLE-DOCUMENT content rather than on an offset or
 * a substring. That is deliberate: an offset assertion proves placement, but
 * only whole-document equality proves byte integrity — a splice that lands on
 * the right span while damaging bytes either side of it still fails.
 *
 * The failure this suite pins: the client's positional hint
 * (`anchor.spliceByteOffset`) was compared only against an occurrence's END, so
 * the CM6 popup composer's START convention never matched the occurrence the
 * reviewer highlighted and fell through to "first occurrence in the document"
 * — while comments were passed no hint at all and fell through to "last
 * occurrence". Opposite directions, one root cause.
 */
import { describe, expect, it } from "vitest";
import { parseMarkers } from "@draftmesh/contracts";

import { computeAddMarker, computeDecideSuggestion } from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";

const STAMP: AuthorStamp = {
  marker: { author: "Reviewer", principalId: "01TEST", principalKind: "user" },
  commitAuthor: { name: "Reviewer", email: "r@e.local" },
  usedFallback: false,
};

/**
 * A PRD shaped like the one the 2026-08-16 focus group drove: the same sentence
 * appears once under Goals and once under Requirements. The reviewer always
 * works on the Requirements copy — the second occurrence.
 */
const GOALS_LINE = "- G1 — Invite-by-email must actually deliver an invitation.";
const REQ_LINE = "- R2 — Invite-by-email must actually deliver an invitation.";
const QUOTE = "Invite-by-email must actually deliver an invitation.";
const REPLACEMENT = "Invite-by-email must send an invitation email.";

const DOC = ["# Q3 Onboarding PRD", "", "## Goals", "", GOALS_LINE, "", "## Requirements", "", REQ_LINE, ""].join(
  "\n",
);

const SELECTED_START = DOC.lastIndexOf(QUOTE);
const UNSELECTED_START = DOC.indexOf(QUOTE);

function add(body: AddMarkerBody, content = DOC) {
  const res = computeAddMarker(content, body, STAMP, "product/q3-onboarding-prd.md");
  if (!res.ok) throw new Error(`computeAddMarker failed: ${JSON.stringify(res)}`);
  return res;
}

function accept(content: string, markerId: string) {
  const res = computeDecideSuggestion(content, markerId, "accept", STAMP);
  if (!res.ok) throw new Error(`computeDecideSuggestion failed: ${JSON.stringify(res)}`);
  return res;
}

/**
 * Assert that adding a marker changed no prose: the document with every marker
 * line removed is the original.
 *
 * Trailing newlines are compared loosely, and only there. A marker anchored in
 * the document's LAST paragraph (its last line before issue #284; any line of
 * it since) is spliced at `content.length` — past the final newline — and
 * `padMarkerForSplice` deliberately adds no trailing byte of its own there, so
 * the stored document legitimately ends without a final newline.
 * That is pre-existing, documented behaviour (see `padMarkerForSplice` and
 * `approvalMarkerSpan`), not the defect under test. Every other byte is
 * compared exactly.
 */
function expectProseUnchanged(content: string, original: string): void {
  const withoutMarkers = content
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("<!-- @draftmesh"))
    .join("\n");
  expect(withoutMarkers.replace(/\n+$/, "")).toBe(original.replace(/\n+$/, ""));
}

/**
 * The source line the marker was spliced onto the end of — i.e. which passage
 * the reader will see it attached to.
 */
function anchoredLine(content: string): string {
  const annotation = parseMarkers(content).annotations[0];
  expect(annotation).toBeDefined();
  const preceding = content.slice(0, annotation!.spliceByteOffset).split("\n");
  return preceding[preceding.length - 2] ?? "";
}

function suggestionBody(op: "replace" | "delete" | "insert", quote: string, hint: number, replacement?: string) {
  return {
    type: "suggestion",
    baseVersionId: "",
    anchor: { quote, spliceByteOffset: hint },
    payload: { op, ...(replacement !== undefined ? { replacement } : {}) },
  } as AddMarkerBody;
}

// ---------------------------------------------------------------------------
// The three hint conventions in the codebase, all naming the SAME occurrence.
// ---------------------------------------------------------------------------

const HINTS: ReadonlyArray<{ name: string; hint: number }> = [
  // apps/web/src/editor/annotation-controller.ts (CM6 popup) — selection START.
  { name: "start (CM6 popup composer)", hint: SELECTED_START },
  // apps/web/src/editor/pm/pm-suggest-payload.ts — anchor TAIL.
  { name: "tail (PM suggest composer)", hint: SELECTED_START + QUOTE.length },
  // Anywhere inside the selection — a caret mid-quote must not change the answer.
  { name: "interior", hint: SELECTED_START + 5 },
];

describe("marker binds to the occurrence the author selected", () => {
  it("the fixture really does contain the passage twice", () => {
    expect(UNSELECTED_START).toBeGreaterThanOrEqual(0);
    expect(SELECTED_START).toBeGreaterThan(UNSELECTED_START);
  });

  describe.each(HINTS)("hint convention: $name", ({ hint }) => {
    it("places the suggestion marker on the selected passage", () => {
      const added = add(suggestionBody("replace", QUOTE, hint, REPLACEMENT));
      expect(anchoredLine(added.newContent)).toBe(REQ_LINE);
      // Placement is marker-only: it must not touch a byte of prose.
      expectProseUnchanged(added.newContent, DOC);
    });

    it("accept rewrites the selected passage and leaves the rest byte-identical", () => {
      const added = add(suggestionBody("replace", QUOTE, hint, REPLACEMENT));
      const decided = accept(added.newContent, added.marker.id);

      expect(decided.newContent).toBe(DOC.replace(REQ_LINE, `- R2 — ${REPLACEMENT}`));
      // Spelled out, because this is the damage the personas reported: the
      // passage nobody selected must be untouched.
      expect(decided.newContent).toContain(GOALS_LINE);
    });

    it("accept of a delete removes only the selected passage", () => {
      const added = add(suggestionBody("delete", QUOTE, hint));
      const decided = accept(added.newContent, added.marker.id);

      expect(decided.newContent).toBe(DOC.replace(REQ_LINE, "- R2 — "));
      expect(decided.newContent).toContain(GOALS_LINE);
    });
  });

  it("a marker-adjacent hint (the decideSuggestion/readDoc convention) still resolves the same way", () => {
    // `readDoc` and `decideSuggestion` re-anchor against the marker's OWN
    // splice offset, which sits after the quote's line. That convention worked
    // before this fix and must keep working.
    const added = add(suggestionBody("replace", QUOTE, SELECTED_START + QUOTE.length, REPLACEMENT));
    const markerOffset = parseMarkers(added.newContent).annotations[0]!.spliceByteOffset;
    expect(markerOffset).toBeGreaterThan(SELECTED_START + QUOTE.length);

    const decided = accept(added.newContent, added.marker.id);
    expect(decided.newContent).toBe(DOC.replace(REQ_LINE, `- R2 — ${REPLACEMENT}`));
  });

  it("selecting the FIRST occurrence still binds to the first", () => {
    // The pre-fix code got this case right by accident (its fallback was
    // "first occurrence"); it must stay right for the right reason.
    const added = add(suggestionBody("replace", QUOTE, UNSELECTED_START, REPLACEMENT));
    expect(anchoredLine(added.newContent)).toBe(GOALS_LINE);

    const decided = accept(added.newContent, added.marker.id);
    expect(decided.newContent).toBe(DOC.replace(GOALS_LINE, `- G1 — ${REPLACEMENT}`));
    expect(decided.newContent).toContain(REQ_LINE);
  });
});

describe("comment placement honours the selected occurrence", () => {
  it("a comment on the FIRST occurrence attaches to the first, not the last", () => {
    // Defect 2: comments were passed no positional hint at all, so
    // resolveAnchor's last-occurrence default won and the discussion appeared
    // under a passage the reader never selected.
    const added = add({
      type: "comment",
      baseVersionId: "",
      anchor: { quote: QUOTE, spliceByteOffset: UNSELECTED_START },
      payload: { text: "Does this cover re-invites?" },
    } as AddMarkerBody);

    expect(anchoredLine(added.newContent)).toBe(GOALS_LINE);
    expectProseUnchanged(added.newContent, DOC);
  });

  it("a comment on the SECOND occurrence attaches to the second", () => {
    const added = add({
      type: "comment",
      baseVersionId: "",
      anchor: { quote: QUOTE, spliceByteOffset: SELECTED_START },
      payload: { text: "Does this cover re-invites?" },
    } as AddMarkerBody);

    expect(anchoredLine(added.newContent)).toBe(REQ_LINE);
    expectProseUnchanged(added.newContent, DOC);
  });
});

describe("a guest-scoped write honours the occurrence hint inside its window", () => {
  // The scoped path (ADR-008 §5) bounds the quote SEARCH to the granted slice.
  // A slice can hold the same passage twice just as a document can, so the hint
  // has to survive the translation into window-local coordinates — and
  // `validateScopedWrite`'s preview must pass the same hint the write uses, or
  // the two can pick different occurrences.
  const SLICE_DOC = [
    "# PRD",
    "",
    "## Requirements",
    "",
    `- R1 — ${QUOTE}`,
    `- R2 — ${QUOTE}`,
    "",
    "## Appendix",
    "",
    `- A1 — ${QUOTE}`,
    "",
  ].join("\n");

  const WINDOW = { start: SLICE_DOC.indexOf("## Requirements"), end: SLICE_DOC.indexOf("## Appendix") };

  it("binds to the FIRST in-window occurrence when that is the one selected", () => {
    // Deliberately the first: the pre-hint behaviour inside a window was
    // `resolveAnchor`'s last-occurrence default, so selecting the last one
    // would pass either way and prove nothing.
    const selected = SLICE_DOC.indexOf(QUOTE);
    expect(selected).toBeGreaterThan(WINDOW.start);
    expect(selected).toBeLessThan(WINDOW.end);

    const res = computeAddMarker(
      SLICE_DOC,
      {
        type: "comment",
        baseVersionId: "",
        anchor: { quote: QUOTE, spliceByteOffset: selected },
        payload: { text: "scoped" },
      } as AddMarkerBody,
      STAMP,
      "product/q3-onboarding-prd.md",
      { searchWindow: WINDOW },
    );
    if (!res.ok) throw new Error(`scoped add failed: ${JSON.stringify(res)}`);

    expect(anchoredLine(res.newContent)).toBe(`- R1 — ${QUOTE}`);
    expectProseUnchanged(res.newContent, SLICE_DOC);
  });

  it("the hint never reaches across a window boundary", () => {
    // Same quote, a different granted slice: the marker must land on the
    // Appendix copy and never on the Requirements copies outside this window.
    const outOfScope = SLICE_DOC.lastIndexOf(QUOTE);
    expect(outOfScope).toBeGreaterThan(WINDOW.end);

    const res = computeAddMarker(
      SLICE_DOC,
      {
        type: "comment",
        baseVersionId: "",
        anchor: { quote: QUOTE, spliceByteOffset: outOfScope },
        payload: { text: "scoped" },
      } as AddMarkerBody,
      STAMP,
      "product/q3-onboarding-prd.md",
      { searchWindow: { start: WINDOW.end, end: SLICE_DOC.length } },
    );
    if (!res.ok) throw new Error(`scoped add failed: ${JSON.stringify(res)}`);
    expect(anchoredLine(res.newContent)).toBe(`- A1 — ${QUOTE}`);
  });
});

describe("an insert lands at the caret, not at an earlier copy of its anchor window", () => {
  // Dana's damage shape: text saved at an offset the caret never visited, with
  // the remainder of the original sentence trailing after it. An insert's
  // anchor is a window of the text PRECEDING the caret
  // (`computeInsertAnchorWindow`, ≤32 chars), so a document with two similar
  // bullets makes that window ambiguous.
  const STATUS = "Show status per invitee: sent, opened, joined.";
  const INSERT_DOC = ["# PRD", "", "## Requirements", "", `- R2 — ${STATUS}`, `- R3 — ${STATUS}`, ""].join("\n");
  const TYPED = " Nudge the inviter if nobody has joined.";

  it("splices the typed text after the caret's own bullet", () => {
    const caret = INSERT_DOC.lastIndexOf(STATUS) + STATUS.length;
    const window = INSERT_DOC.slice(caret - 32, caret);
    // The window is genuinely ambiguous — that is the whole point of the case.
    expect(INSERT_DOC.indexOf(window)).toBeLessThan(INSERT_DOC.lastIndexOf(window));

    const added = add(
      suggestionBody("insert", window, caret - window.length, TYPED),
      INSERT_DOC,
    );
    const decided = accept(added.newContent, added.marker.id);

    expect(decided.newContent).toBe(
      ["# PRD", "", "## Requirements", "", `- R2 — ${STATUS}`, `- R3 — ${STATUS}${TYPED}`, ""].join("\n"),
    );
  });

  it("a tail-convention hint reaches the same bullet", () => {
    const caret = INSERT_DOC.lastIndexOf(STATUS) + STATUS.length;
    const window = INSERT_DOC.slice(caret - 32, caret);

    const added = add(suggestionBody("insert", window, caret, TYPED), INSERT_DOC);
    const decided = accept(added.newContent, added.marker.id);

    expect(decided.newContent).toBe(
      ["# PRD", "", "## Requirements", "", `- R2 — ${STATUS}`, `- R3 — ${STATUS}${TYPED}`, ""].join("\n"),
    );
  });
});
