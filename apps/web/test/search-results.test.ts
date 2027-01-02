import { describe, expect, it } from "vitest";
import { mergeDocumentHits, relatedHits } from "../src/workspaces/search-results";

const docs = [
  { path: "a/plan.md", title: "Launch plan" },
  { path: "b/notes.md", title: "Notes" },
  { path: "c/people-and-land.md" },
];
const hit = (path: string, offset?: number) => ({ path, score: 1, ...(offset !== undefined ? { offset } : {}) });

describe("mergeDocumentHits", () => {
  const merged = mergeDocumentHits({
    ws: "w",
    query: "plan",
    docs,
    nameHits: [hit("c/people-and-land.md"), hit("a/plan.md")],
    textHits: [hit("b/notes.md", 7), hit("a/plan.md", 3)],
  });

  it("puts whole-word names first, then text, then names that only share the letters", () => {
    expect(merged.map((r) => [r.path, r.tier])).toEqual([
      ["a/plan.md", 1],
      ["b/notes.md", 2],
      ["c/people-and-land.md", 3],
    ]);
  });

  it("opens a document found both ways at the text match", () => {
    expect(merged[0]).toMatchObject({ title: "Launch plan", hit: { offset: 3 } });
  });

  it("leaves documents already shown out of Related", () => {
    expect(relatedHits("w", docs, [hit("a/plan.md"), hit("x.md")], merged).map((r) => r.path)).toEqual(["x.md"]);
  });
});
