/**
 * Summary text (issue #774): a candidate paragraph as plain text through the
 * markdown parser, the sentence clamp, and the colon rule.
 */
import { describe, it, expect } from "vitest";
import {
  clampSummary,
  clampToSentences,
  introducesSomething,
  paragraphPlainText,
  WORKSPACE_MAP_SUMMARY_CHARS,
} from "../src/docs/summary-text.js";

describe("paragraphPlainText", () => {
  it("refuses every block that is not a paragraph", () => {
    expect(paragraphPlainText("- a list item that is long enough\n- and another one", [])).toBeUndefined();
    expect(paragraphPlainText("1. first step\n2. second step", [])).toBeUndefined();
    expect(paragraphPlainText("```\nconst code = 'a fenced block';\n```", [])).toBeUndefined();
    expect(paragraphPlainText("A setext heading\n===", [])).toBeUndefined();
    expect(paragraphPlainText("A setext heading\n---", [])).toBeUndefined();
    expect(paragraphPlainText("a | b\n--- | ---\n1 | 2", [])).toBeUndefined();
    expect(paragraphPlainText("[x]: https://x.example/secret", [])).toBeUndefined();
    expect(paragraphPlainText("<div>raw html block</div>", [])).toBeUndefined();
    expect(paragraphPlainText("---", [])).toBeUndefined();
  });

  it("refuses a badge row, bare or linked", () => {
    expect(paragraphPlainText("![a](a.svg) ![b](b.svg)", [])).toBeUndefined();
    expect(paragraphPlainText("[![CI](a.svg)](x) [![npm](b.svg)](y)", [])).toBeUndefined();
  });

  it("keeps image alt when the paragraph has other text", () => {
    expect(paragraphPlainText("The diagram ![flow chart](f.png) shows it.", [])).toBe(
      "The diagram flow chart shows it."
    );
  });

  it("accepts a paragraph and a blockquoted paragraph", () => {
    expect(paragraphPlainText("Hello **world**, this is _prose_ with ~~old~~ `code`.", [])).toBe(
      "Hello world, this is prose with old code."
    );
    expect(paragraphPlainText("> Quoted prose,\n> on two lines.", [])).toBe("Quoted prose, on two lines.");
  });

  it("keeps link text and drops URLs", () => {
    const text = paragraphPlainText("See [the docs](https://x.example/?token=SECRET) and <https://y.example/z> now.", []);
    expect(text).toBe("See the docs and https://y.example/z now.");
    expect(paragraphPlainText("See [the docs](https://x.example/SECRET \"title\").", [])).toBe("See the docs.");
  });

  it("resolves a reference link when its definition is passed, and leaves it literal when not", () => {
    expect(paragraphPlainText("Read [the guide][g] first.", ["[g]: https://x.example/SECRET"])).toBe(
      "Read the guide first."
    );
    expect(paragraphPlainText("Read [the guide][G] first.", ["[g]: https://x.example/SECRET"])).toBe(
      "Read the guide first."
    );
    expect(paragraphPlainText("Read [the guide][g] first.", [])).toBe("Read [the guide][g] first.");
  });

  it("decodes entities and escapes", () => {
    expect(paragraphPlainText("Fish &amp; chips, \\*not emphasis\\*.", [])).toBe("Fish & chips, *not emphasis*.");
  });

  it("keeps literal comment-like text the renderer shows, and drops a complete inline comment", () => {
    expect(paragraphPlainText("A stray <!-- opener mid-line, and more words after it.", [])).toBe(
      "A stray <!-- opener mid-line, and more words after it."
    );
    expect(paragraphPlainText("The pipeline goes source --> parse --> render.", [])).toBe(
      "The pipeline goes source --> parse --> render."
    );
    expect(paragraphPlainText("Before <!-- SECRET note --> after.", [])).toBe("Before after.");
  });

  it("cuts at an unclosed marker opener", () => {
    expect(paragraphPlainText('Prose sentence here.\n<!-- @draftmesh{"v":1,"text":"a > b" kept', [])).toBe(
      "Prose sentence here."
    );
    // A 4-space lazy continuation keeps the opener inside the paragraph as text.
    expect(paragraphPlainText('Prose sentence here.\n    <!-- @draftmesh{"v":1,"text":"a > b" kept', [])).toBe(
      "Prose sentence here."
    );
    expect(paragraphPlainText('Prose sentence here. @draftmesh{"v":1,"text":"secret"', [])).toBe(
      "Prose sentence here."
    );
    expect(paragraphPlainText('<!-- @draftmesh{"v":1,"text":"a > b" kept', [])).toBeUndefined();
    expect(paragraphPlainText('@draftmesh{"v":1,"text":"secret"} trailing words', [])).toBeUndefined();
  });

  it("keeps a bare URL in prose as visible text", () => {
    expect(paragraphPlainText("See https://x.example/docs for setup.", [])).toBe("See https://x.example/docs for setup.");
  });

  it("takes only the first block when a list interrupts the paragraph", () => {
    expect(paragraphPlainText("Two kinds of documents:\n- **[decisions/](d/)** — ADRs\n- reference", [])).toBe(
      "Two kinds of documents:"
    );
  });

  it("drops footnote calls", () => {
    expect(paragraphPlainText("A claim[^1] stands.", ["[^1]: SECRET footnote"])).toBe("A claim stands.");
  });

  it("returns undefined for a paragraph with no text", () => {
    expect(paragraphPlainText("<!-- only a comment --> <span></span>", [])).toBeUndefined();
  });
});

