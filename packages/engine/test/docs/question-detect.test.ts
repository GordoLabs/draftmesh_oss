/**
 * `detectEmbeddedQuestions` — spec D3 (issue #250).
 *
 * The fixture below is one agent-written document carrying every rule and
 * every exclusion the spec names, so the headline case asserts the WHOLE
 * candidate list in document order rather than probing rules one at a time:
 * an exclusion that stops excluding shows up as an extra row, which a
 * per-rule test would miss.
 *
 * OFFSETS ARE JS-STRING INDICES, not UTF-8 bytes, despite `spliceByteOffset`'s
 * name — the misnomer the whole marker stack shares (`selection-anchor.ts`
 * carries the capitalised note and a regression test forbidding
 * `TextEncoder`; `parseMarkers` sets the field from `String.indexOf`;
 * `spliceMarker` feeds it to `content.slice`). The fixture therefore opens
 * with multibyte prose and the offset assertions check BOTH halves: that
 * `content.slice(offset - quote.length, offset)` is the quote, and that
 * `Buffer.byteLength` of the same prefix differs — so the fixture is proven
 * to exercise the distinction rather than passing trivially.
 */
import { describe, it, expect } from "vitest";
import {
  QUESTION_CANDIDATE_CAP,
  detectEmbeddedQuestions,
  proseBlocks,
} from "../../src/docs/question-detect.js";
import { dropCommentBlocks, paragraphs } from "../../src/docs/workspace-map.js";

/** The one question already tracked by a marker in {@link CORPUS}. */
const TRACKED_ANCHOR = "Do we ship the detector behind a flag?";

const CORPUS = [
  // Multibyte BEFORE every candidate: é (2 bytes), — (3 bytes), ï (2 bytes).
  "# Sync engine plan — résumé of the Q3 push",
  "",
  // Rhetorical: a "?" sentence followed by more prose in the same paragraph.
  "Naïve caching bought us a week. Was that enough? It was not, and the team",
  "regrouped around a smaller scope.",
  "",
  // A heading is a title, not an ask — and "Why now?" is not a questions section.
  "## Why now?",
  "",
  "The window closes in Q3.",
  "",
  "## Open questions",
  "",
  // Every prose unit under this heading is a candidate, "?" or no "?".
  "- Ship the merge rewrite before or after the cloud cutover.",
  "- Who owns the migration runbook?",
  // …except a link-only bullet, which is navigation. It sits INSIDE the list
  // (not in its own block) on purpose: the per-unit prose gate is what has to
  // catch it, and it has to catch it with the bullet still attached.
  "- [The cutover runbook](../runbook.md)",
  "",
  "Do we need a second reviewer on every sync change?",
  "",
  "## Design",
  "",
  "Should we cap the retry budget at five?",
  "",
  "| Field | Required? |",
  "| --- | --- |",
  "| `quote` | yes |",
  "",
  "```ts",
  "// Is this a question?",
  'const q = "?";',
  "```",
  "",
  "> Do we even need this? — the reviewer",
  "",
  "- [Read the ADR](../adr.md)",
  "",
  // Emphasised prefix — spec D3's prefix rule reads "after list bullets and
  // emphasis". `isProseParagraph`'s `**Status:** …` metadata rule refuses a
  // short bold-lead line, so this used to be excluded at BLOCK level and D3's
  // emphasised form was dead code; `readsAsProse` retries that verdict with
  // the emphasis run removed. Deliberately a DIFFERENT question from the plain
  // `Q:` line below: the same sentence twice under one heading collides on
  // `candidateId` and the second row is de-duped away.
  "**Q:** Does the badge count resolved questions too?",
  "",
  // A genuine metadata line, right beside it: the retry must not turn every
  // bold lead into a question.
  "**Status:** Draft for review",
  "",
  "Q: Which host serves the questions route?",
  "",
  "TBD: whether the cap is per document or per workspace.",
  "",
  "## FAQ",
  "",
  "- What happens when the daemon is down?",
  "",
  "## Tracked already",
  "",
  TRACKED_ANCHOR,
  '<!-- @draftmesh{"type":"question","id":"q1","author":"Alice","anchor":"Do we ship the detector behind a flag?","status":"open","payload":{"prompt":"Flag?"}} -->',
  "",
].join("\n");

