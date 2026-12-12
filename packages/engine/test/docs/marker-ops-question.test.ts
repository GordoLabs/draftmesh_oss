/**
 * `computeAddMarker` for `type:"question"` — spec D1's validation (issue #250).
 *
 * These caps are stated by the web composer to the author, but they are
 * ENFORCED here, which is the only place every producer passes through: the
 * composer, `ask_question` over MCP, and a hand-rolled POST alike. A test that
 * only drove the composer would leave the other two free.
 */
import { describe, it, expect } from "vitest";
import { parseMarkers } from "@draftmesh/contracts";
import type { QuestionPayload } from "@draftmesh/contracts";
import {
  QUESTION_OPTIONS_MAX,
  QUESTION_OPTION_MAX_CHARS,
  computeAddMarker,
} from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";

const DOC = "# Plan\n\nShip the sync engine by Q3.\n";
const QUOTE = "Ship the sync engine by Q3.";

const ALICE: AuthorStamp = {
  marker: { author: "Alice", principalId: "01ALICE", principalKind: "user" },
  commitAuthor: { name: "Alice", email: "alice@e.local" },
  usedFallback: true,
};

function askBody(payload: unknown): AddMarkerBody {
  return {
    type: "question",
    baseVersionId: "v-base",
    anchor: { quote: QUOTE, spliceByteOffset: DOC.indexOf(QUOTE) + QUOTE.length },
    payload,
  } as AddMarkerBody;
}

function ask(payload: unknown) {
  return computeAddMarker(DOC, askBody(payload), ALICE, "plan.md");
}

/** The question as it was actually written into the document's bytes. */
function writtenPayload(content: string): QuestionPayload {
  const annotations = parseMarkers(content).annotations;
  const question = annotations.find((a) => a.type === "question");
  if (question === undefined) throw new Error("no question marker was written");
  return question.payload as QuestionPayload;
}

describe("computeAddMarker: a question must be answerable", () => {
  it("writes a question with a prompt", () => {
    const result = ask({ prompt: "Q2 or Q3?" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.marker.type).toBe("question");
    expect(writtenPayload(result.newContent).prompt).toBe("Q2 or Q3?");
  });

  it("refuses an empty or whitespace-only prompt, as a comment's empty text is refused", () => {
    for (const prompt of ["", "   ", "\n\t "]) {
      const result = ask({ prompt });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("bad_request");
    }
  });

  it("refuses a missing or non-string prompt", () => {
    for (const payload of [{}, { prompt: 7 }, { prompt: null }, { options: ["a"] }]) {
      const result = ask(payload);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("bad_request");
    }
  });

  it("stores the prompt untrimmed — the trim is the emptiness test, not a rewrite", () => {
    const result = ask({ prompt: "  Q2 or Q3?  " });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(writtenPayload(result.newContent).prompt).toBe("  Q2 or Q3?  ");
  });
});

describe("computeAddMarker: a question's choices", () => {
  it("keeps options in order when they are within the caps", () => {
    const result = ask({ prompt: "When?", options: ["Q2", "Q3", "Q4"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(writtenPayload(result.newContent).options).toEqual(["Q2", "Q3", "Q4"]);
  });

  it("trims each option, drops blanks, and collapses duplicates", () => {
    const result = ask({
      prompt: "When?",
      options: ["  Q2  ", "", "Q3", "   ", "Q2", "Q3 "],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(writtenPayload(result.newContent).options).toEqual(["Q2", "Q3"]);
  });

  it("accepts exactly the cap, and refuses one more", () => {
    const atCap = Array.from({ length: QUESTION_OPTIONS_MAX }, (_, i) => `opt ${i}`);
    const ok = ask({ prompt: "Which?", options: atCap });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(writtenPayload(ok.newContent).options).toHaveLength(QUESTION_OPTIONS_MAX);

    const over = ask({ prompt: "Which?", options: [...atCap, "one too many"] });
    expect(over.ok).toBe(false);
    if (over.ok) return;
    expect(over.code).toBe("bad_request");
  });

  it("counts options AFTER blanks and duplicates go, so an unseeable blank line is not a refusal", () => {
    const nine = Array.from({ length: QUESTION_OPTIONS_MAX }, (_, i) => `opt ${i}`);
    const result = ask({ prompt: "Which?", options: [...nine, "   ", "opt 0"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(writtenPayload(result.newContent).options).toHaveLength(QUESTION_OPTIONS_MAX);
  });

  it("accepts an option at the length cap and refuses one over it", () => {
    const exact = "x".repeat(QUESTION_OPTION_MAX_CHARS);
    const ok = ask({ prompt: "Which?", options: [exact] });
    expect(ok.ok).toBe(true);

    const over = ask({ prompt: "Which?", options: ["fine", "y".repeat(QUESTION_OPTION_MAX_CHARS + 1)] });
    expect(over.ok).toBe(false);
    if (over.ok) return;
    expect(over.code).toBe("bad_request");
  });

  it("measures the length cap after trimming", () => {
    const padded = ` ${"x".repeat(QUESTION_OPTION_MAX_CHARS)} `;
    const result = ask({ prompt: "Which?", options: [padded] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(writtenPayload(result.newContent).options).toEqual(["x".repeat(QUESTION_OPTION_MAX_CHARS)]);
  });

  it("refuses a non-array options", () => {
    const result = ask({ prompt: "Which?", options: "Q2\nQ3" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("bad_request");
  });

  it("omits options entirely when every line was blank", () => {
    const result = ask({ prompt: "Which?", options: ["", "  "] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(writtenPayload(result.newContent).options).toBeUndefined();
  });

  it("keeps payload.kind so a tracked detector candidate stays attributable", () => {
    const result = ask({ prompt: "Do we ship behind a flag?", kind: "heuristic" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(writtenPayload(result.newContent).kind).toBe("heuristic");
  });

  it("drops keys the question payload does not define", () => {
    const result = ask({ prompt: "Which?", questionId: "q9", selected: ["Q2"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The host-owned #741 D13 context stamp is the only other thing written.
    const { versionId: _v, blockHash: _b, ...rest } = writtenPayload(result.newContent) as unknown as Record<string, unknown>;
    expect(rest).toEqual({ prompt: "Which?" });
  });
});

describe("computeAddMarker: a question does not change the other types", () => {
  it("still refuses an empty comment and still accepts a comment with text", () => {
    const empty = computeAddMarker(
      DOC,
      { ...askBody({ text: "  " }), type: "comment" },
      ALICE,
      "plan.md"
    );
    expect(empty.ok).toBe(false);

    const ok = computeAddMarker(
      DOC,
      { ...askBody({ text: "looks right" }), type: "comment" },
      ALICE,
      "plan.md"
    );
    expect(ok.ok).toBe(true);
  });
});
