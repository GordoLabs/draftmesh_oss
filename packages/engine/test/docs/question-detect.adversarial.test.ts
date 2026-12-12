/**
 * ADVERSARIAL probes against `detectEmbeddedQuestions` (issue #250, spec D3)
 * and the anchor it hands the write path.
 *
 * Sibling to `question-detect.test.ts`, which pins the rule table over one
 * whole fixture. This file attacks the SEAMS instead — the places where the
 * scan's own coordinates, the heading scan's coordinates and the raw document's
 * coordinates have to agree, and where a candidate becomes a marker:
 *
 *   * the offset survives a track → `computeAddMarker` round trip, including
 *     when the same sentence occurs twice (the wrong occurrence is a marker on
 *     the wrong paragraph, which no later read can detect);
 *   * CRLF documents, astral-plane characters, marker-carrying paragraphs;
 *   * the block scan's fence/comment rules vs. the heading scan's;
 *   * degenerate input (empty, markers only, no trailing newline).
 *
 * Everything here is hermetic — inline fixtures only.
 */
import { describe, it, expect } from "vitest";
import {
  QUESTION_CANDIDATE_CAP,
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

/** Track a candidate exactly as the route's clients do: quote + offset verbatim. */
function track(content: string, candidate: QuestionCandidate) {
  return computeAddMarker(
    content,
    {
      baseVersionId: "v1",
      type: "question",
      anchor: { quote: candidate.quote, spliceByteOffset: candidate.spliceByteOffset },
      payload: { prompt: candidate.text, kind: "heuristic" },
    },
    STAMP,
    "doc.md"
  );
}

describe("offsets survive the track → computeAddMarker round trip", () => {
  it("every candidate's quote ends exactly at its spliceByteOffset in the RAW document", () => {
    const content = [
      "# Rollout — résumé 🚀 of the plan",
      "",
      "## Open questions",
      "",
      "- Do we ship behind a flag?",
      "- Who owns the runbook — Raj or Elena?",
      "",
      "Naïve caching bought a week. Should we keep it?",
      "",
    ].join("\n");
    const candidates = detect(content);
    expect(candidates.length).toBeGreaterThan(0);
    for (const c of candidates) {
      expect(content.slice(c.spliceByteOffset - c.quote.length, c.spliceByteOffset)).toBe(c.quote);
    }
  });

  it("astral-plane characters do not shift the offset (UTF-16 units, not bytes)", () => {
    // 𝔘 is a surrogate PAIR: 2 UTF-16 units, 4 UTF-8 bytes. An implementation
    // that counted code POINTS or bytes lands somewhere else entirely.
    const content = ["# 𝔘𝔫𝔦𝔠𝔬𝔡𝔢 🚀 header", "", "## Open questions", "", "- Do we ship it?", ""].join(
      "\n"
    );
    const c = detect(content)[0] as QuestionCandidate;
    expect(c.quote).toBe("Do we ship it?");
    expect(content.slice(c.spliceByteOffset - c.quote.length, c.spliceByteOffset)).toBe(c.quote);
    // Prove the fixture actually exercises the distinction rather than being ASCII.
    expect(Buffer.byteLength(content.slice(0, c.spliceByteOffset), "utf8")).toBeGreaterThan(
      c.spliceByteOffset
    );
    expect([...content.slice(0, c.spliceByteOffset)].length).toBeLessThan(c.spliceByteOffset);
  });

  it("tracking a candidate produces a NON-orphaned marker whose anchor is the sentence", () => {
    const content = ["## Open questions", "", "- Do we ship behind a flag?", ""].join("\n");
    const c = detect(content)[0] as QuestionCandidate;
    const res = track(content, c);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.orphaned).toBe(false);
    expect(res.marker.anchor).toBe("Do we ship behind a flag?");
    expect(res.marker.type).toBe("question");
  });

  it("a quote that occurs TWICE anchors on the occurrence the candidate came from", () => {
    // The same sentence under two different headings: two candidates (the id
    // hashes the heading slug), and each must bind its own copy.
    const line = "Should we ship behind a flag?";
    const content = [
      "## Open questions for storage",
      "",
      `- ${line}`,
      "",
      "## Open questions for web",
      "",
      `- ${line}`,
      "",
    ].join("\n");
    const candidates = detect(content);
    expect(candidates.length).toBe(2);
    const [first, second] = candidates as [QuestionCandidate, QuestionCandidate];
    expect(first.id).not.toBe(second.id);
    expect(first.spliceByteOffset).toBeLessThan(second.spliceByteOffset);

    const res = track(content, first);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.orphaned).toBe(false);
    // The marker must sit in the FIRST section, i.e. before the second heading.
    const markerAt = res.newContent.indexOf("<!-- @draftmesh");
    expect(markerAt).toBeGreaterThan(-1);
    expect(markerAt).toBeLessThan(res.newContent.indexOf("## Open questions for web"));
  });

  it("a CRLF document yields quotes that are the file's own bytes and re-anchor exactly", () => {
    const content = [
      "## Open questions",
      "",
      "- Do we ship behind a flag?",
      "",
      "A paragraph that wraps across two source lines and asks whether we",
      "should keep the cache?",
      "",
    ].join("\r\n");
    const candidates = detect(content);
    expect(candidates.map((c) => c.source)).toEqual(["section", "section"]);
    for (const c of candidates) {
      expect(content.slice(c.spliceByteOffset - c.quote.length, c.spliceByteOffset)).toBe(c.quote);
      const res = track(content, c);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.orphaned).toBe(false);
    }
    // The wrapped paragraph's quote carries the file's own CRLF, not a "\n".
    const wrapped = candidates[1] as QuestionCandidate;
    expect(wrapped.quote).toContain("\r\n");
  });
});

