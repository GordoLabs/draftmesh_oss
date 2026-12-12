/**
 * Regressions found by adversarial review of `detectEmbeddedQuestions`
 * (issue #250, spec D3). Three defects, each of which produced a WRONG list
 * rather than an error, which is why none of them showed up as a failure:
 *
 *   1. the "indented code" exclusion was dead — its guard was handed text
 *      whose indent had already been trimmed off, so a code block (and, worse,
 *      a sentence-splitter fragment of a ternary) was offered as a question;
 *   2. a document TITLE matching the questions-section regex made the WHOLE
 *      document one Open-questions section, because `inQuestions` is inherited
 *      by every descendant heading and a single-H1 document has nothing at
 *      level ≤ 1 to close it. The project's own spec for this feature returned
 *      a truncated 50 candidates;
 *   3. one marker inside a block silenced its UNTRACKED SIBLINGS — the block's
 *      offsets were derived once per block, so a broken line run (a degraded
 *      marker the strip left in place) or a fused one (the strip eats a
 *      marker's trailing newline) put every later unit at a wrong offset,
 *      where the anchorability guard dropped it with no signal at all.
 *
 * Acceptance #5 ("exactly the untracked, non-rhetorical, non-FAQ, non-code
 * candidates") and #6 ("the candidate disappears" — singular) are what each of
 * these violates.
 */
import { describe, it, expect } from "vitest";
import {
  detectEmbeddedQuestions,
  type QuestionCandidate,
} from "../../src/docs/question-detect.js";
import { computeAddMarker } from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";

const STAMP: AuthorStamp = {
  marker: { author: "Ada", principalId: "01TEST", principalKind: "user" },
  commitAuthor: { name: "Ada", email: "ada@e.local" },
  usedFallback: false,
};

function detect(content: string, existingAnchors: readonly string[] = []): QuestionCandidate[] {
  return detectEmbeddedQuestions(content, { existingAnchors }).candidates;
}

const texts = (content: string, anchors: readonly string[] = []): string[] =>
  detect(content, anchors).map((c) => c.text);

/** A real, parseable marker — what `parseMarkers` strips and what the strip rule's
 *  trailing-newline arm applies to. */
const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"m1","author":"Ada","principalKind":"user",' +
  '"timestamp":"2026-09-11T10:00:00.000Z","status":"open","payload":{"text":"noted"}} -->';

// ---------------------------------------------------------------------------
// 1 — indented code (spec D3 Exclusions: "fenced and indented code")
// ---------------------------------------------------------------------------

describe("indented code is excluded, and the guard is tested BEFORE the indent is trimmed", () => {
  it("does not offer a 4-space indented code block under an Open questions heading", () => {
    const content = [
      "## Open questions",
      "",
      "- Do we ship behind a flag?",
      "",
      "    const ok = ready ? ship() : wait();",
      "    // is this right?",
      "",
    ].join("\n");
    expect(texts(content)).toEqual(["Do we ship behind a flag?"]);
  });

  it("does not offer a TAB-indented code block", () => {
    const content = ["## Open questions", "", "- Do we ship behind a flag?", "", "\tconst ok = ready ? ship() : wait();", ""].join(
      "\n"
    );
    expect(texts(content)).toEqual(["Do we ship behind a flag?"]);
  });

  it("does not quote a FRAGMENT of a ternary outside a questions section", () => {
    // The sharp edge: the sentence splitter cut `ready ? ship() : wait();` at
    // the "?" and offered `ship() : wait(); // is this right?` — a garbage
    // quote that Track would have written into the file as a marker anchor.
    const content = [
      "## Notes",
      "",
      "The rollout is planned for Friday and the runbook is written.",
      "",
      "    const ok = ready ? ship() : wait();",
      "    // is this right?",
      "",
    ].join("\n");
    expect(texts(content)).toEqual([]);
  });

  it("still offers a NESTED list item, which is indented for structure, not code", () => {
    const content = ["## Open questions", "", "- Do we ship behind a flag?", "    - And who signs it off?", ""].join(
      "\n"
    );
    expect(texts(content)).toEqual(["Do we ship behind a flag?", "And who signs it off?"]);
  });
});

// ---------------------------------------------------------------------------
// 2 — the document title is not a questions section
// ---------------------------------------------------------------------------