describe("clampToSentences", () => {
  const sentence = (n: number): string =>
    `Sentence number ${n} carries a handful of ordinary words to fill out its length nicely.`;

  it("returns text within the cap unchanged", () => {
    const text = `${sentence(1)} ${sentence(2)}`;
    expect(text.length).toBeLessThanOrEqual(WORKSPACE_MAP_SUMMARY_CHARS);
    expect(clampToSentences(text)).toBe(text);
  });

  it("keeps whole sentences that fit and drops one that would overflow", () => {
    const text = `${sentence(1)} ${sentence(2)} ${sentence(3)}`;
    expect(text.length).toBeGreaterThan(WORKSPACE_MAP_SUMMARY_CHARS);
    expect(clampToSentences(text)).toBe(`${sentence(1)} ${sentence(2)}`);
  });

  it("word-clamps a first sentence longer than the cap", () => {
    const text = `${"word ".repeat(60).trim()}. Next.`;
    const out = clampToSentences(text);
    expect(out).toBe(clampSummary(text));
    expect(out.endsWith("…")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(WORKSPACE_MAP_SUMMARY_CHARS + 1);
  });

  it.each(["e.g.", "i.e.", "etc.", "vs.", "cf.", "E.G."])("does not end a sentence at %s", (abbr) => {
    const filler = "and then the sentence keeps going with many more plain words ".repeat(4).trim();
    const text = `An opening clause long enough to clear the fragment floor (${abbr} Something) ${filler}`;
    expect(text.length).toBeGreaterThan(WORKSPACE_MAP_SUMMARY_CHARS);
    expect(clampToSentences(text)).toBe(clampSummary(text));
  });

  it("does not end a sentence before a lowercase word", () => {
    const filler = "and then the sentence keeps going with many more plain words ".repeat(4).trim();
    const text = `An opening clause long enough to clear the fragment floor in v2. then ${filler}`;
    expect(clampToSentences(text)).toBe(clampSummary(text));
  });

  it("falls back to the word clamp for a short fragment", () => {
    const filler = "and then the text keeps going with many more plain words ".repeat(5).trim();
    expect(clampToSentences(`Short one. ${filler}`)).toBe(clampSummary(`Short one. ${filler}`));
    // Over 40 characters but under 6 words is a fragment too.
    const fewWords = `Supercalifragilistic extraordinarily-hyphenated. ${filler}`;
    expect(clampToSentences(fewWords)).toBe(clampSummary(fewWords));
  });

  it("keeps the root README's 66-character first sentence exactly", () => {
    const text =
      "Product context, decisions, requirements, and specs for DraftMesh. Consolidated 2026-08-15 from the retired draftmesh-context repo and the .draftmesh/ Builder artifact tree, and from the example-repo/docs/ tree that briefly held them — this workspace, read and written through DraftMesh itself, is now the home for the why and the what. That is deliberate dogfooding.";
    expect(clampToSentences(text)).toBe("Product context, decisions, requirements, and specs for DraftMesh.");
  });
});

describe("introducesSomething", () => {
  it("turns a trailing colon into an ellipsis", () => {
    expect(introducesSomething("Two kinds of documents, deliberately separated:")).toBe(
      "Two kinds of documents, deliberately separated…"
    );
    expect(introducesSomething("No colon here.")).toBe("No colon here.");
    expect(introducesSomething("A colon: in the middle")).toBe("A colon: in the middle");
  });
});
