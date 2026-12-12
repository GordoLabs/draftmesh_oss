// @vitest-environment jsdom
//
// Issue #250 D4 — the questions route client: path building, field-by-field
// parsing, and the "null on ANY failure" contract the Needs-deciding block
// depends on to degrade silently.

import { describe, expect, it, vi } from "vitest";
import {
  fetchDocQuestions,
  parseDocQuestionsPage,
  parseQuestionCandidate,
  questionsPath,
} from "../src/workspaces/questions-store";

function wireCandidate(over?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "c1",
    text: "Should we ship on Friday?",
    line: 5,
    spliceByteOffset: 44,
    quote: "Should we ship on Friday?",
    heading: { text: "Notes", slug: "notes" },
    source: "interrogative",
    ...over,
  };
}

function wirePage(candidates: unknown[]): Record<string, unknown> {
  return {
    versionId: "V0",
    contentHash: "h",
    open: 1,
    resolved: 0,
    candidates,
    truncated: false,
  };
}

describe("questionsPath", () => {
  it("encodes each path segment separately so slashes survive", () => {
    expect(questionsPath("WS1", "notes/design doc.md")).toBe(
      "/v1/workspaces/WS1/docs/notes/design%20doc.md/questions"
    );
  });
});

describe("parseQuestionCandidate", () => {
  it("accepts a complete candidate", () => {
    expect(parseQuestionCandidate(wireCandidate())).toEqual({
      id: "c1",
      text: "Should we ship on Friday?",
      line: 5,
      spliceByteOffset: 44,
      quote: "Should we ship on Friday?",
      heading: { text: "Notes", slug: "notes" },
      source: "interrogative",
    });
  });

  it("keeps the candidate but drops a malformed heading — the section label is decoration", () => {
    const parsed = parseQuestionCandidate(wireCandidate({ heading: { text: 4 } }));
    expect(parsed).not.toBeNull();
    expect(parsed?.heading).toBeUndefined();
  });

  it.each([
    ["missing id", { id: undefined }],
    ["blank quote", { quote: "" }],
    ["negative offset", { spliceByteOffset: -1 }],
    ["fractional offset", { spliceByteOffset: 1.5 }],
    ["unknown source", { source: "vibes" }],
    ["non-string text", { text: 7 }],
  ])("rejects %s", (_label, over) => {
    expect(parseQuestionCandidate(wireCandidate(over))).toBeNull();
  });

  it("rejects a non-object", () => {
    expect(parseQuestionCandidate("nope")).toBeNull();
    expect(parseQuestionCandidate(null)).toBeNull();
  });
});

describe("parseDocQuestionsPage", () => {
  it("drops malformed rows rather than failing the page", () => {
    const page = parseDocQuestionsPage(wirePage([wireCandidate(), { id: "bad" }]));
    expect(page?.candidates).toHaveLength(1);
    expect(page?.candidates[0]?.id).toBe("c1");
  });

  it("reads truncated as a strict boolean", () => {
    expect(parseDocQuestionsPage(wirePage([]))?.truncated).toBe(false);
    expect(
      parseDocQuestionsPage({ ...wirePage([]), truncated: true })?.truncated
    ).toBe(true);
    // Anything that is not `true` is not truncated — never a truthy string.
    expect(parseDocQuestionsPage({ ...wirePage([]), truncated: "yes" })?.truncated).toBe(false);
  });

  it.each([
    ["candidates not an array", { candidates: {} }],
    ["missing versionId", { versionId: undefined }],
    ["open not a number", { open: "1" }],
  ])("rejects the whole page when %s", (_label, over) => {
    expect(parseDocQuestionsPage({ ...wirePage([]), ...over })).toBeNull();
  });
});

describe("fetchDocQuestions", () => {
  const signal = new AbortController().signal;

  it("returns the page on 200", async () => {
    const request = vi.fn(async () =>
      new Response(JSON.stringify(wirePage([wireCandidate()])), { status: 200 })
    );
    const page = await fetchDocQuestions(request as never, "WS", "a.md", signal);
    expect(page?.candidates).toHaveLength(1);
    expect(request).toHaveBeenCalledWith(
      "/v1/workspaces/WS/docs/a.md/questions",
      expect.objectContaining({ cache: "no-store" })
    );
  });

  it.each([404, 501, 500])("returns null on %i", async (status) => {
    const request = vi.fn(async () => new Response("{}", { status }));
    expect(await fetchDocQuestions(request as never, "WS", "a.md", signal)).toBeNull();
  });

  it("returns null on a transport throw", async () => {
    const request = vi.fn(async () => {
      throw new TypeError("network");
    });
    expect(await fetchDocQuestions(request as never, "WS", "a.md", signal)).toBeNull();
  });

  it("returns null on an unparseable body", async () => {
    const request = vi.fn(async () => new Response("not json", { status: 200 }));
    expect(await fetchDocQuestions(request as never, "WS", "a.md", signal)).toBeNull();
  });
});