describe("the block scan's exclusions hold at their boundaries", () => {
  it("a heading INSIDE a fence never opens a questions section", () => {
    const content = [
      "# Doc",
      "",
      "```md",
      "## Open questions",
      "- Should we ship?",
      "```",
      "",
      "An ordinary paragraph of prose that follows the example and asks nothing.",
      "",
    ].join("\n");
    expect(detect(content)).toEqual([]);
  });

  it("a fenced example nested in a list item hides its contents and does not swallow the list", () => {
    const content = [
      "## Open questions",
      "",
      "- Step one, which is prose.",
      "  ```sh",
      "  dm ask --what?",
      "  ```",
      "- Do we ship behind a flag?",
      "",
    ].join("\n");
    const texts = detect(content).map((c) => c.text);
    expect(texts).toContain("Do we ship behind a flag?");
    expect(texts.some((t) => t.includes("dm ask"))).toBe(false);
  });

  it("an FAQ subsection stops excluding at the next same-or-higher heading", () => {
    const content = [
      "## FAQ",
      "",
      "### How do I ship?",
      "",
      "You press the button and it ships, which is all there is to it.",
      "",
      "## Open questions",
      "",
      "- Do we ship behind a flag?",
      "",
    ].join("\n");
    expect(detect(content).map((c) => c.text)).toEqual(["Do we ship behind a flag?"]);
  });

  it("an FAQ heading suppresses its own subsections", () => {
    const content = [
      "## Frequently asked",
      "",
      "### Ordering",
      "",
      "- Does the daemon start first?",
      "",
    ].join("\n");
    expect(detect(content)).toEqual([]);
  });

  it("a table row and a blockquote inside a questions section are still excluded", () => {
    const content = [
      "## Open questions",
      "",
      "| Ask | Owner |",
      "| --- | --- |",
      "| Do we ship? | Raj |",
      "",
      "> Elena asked whether we should ship behind a flag?",
      "",
      "- Do we ship behind a flag?",
      "",
    ].join("\n");
    expect(detect(content).map((c) => c.text)).toEqual(["Do we ship behind a flag?"]);
  });

  it("a setext heading opens a questions section just as an ATX one does", () => {
    const content = ["Open questions", "==============", "", "- Do we ship behind a flag?", ""].join(
      "\n"
    );
    expect(detect(content).map((c) => c.text)).toEqual(["Do we ship behind a flag?"]);
  });

  it("the prefix rule fires after a bullet and after one emphasis run", () => {
    const content = [
      "# Doc",
      "",
      "Q: Do we ship behind a flag.",
      "",
      "**Q:** Who owns the runbook.",
      "",
      "TBD: pick the rollout window.",
      "",
      "[?] Is the cache still needed.",
      "",
      "TODO: decide the rollout window.",
      "",
      "An ordinary paragraph that opens with no prefix at all and asks nothing.",
      "",
    ].join("\n");
    expect(detect(content).map((c) => `${c.source}|${c.text}`)).toEqual([
      "prefix|Q: Do we ship behind a flag.",
      "prefix|Q: Who owns the runbook.",
      "prefix|TBD: pick the rollout window.",
      "prefix|[?] Is the cache still needed.",
      "prefix|TODO: decide the rollout window.",
    ]);
  });

  it("a rhetorical question mid-paragraph is skipped, its trailing question is not", () => {
    const rhetorical = "Was that enough? It was not, and the team regrouped around a smaller scope.";
    const real = "We shipped the cache last week. Should we keep it?";
    const content = ["# Doc", "", rhetorical, "", real, ""].join("\n");
    expect(detect(content).map((c) => c.text)).toEqual(["Should we keep it?"]);
  });
});