describe("a matching document TITLE does not turn the whole document into a section", () => {
  /** The shape of this feature's own spec: a level-1 title the regex matches,
   *  with ordinary sections under it. Before the fix this returned every
   *  paragraph in the document as a `section` candidate, truncated at 50. */
  const SPEC_SHAPED = [
    "# Questions — a first-class ask, answered and counted",
    "",
    "## Problem",
    "",
    "Agent-written documents are full of questions and nobody can find them.",
    "",
    "## Non-goals",
    "",
    "Auto-creating markers from detection is explicitly out of scope here.",
    "",
    "## Compatibility & risk notes",
    "",
    "Nothing here touches the merge path or its bookkeeping.",
    "",
  ].join("\n");

  it("offers nothing from a spec-shaped document whose title matches", () => {
    const result = detectEmbeddedQuestions(SPEC_SHAPED, { existingAnchors: [] });
    expect(result.candidates).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it("still opens a section on a real heading BELOW the title, and inherits into its sub-headings", () => {
    const content = [
      "# Rollout plan",
      "",
      "## Open questions",
      "",
      "We have not picked a date.",
      "",
      "### Deployment",
      "",
      "The blue-green cutover still needs an owner.",
      "",
      "## Design",
      "",
      "The cutover is scripted.",
      "",
    ].join("\n");
    expect(texts(content)).toEqual([
      "We have not picked a date.",
      "The blue-green cutover still needs an owner.",
    ]);
  });

  it("a document whose ONLY heading is a matching H1 still yields its interrogative units", () => {
    // The narrow cost of the title rule, stated: the non-"?" line is lost, the
    // question itself is not.
    const content = ["# Open questions", "", "- Do we ship on Friday?", "- We have not picked an owner.", ""].join(
      "\n"
    );
    expect(texts(content)).toEqual(["Do we ship on Friday?"]);
  });

  it("keeps the section rule for a level-1 heading in a document that uses H1 AS a section", () => {
    const content = [
      "# Rollout plan",
      "",
      "The cutover is scripted.",
      "",
      "# Open questions",
      "",
      "- We have not picked a date.",
      "",
    ].join("\n");
    expect(texts(content)).toEqual(["We have not picked a date."]);
  });

  it("an FAQ TITLE still suppresses the whole document (suppression is the safe direction)", () => {
    const content = ["# FAQ", "", "## Deployment", "", "Do we ship on Friday?", ""].join("\n");
    expect(texts(content)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3 — one marker never silences its siblings
// ---------------------------------------------------------------------------

describe("a marker inside a block drops at most its OWN unit", () => {
  const LIST = ["## Open questions", "", "- Do we ship on Friday?", "- Do we need a rollback drill?", "- Who owns the runbook?", ""].join(
    "\n"
  );

  it("tracking one candidate leaves exactly the other two (spec acceptance #6)", () => {
    const first = detect(LIST)[0] as QuestionCandidate;
    const tracked = computeAddMarker(
      LIST,
      {
        baseVersionId: "v1",
        type: "question",
        anchor: { quote: first.quote, spliceByteOffset: first.spliceByteOffset },
        payload: { prompt: first.text, kind: "heuristic" },
      },
      STAMP,
      "doc.md"
    );
    expect(tracked.ok).toBe(true);
    if (!tracked.ok) return;
    expect(tracked.orphaned).toBe(false);
    expect(texts(tracked.newContent, [first.quote])).toEqual([
      "Do we need a rollback drill?",
      "Who owns the runbook?",
    ]);
  });

  it("an INLINE marker at the end of a list item does not take the next item with it", () => {
    // The strip rule removes a marker's span PLUS its trailing newline, which
    // fuses two list items into one stripped line. `BULLET_RE` only matches at
    // a line start, so both items became one unanchorable unit and BOTH were
    // dropped — the marker's own item fairly, its untouched sibling not.
    const content = [
      "## Open questions",
      "",
      `- Do we ship on Friday?${MARKER}`,
      "- Do we need a rollback drill?",
      "- Who owns the runbook?",
      "",
    ].join("\n");
    expect(texts(content)).toEqual([
      "Do we ship on Friday?",
      "Do we need a rollback drill?",
      "Who owns the runbook?",
    ]);
  });

  it("a marker ending a hard-wrapped paragraph's last line leaves the next bullet alone", () => {
    const content = [
      "## Open questions",
      "",
      "- Do we ship on Friday?",
      "- Do we need a rollback drill that covers",
      `  the database too?${MARKER}`,
      "- Who owns the runbook?",
      "",
    ].join("\n");
    expect(texts(content)).toEqual([
      "Do we ship on Friday?",
      "Do we need a rollback drill that covers the database too?",
      "Who owns the runbook?",
    ]);
  });

  it("a DEGRADED marker the strip leaves in place does not silence the items after it", () => {
    // Unparseable marker-shaped bytes survive the strip by design, so the
    // BLOCK scan drops the line as an html comment while the offsets do not
    // move — which is what put every later unit at a wrong offset.
    const content = [
      "## Open questions",
      "",
      "- Do we ship on Friday?",
      '<!-- @draftmesh{"type":"question" -->',
      "- Do we need a rollback drill?",
      "- Who owns the runbook?",
      "",
    ].join("\n");
    expect(texts(content)).toEqual([
      "Do we ship on Friday?",
      "Do we need a rollback drill?",
      "Who owns the runbook?",
    ]);
  });

  it("an ordinary html comment between items does not silence the items after it", () => {
    const content = [
      "## Open questions",
      "",
      "- Do we ship on Friday?",
      "<!-- prettier-ignore -->",
      "- Do we need a rollback drill?",
      "",
    ].join("\n");
    expect(texts(content)).toEqual(["Do we ship on Friday?", "Do we need a rollback drill?"]);
  });

  it("every surviving candidate's quote is still the RAW document's own bytes", () => {
    const content = [
      "## Open questions",
      "",
      `- Do we ship on Friday?${MARKER}`,
      "- Do we need a rollback drill?",
      "",
    ].join("\n");
    for (const c of detect(content)) {
      expect(content.slice(c.spliceByteOffset - c.quote.length, c.spliceByteOffset)).toBe(c.quote);
    }
  });
});

// ---------------------------------------------------------------------------
// 4 — second adversarial round: heading rule edges, untrackable quotes,
//     repeated sentences
// ---------------------------------------------------------------------------

describe("the section-heading rule is anchored and skips settled headings", () => {
  it("opens a section only when the phrase STARTS the heading", () => {
    const content = [
      "# Plan",
      "",
      "## How to decide",
      "",
      "Weigh the cost against the schedule.",
      "",
      "## Notes on unresolved bugs",
      "",
      "Most of these are cosmetic.",
      "",
      "## Decisions needed",
      "",
      "Pick a launch week.",
      "",
    ].join("\n");
    expect(texts(content)).toEqual(["Pick a launch week."]);
  });

  it("a heading that says the questions are settled never opens a section", () => {
    const content = [
      "# Plan",
      "",
      "## Questions we answered",
      "",
      "Ship on Friday, behind a flag.",
      "",
      "## Open questions (resolved 2026-09-01)",
      "",
      "Everything here is closed.",
      "",
      "## Open questions",
      "",
      "Who owns the rollback drill?",
      "",
    ].join("\n");
    expect(texts(content)).toEqual(["Who owns the rollback drill?"]);
  });
});

describe("a heading inside a blockquote governs the quote, not the rest of the file", () => {
  it("a quoted `> # FAQ` does not suppress the questions after the quote", () => {
    const content = [
      "# Notes",
      "",
      "> # FAQ",
      "> Why is the sky blue? Because of scattering.",
      "",
      "Do we still need the FAQ page?",
      "",
    ].join("\n");
    expect(texts(content)).toEqual(["Do we still need the FAQ page?"]);
  });
});

describe("quotes that could never be tracked are not offered", () => {
  it("drops a candidate whose quote contains the comment terminator", () => {
    const content = [
      "## Open questions",
      "",
      "- Does the parser accept `-->` inside a code span?",
      "- Do we need a rollback drill?",
      "",
    ].join("\n");
    expect(texts(content)).toEqual(["Do we need a rollback drill?"]);
  });
});

describe("the same sentence twice under one heading is two candidates", () => {
  it("offers both, with distinct ids, and the first keeps its stable id", () => {
    const once = [
      "## Open questions",
      "",
      "- Do we ship on Friday?",
      "",
    ].join("\n");
    const twice = [
      "## Open questions",
      "",
      "- Do we ship on Friday?",
      "- Do we ship on Friday?",
      "",
    ].join("\n");
    const one = detect(once);
    const two = detect(twice);
    expect(two.map((c) => c.text)).toEqual(["Do we ship on Friday?", "Do we ship on Friday?"]);
    expect(two[0]?.id).toBe(one[0]?.id);
    expect(two[1]?.id).not.toBe(two[0]?.id);
    expect(two[1]?.spliceByteOffset).toBeGreaterThan(two[0]?.spliceByteOffset ?? Infinity);
  });
});