/**
 * Every candidate the corpus yields when nothing is tracked yet.
 *
 * `quote` is the ANCHORABLE source slice and defaults to `text` — they differ
 * only where inline markdown does, because the quote is the document's own
 * bytes (emphasis included) while `text` is what a reader sees.
 */
const EXPECTED: readonly {
  text: string;
  source: string;
  heading: string;
  line: number;
  quote?: string;
}[] = [
  {
    text: "Ship the merge rewrite before or after the cloud cutover.",
    source: "section",
    heading: "open-questions",
    line: 12,
  },
  {
    text: "Who owns the migration runbook?",
    source: "section",
    heading: "open-questions",
    line: 13,
  },
  {
    text: "Do we need a second reviewer on every sync change?",
    source: "section",
    heading: "open-questions",
    line: 16,
  },
  {
    text: "Should we cap the retry budget at five?",
    source: "interrogative",
    heading: "design",
    line: 20,
  },
  {
    // D3's emphasised prefix form. `text` is what a reader sees; `quote` keeps
    // the emphasis, because the anchor is the document's bytes.
    text: "Q: Does the badge count resolved questions too?",
    quote: "**Q:** Does the badge count resolved questions too?",
    source: "prefix",
    heading: "design",
    line: 35,
  },
  {
    text: "Q: Which host serves the questions route?",
    source: "prefix",
    heading: "design",
    line: 39,
  },
  {
    text: "TBD: whether the cap is per document or per workspace.",
    source: "prefix",
    heading: "design",
    line: 41,
  },
  {
    text: TRACKED_ANCHOR,
    source: "interrogative",
    heading: "tracked-already",
    line: 49,
  },
];

describe("detectEmbeddedQuestions: the rule table and its exclusions", () => {
  it("returns exactly the spec's candidates, in document order, with their sources", () => {
    const { candidates, truncated } = detectEmbeddedQuestions(CORPUS, { existingAnchors: [] });

    expect(truncated).toBe(false);
    expect(
      candidates.map((c) => ({
        text: c.text,
        source: c.source,
        heading: c.heading?.slug,
        line: c.line,
      }))
    ).toEqual(EXPECTED.map(({ quote: _quote, ...rest }) => rest));
    // The quote is the anchorable source slice — the item's text with its
    // bullet stripped, but its inline markdown intact.
    expect(candidates.map((c) => c.quote)).toEqual(EXPECTED.map((e) => e.quote ?? e.text));
    // …and "anchorable" is not a figure of speech: every quote is the raw
    // document's own bytes, ending exactly at its `spliceByteOffset`.
    for (const c of candidates) {
      expect(CORPUS.includes(c.quote)).toBe(true);
    }
  });

  it("excludes a link-only bullet sitting INSIDE an Open questions list", () => {
    // Under a questions heading every prose unit is a candidate, so nothing
    // but the prose gate stands between a table-of-contents bullet and a row
    // offering to track it. The gate runs per UNIT, with the bullet attached.
    const quotes = detectEmbeddedQuestions(CORPUS, { existingAnchors: [] }).candidates.map(
      (c) => c.quote
    );
    expect(quotes.some((q) => q.includes("The cutover runbook"))).toBe(false);
  });

  it("a bold metadata line is not a question, but a bold Q: prefix is", () => {
    const texts = detectEmbeddedQuestions(CORPUS, { existingAnchors: [] }).candidates.map(
      (c) => c.text
    );
    expect(texts).not.toContain("Status: Draft for review");
    expect(texts).toContain("Q: Does the badge count resolved questions too?");
  });

  it("excludes the shapes the spec names, each for its own reason", () => {
    const texts = detectEmbeddedQuestions(CORPUS, { existingAnchors: [] }).candidates.map(
      (c) => c.text
    );

    // A "?" sentence with more prose after it in the same paragraph.
    expect(texts.some((t) => t.includes("Was that enough?"))).toBe(false);
    // A heading is a title.
    expect(texts).not.toContain("Why now?");
    // Fenced code, table rows, blockquotes, link-only lines.
    expect(texts.some((t) => t.includes("Is this a question?"))).toBe(false);
    expect(texts.some((t) => t.includes("Required?"))).toBe(false);
    expect(texts.some((t) => t.includes("Do we even need this?"))).toBe(false);
    expect(texts.some((t) => t.includes("Read the ADR"))).toBe(false);
    // Under an FAQ heading the questions are answered right below.
    expect(texts.some((t) => t.includes("What happens when the daemon is down?"))).toBe(false);
    // Prose that simply is not a question.
    expect(texts).not.toContain("The window closes in Q3.");
  });

  it("drops a candidate already carried by a question marker's anchor", () => {
    const tracked = detectEmbeddedQuestions(CORPUS, { existingAnchors: [TRACKED_ANCHOR] });

    expect(tracked.candidates.map((c) => c.text)).toEqual(
      EXPECTED.filter((e) => e.text !== TRACKED_ANCHOR).map((e) => e.text)
    );
    // Tracked once is tracked: the de-dup is by quote, so the id of the
    // surviving rows is unchanged by it.
    const untracked = detectEmbeddedQuestions(CORPUS, { existingAnchors: [] });
    expect(tracked.candidates.map((c) => c.id)).toEqual(
      untracked.candidates.filter((c) => c.text !== TRACKED_ANCHOR).map((c) => c.id)
    );
  });

  it("de-dups by containment, not only exact equality", () => {
    // The anchor a marker records can be a longer slice than the sentence the
    // scan picked up (or a shorter one, once prose around it is edited).
    const longer = `Prefixed. ${TRACKED_ANCHOR} And trailing prose.`;
    expect(
      detectEmbeddedQuestions(CORPUS, { existingAnchors: [longer] }).candidates.map((c) => c.text)
    ).not.toContain(TRACKED_ANCHOR);
  });
});