describe("markers already in the document", () => {
  it("a tracked question's own marker does not take its SIBLING bullets with it", () => {
    // A marker line next to the bullets must not let the strip fuse the
    // bullets either side into one unit, which would cost every remaining
    // candidate in the list its byte-exact quote.
    const before = [
      "## Open questions",
      "",
      "- Do we ship behind a flag?",
      "- Who owns the runbook?",
      "- What is the rollback plan?",
      "",
    ].join("\n");
    const first = detect(before)[0] as QuestionCandidate;
    const res = track(before, first);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.newContent).toContain('"type":"question"');
    // The marker sits on its own line between the first and second bullets
    // (indented into the first item by the #738 in-item writer). The block
    // scan must treat that line the way `dropCommentBlocks` does (skip it).
    expect(res.newContent.split("\n")[3]).toMatch(/^ {2}<!-- @draftmesh/u);
    // The two untouched bullets are still offered, and the tracked one is not.
    expect(detect(res.newContent, [first.quote]).map((c) => c.text)).toEqual([
      "Who owns the runbook?",
      "What is the rollback plan?",
    ]);
  });
});

describe("de-duplication against existing question markers", () => {
  it("drops a candidate an anchor already carries, exactly or as a longer slice", () => {
    const content = ["## Open questions", "", "- Do we ship behind a flag?", "- Who owns the runbook?", ""].join(
      "\n"
    );
    expect(detect(content).map((c) => c.text)).toEqual([
      "Do we ship behind a flag?",
      "Who owns the runbook?",
    ]);
    expect(detect(content, ["Do we ship behind a flag?"]).map((c) => c.text)).toEqual([
      "Who owns the runbook?",
    ]);
    // An anchor recorded on a LONGER slice is the same question.
    expect(
      detect(content, ["- Do we ship behind a flag?\n- Who owns the runbook?"]).map((c) => c.text)
    ).toEqual([]);
  });

  it("a SHORT unrelated anchor never empties the list (containment is one-directional)", () => {
    // A one-word anchor is an ordinary human selection. Treating a candidate
    // that CONTAINS it as tracked suppressed every sentence carrying the word.
    const content = ["## Open questions", "", "- Do we ship behind a flag?", "- Who owns the runbook?", ""].join(
      "\n"
    );
    expect(detect(content, ["ship"]).map((c) => c.text)).toEqual([
      "Do we ship behind a flag?",
      "Who owns the runbook?",
    ]);
  });
});

describe("degenerate input", () => {
  it("is total over empty, whitespace, marker-only and unterminated documents", () => {
    const marker =
      '<!-- @draftmesh{"v":1,"id":"m1","type":"comment","author":{"name":"Ada"},"at":"2026-09-11T10:00:00.000Z","status":"open","payload":{"text":"hi"}} -->';
    for (const input of ["", "\n", "   \n\t\n", marker, `${marker}\n${marker}`, "## Open questions"]) {
      expect(() => detect(input)).not.toThrow();
    }
    expect(detect("")).toEqual([]);
    expect(detect(marker)).toEqual([]);
  });

  it("finds a question on a final line with no trailing newline", () => {
    const content = "## Open questions\n\n- Do we ship behind a flag?";
    const c = detect(content)[0] as QuestionCandidate;
    expect(c.quote).toBe("Do we ship behind a flag?");
    expect(c.spliceByteOffset).toBe(content.length);
    expect(track(content, c).ok).toBe(true);
  });

  it("caps at 50 and reports truncation only when the cap is exceeded", () => {
    const body = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => `- Question number ${i} — should we do the thing?`);
    const atCap = detectEmbeddedQuestions(
      ["## Open questions", "", ...body(QUESTION_CANDIDATE_CAP), ""].join("\n"),
      { existingAnchors: [] }
    );
    expect(atCap.candidates).toHaveLength(QUESTION_CANDIDATE_CAP);
    expect(atCap.truncated).toBe(false);
    const over = detectEmbeddedQuestions(
      ["## Open questions", "", ...body(QUESTION_CANDIDATE_CAP + 5), ""].join("\n"),
      { existingAnchors: [] }
    );
    expect(over.candidates).toHaveLength(QUESTION_CANDIDATE_CAP);
    expect(over.truncated).toBe(true);
  });
});
