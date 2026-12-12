// Issue #1188 decision 7: a question row on Home and in the bell shows the
// prompt's first line — projected, then picked, then clamped.

import { describe, expect, it } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { questionFirstLine } from "../src/inbox/inbox-item-view";
import { marker } from "./helpers";

const q = (prompt: unknown): Annotation =>
  marker({ type: "question", payload: { prompt } as unknown as Annotation["payload"] });

describe("questionFirstLine", () => {
  it("returns the first non-empty line of a multi-line prompt", () => {
    expect(questionFirstLine(q("\n\nWhich region do we deploy to?\nWe have two options."))).toBe(
      "Which region do we deploy to?"
    );
  });

  it("strips markdown from the line", () => {
    expect(questionFirstLine(q("## Should we use **Fly.io** or `Render`?\nmore"))).toBe(
      "Should we use Fly.io or Render?"
    );
  });

  it("skips a leading fenced block and returns the prose after it", () => {
    expect(questionFirstLine(q("```ts\nconst x = 1\n```\nIs this right?"))).toBe("Is this right?");
  });

  it("returns null for a fenced-code-only prompt", () => {
    expect(questionFirstLine(q("```\nconst x = 1\n```"))).toBeNull();
  });

  it("clamps a long line to 120 characters", () => {
    const line = questionFirstLine(q("word ".repeat(60)));
    expect(line).not.toBeNull();
    expect(line!.length).toBeLessThanOrEqual(120);
  });

  it("returns null for a non-question marker", () => {
    expect(
      questionFirstLine(marker({ payload: { prompt: "Hi?" } as unknown as Annotation["payload"] }))
    ).toBeNull();
  });

  it("returns null for a non-string or missing prompt", () => {
    expect(questionFirstLine(q(42))).toBeNull();
    expect(questionFirstLine(q(undefined))).toBeNull();
    expect(questionFirstLine(q(""))).toBeNull();
    expect(
      questionFirstLine(marker({ type: "question", payload: null as unknown as Annotation["payload"] }))
    ).toBeNull();
  });
});