describe("detectEmbeddedQuestions: offsets anchor a marker", () => {
  it("ends each quote at spliceByteOffset in the ORIGINAL content", () => {
    const { candidates } = detectEmbeddedQuestions(CORPUS, { existingAnchors: [] });
    expect(candidates.length).toBeGreaterThan(0);

    for (const c of candidates) {
      expect(CORPUS.slice(c.spliceByteOffset - c.quote.length, c.spliceByteOffset)).toBe(c.quote);
    }
  });

  it("counts UTF-16 code units, not UTF-8 bytes — the field name is a misnomer", () => {
    const first = detectEmbeddedQuestions(CORPUS, { existingAnchors: [] }).candidates[0];
    expect(first).toBeDefined();
    if (first === undefined) return;

    const prefix = CORPUS.slice(0, first.spliceByteOffset);
    // The fixture's multibyte prose sits BEFORE every candidate, so a byte
    // count and a code-unit count have to disagree here. If they ever agree,
    // this test has stopped testing anything.
    expect(Buffer.byteLength(prefix, "utf8")).toBeGreaterThan(first.spliceByteOffset);
    // And the JS-string offset is the correct one.
    expect(CORPUS.slice(first.spliceByteOffset - first.quote.length, first.spliceByteOffset)).toBe(
      first.quote
    );
  });

  it("reports 1-based line numbers into the original content", () => {
    const lines = CORPUS.split("\n");
    for (const c of detectEmbeddedQuestions(CORPUS, { existingAnchors: [] }).candidates) {
      expect(lines[c.line - 1]).toContain(c.quote);
    }
  });
});

