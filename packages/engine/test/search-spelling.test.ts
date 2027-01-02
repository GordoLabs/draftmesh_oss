import { describe, expect, it } from "vitest";
import { createSpellingCorrector, typoDistance } from "../src/docs/search-spelling.js";

const correct = (terms: string[], ...texts: string[]): string | null => {
  const corrector = createSpellingCorrector(terms);
  for (const text of texts) corrector.read(text);
  return corrector.corrected();
};

describe("typoDistance", () => {
  it("counts a swap of neighbours as one typo and stops past the limit", () => {
    expect(typoDistance("postgres", "postgres", 2)).toBe(0);
    expect(typoDistance("recieve", "receive", 2)).toBe(1);
    expect(typoDistance("postgress", "postgres", 2)).toBe(1);
    expect(typoDistance("cat", "elephant", 2)).toBeGreaterThan(2);
  });
});

describe("createSpellingCorrector", () => {
  it("corrects to a word that is there, and keeps the words that are right", () => {
    expect(correct(["postgress", "metadata"], "we use postgres for metadata")).toBe("postgres metadata");
  });
  it("prefers the nearer word, then the one more documents use", () => {
    expect(correct(["pricng"], "pricing", "prices")).toBe("pricing");
    expect(correct(["tesk"], "test", "task task task", "test")).toBe("test");
  });
  it("leaves short words and words with nothing near alone", () => {
    expect(createSpellingCorrector(["abc"]).worthTrying).toBe(false);
    expect(correct(["zzzzzz"], "nothing like it")).toBeNull();
  });
  it("has nothing to correct when every word is there", () => {
    expect(correct(["postgres"], "postgres")).toBeNull();
  });
});