describe("detectEmbeddedQuestions: ids", () => {
  it("is stable across edits elsewhere in the document", () => {
    const edited = CORPUS.replace("The window closes in Q3.", "The window closes in Q4, probably.");
    const before = detectEmbeddedQuestions(CORPUS, { existingAnchors: [] }).candidates;
    const after = detectEmbeddedQuestions(edited, { existingAnchors: [] }).candidates;
    expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id));
  });

  it("changes when the candidate's own heading changes", () => {
    const moved = CORPUS.replace("## Design", "## Design notes");
    const before = detectEmbeddedQuestions(CORPUS, { existingAnchors: [] }).candidates;
    const after = detectEmbeddedQuestions(moved, { existingAnchors: [] }).candidates;
    const pick = (cs: typeof before): string | undefined =>
      cs.find((c) => c.text === "Should we cap the retry budget at five?")?.id;
    expect(pick(after)).toBeDefined();
    expect(pick(after)).not.toBe(pick(before));
  });
});

describe("detectEmbeddedQuestions: the 50-candidate cap", () => {
  /** A document of `n` distinct interrogative bullets under one heading. */
  function manyQuestions(n: number): string {
    const bullets: string[] = [];
    for (let i = 0; i < n; i += 1) bullets.push(`- Should we do thing number ${i}?`);
    return ["## Design", "", ...bullets, ""].join("\n");
  }

  it("returns the first 50 in document order and flags truncation", () => {
    const over = detectEmbeddedQuestions(manyQuestions(QUESTION_CANDIDATE_CAP + 7), {
      existingAnchors: [],
    });
    expect(over.candidates).toHaveLength(QUESTION_CANDIDATE_CAP);
    expect(over.truncated).toBe(true);
    expect(over.candidates[0]?.text).toBe("Should we do thing number 0?");
    expect(over.candidates[QUESTION_CANDIDATE_CAP - 1]?.text).toBe(
      `Should we do thing number ${QUESTION_CANDIDATE_CAP - 1}?`
    );
  });

  it("does not flag truncation at exactly the cap", () => {
    const exact = detectEmbeddedQuestions(manyQuestions(QUESTION_CANDIDATE_CAP), {
      existingAnchors: [],
    });
    expect(exact.candidates).toHaveLength(QUESTION_CANDIDATE_CAP);
    expect(exact.truncated).toBe(false);
  });

  it("counts only candidates a person can act on — tracked ones never fill the cap", () => {
    // 60 questions, 10 of them already tracked: the de-dup runs BEFORE the
    // cap, so 50 actionable rows survive and nothing is truncated. Were the
    // cap applied first, 10 of the 50 returned rows would be tracked ones and
    // the reader would be shown fewer asks than the document actually holds.
    const anchors: string[] = [];
    for (let i = 0; i < 10; i += 1) anchors.push(`Should we do thing number ${i}?`);
    const res = detectEmbeddedQuestions(manyQuestions(QUESTION_CANDIDATE_CAP + 10), {
      existingAnchors: anchors,
    });
    expect(res.candidates).toHaveLength(QUESTION_CANDIDATE_CAP);
    expect(res.truncated).toBe(false);
    expect(res.candidates[0]?.text).toBe("Should we do thing number 10?");
  });
});

describe("detectEmbeddedQuestions: totality and block agreement", () => {
  it("is total over degenerate input", () => {
    for (const input of ["", "\n\n\n", "   ", "```\nunclosed\n", "<!-- never closed"]) {
      expect(detectEmbeddedQuestions(input, { existingAnchors: [] })).toEqual({
        candidates: [],
        truncated: false,
      });
    }
  });

  it("splits blocks exactly as paragraphs(dropCommentBlocks(…)) does", () => {
    // The header comment promises this: `proseBlocks` re-scans the block split
    // only to keep a cursor, so it must never drift from the map's own split.
    for (const doc of [CORPUS, CORPUS.replace(/\n/gu, "\r\n")]) {
      expect(proseBlocks(doc).map((b) => b.text.replace(/\r/gu, ""))).toEqual(
        paragraphs(dropCommentBlocks(doc)).map((p) => p.replace(/\r/gu, ""))
      );
    }
  });

  it("does not mutate its input", () => {
    const copy = `${CORPUS}`;
    detectEmbeddedQuestions(CORPUS, { existingAnchors: [TRACKED_ANCHOR] });
    expect(CORPUS).toBe(copy);
  });
});
