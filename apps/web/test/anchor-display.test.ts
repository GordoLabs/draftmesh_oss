/**
 * Issue #208 part C — `anchorDisplayText`, the display-only projection of a
 * stored anchor quote.
 *
 * The stored quote stays the RAW source slice (re-anchoring searches source),
 * so everything asserted here is about what a HUMAN is shown: no `**`, no list
 * bullets, no marker bytes, one line.
 */
import { describe, it, expect } from "vitest";
import {
  anchorDisplayText,
  stripInlineMarkdown,
  stripMarkerBytesForDisplay,
  tableCellDisplayText,
} from "../src/workspaces/anchor-display";
import { stripInlineMarkdown as reExported } from "../src/editor/pm/suggestion-spans";

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"private note"}} -->';

describe("stripInlineMarkdown (moved here; suggestion-spans re-exports it)", () => {
  it("is the same function suggestion-spans still exports", () => {
    expect(reExported).toBe(stripInlineMarkdown);
  });

  it("keeps its documented conservative behaviour", () => {
    expect(stripInlineMarkdown("a **bold** word")).toBe("a bold word");
    expect(stripInlineMarkdown("keep foo_bar as_is")).toBe("keep foo_bar as_is");
  });
});

describe("stripMarkerBytesForDisplay", () => {
  it("removes a complete envelope and leaves a space so words do not fuse", () => {
    expect(stripMarkerBytesForDisplay(`left${MARKER}right`)).toBe("left right");
  });

  // HALF an envelope is deliberately left alone. A stored anchor's endpoints
  // are rendered-text positions, so a quote never starts or ends inside one —
  // whereas `-->` and `<!--` in prose are real (an entire acceptance scenario
  // in docs/archive is about them), and "drop everything before the first
  // `-->`" throws the words in front of it away.
  it("leaves a lone `-->` in prose alone, and every word before it", () => {
    const quote = "2. use the `*` operator --> carefully";
    expect(stripMarkerBytesForDisplay(quote)).toBe(quote);
    // (the inline-code delimiters and the bare `*` go the way they always do —
    // what matters is that "use the … operator" is still in front of the arrow)
    expect(anchorDisplayText(quote)).toBe("use the operator --> carefully");
  });

  it("leaves a lone `<!--` in prose alone, and every word after it", () => {
    const quote = "Grep the file for <!-- to count the envelopes by hand";
    expect(stripMarkerBytesForDisplay(quote)).toBe(quote);
  });

  it("leaves prose that merely mentions an arrow alone", () => {
    expect(stripMarkerBytesForDisplay("a -> b")).toBe("a -> b");
  });
});

describe("anchorDisplayText", () => {
  it("drops the bold syntax four personas saw in every quoted anchor", () => {
    // The literal complaint: `R3.** Invitations sent during setup…`.
    expect(anchorDisplayText("R3.** Invitations sent during setup are d")).toBe(
      "R3. Invitations sent during setup are d"
    );
    expect(anchorDisplayText("**R3.** Invitations")).toBe("R3. Invitations");
  });

  it("drops a leading list bullet, ordered number or task box", () => {
    expect(anchorDisplayText("- **R1.** A new admin can complete setup")).toBe(
      "R1. A new admin can complete setup"
    );
    expect(anchorDisplayText("* starred item")).toBe("starred item");
    expect(anchorDisplayText("+ plus item")).toBe("plus item");
    expect(anchorDisplayText("3. third requirement")).toBe("third requirement");
    expect(anchorDisplayText("3) paren-numbered")).toBe("paren-numbered");
    expect(anchorDisplayText("- [x] done thing")).toBe("done thing");
    expect(anchorDisplayText("- [ ] open thing")).toBe("open thing");
  });

  it("drops heading hashes and blockquote arrows, including stacked prefixes", () => {
    expect(anchorDisplayText("## Rollout risks")).toBe("Rollout risks");
    expect(anchorDisplayText("> quoted line")).toBe("quoted line");
    expect(anchorDisplayText("> - quoted item")).toBe("quoted item");
    expect(anchorDisplayText("  - - deeply nested")).toBe("deeply nested");
  });

  it("does NOT eat prose that only looks like a prefix", () => {
    // No space after the sigil ⇒ not a prefix. These are the false positives a
    // careless regex would introduce.
    expect(anchorDisplayText("#hashtag stays")).toBe("#hashtag stays");
    expect(anchorDisplayText("-3 degrees overnight")).toBe("-3 degrees overnight");
    expect(anchorDisplayText("2026-09-05 was the round")).toBe("2026-09-05 was the round");
  });

  it("strips a prefix on EVERY line, not just the first, and joins to one line", () => {
    expect(anchorDisplayText("- one\n- two\n- three")).toBe("one two three");
  });

  it("collapses newlines and whitespace runs to single spaces and trims", () => {
    expect(anchorDisplayText("  spaced   out\n\nacross lines  ")).toBe("spaced out across lines");
  });

  it("removes marker bytes a quote happens to span", () => {
    const quote = `are d\n${MARKER} Pilot partners are listed in product/pilot-partners.md.`;
    const shown = anchorDisplayText(quote);
    expect(shown).toBe("are d Pilot partners are listed in product/pilot-partners.md.");
    expect(shown).not.toContain("<!--");
    expect(shown).not.toContain("@draftmesh");
    expect(shown).not.toContain("private note");
  });

  it("collapses link and image syntax to its label", () => {
    expect(anchorDisplayText("see [the spec](specs/x-design.md) first")).toBe(
      "see the spec first"
    );
    expect(anchorDisplayText("![diagram](shots/a.png) above")).toBe("diagram above");
  });

  it("returns the empty string for a quote that is nothing but scaffolding", () => {
    expect(anchorDisplayText("")).toBe("");
    expect(anchorDisplayText("   \n  ")).toBe("");
    expect(anchorDisplayText(MARKER)).toBe("");
  });
});

describe("table row quotes (#1294)", () => {
  it("reads a row line as its non-empty cells joined with a middle dot", () => {
    expect(anchorDisplayText("| Boss wall at port | 2.60 mm | | **TBD** |")).toBe(
      "Boss wall at port · 2.60 mm · TBD"
    );
  });

  it("reads a row with only a leading or only a trailing edge pipe", () => {
    expect(anchorDisplayText("| Boss wall | 2.60 mm | TBD")).toBe("Boss wall · 2.60 mm · TBD");
    expect(anchorDisplayText("Boss wall | 2.60 mm | TBD |")).toBe("Boss wall · 2.60 mm · TBD");
  });

  it("leaves a lone trailing pipe alone (a shell continuation line is not a row)", () => {
    expect(anchorDisplayText("cat file |")).toBe("cat file |");
    expect(anchorDisplayText("cat file |\n  grep foo")).toBe("cat file | grep foo");
  });

  it("reads the rows of a table written without edge pipes when the quote shows it is a table", () => {
    // A 2-column table without edge pipes: every row has ONE pipe, and the
    // delimiter row is what marks the quote as tabular.
    expect(anchorDisplayText("Part | Value\n--- | ---\nBoss | **TBD**")).toBe(
      "Part · Value / Boss · TBD"
    );
    expect(anchorDisplayText("| Part | Value |\nBoss \\| port | 2.60 mm")).toBe(
      "Part · Value / Boss | port · 2.60 mm"
    );
  });

  it("keeps an escaped pipe inside a cell as a plain pipe", () => {
    expect(anchorDisplayText("| a \\| b | c |")).toBe("a | b · c");
  });

  it("leaves a one-line quote from a table without edge pipes as written (known limit)", () => {
    expect(anchorDisplayText("Boss | **TBD**")).toBe("Boss | TBD");
  });

  it("never rewrites the pipes of prose, code or URLs that are not a table", () => {
    expect(anchorDisplayText("`ls | grep foo | wc -l`")).toBe("ls | grep foo | wc -l");
    expect(anchorDisplayText("run ls | grep foo | wc -l now")).toBe("run ls | grep foo | wc -l now");
    expect(anchorDisplayText("match (a|b|c) here")).toBe("match (a|b|c) here");
    expect(anchorDisplayText("https://x.y/?q=a|b|c")).toBe("https://x.y/?q=a|b|c");
    expect(anchorDisplayText("either | or | neither")).toBe("either | or | neither");
  });

  it("strips a list, heading or blockquote prefix before deciding a line is a row", () => {
    expect(anchorDisplayText("- Free | Team | Enterprise")).toBe("Free | Team | Enterprise");
    expect(anchorDisplayText("## Q3 | Q4 | totals")).toBe("Q3 | Q4 | totals");
    expect(anchorDisplayText("1. x | y | z")).toBe("x | y | z");
    expect(anchorDisplayText("a | b | c\n- d | e | f")).toBe("a | b | c d | e | f");
    // A table quoted inside a blockquote still reads as its cells.
    expect(anchorDisplayText("> | a | b |")).toBe("a · b");
  });

  it("joins a two-row quote with a slash", () => {
    expect(anchorDisplayText("| Boss wall | 2.60 mm |\n| Rib | **1.2** mm |")).toBe(
      "Boss wall · 2.60 mm / Rib · 1.2 mm"
    );
  });

  it("drops the delimiter row of a header+delimiter+row quote", () => {
    expect(anchorDisplayText("| Part | Wall |\n| --- | :-: |\n| Boss | 2.60 mm |")).toBe(
      "Part · Wall / Boss · 2.60 mm"
    );
  });

  it("drops a row whose cells are all empty", () => {
    expect(anchorDisplayText("| a | b |\n|  |  |")).toBe("a · b");
  });

  it("leaves prose with one pipe unchanged", () => {
    expect(anchorDisplayText("either | or")).toBe("either | or");
  });

  it("still reads a single-cell quote without its delimiters", () => {
    expect(anchorDisplayText("**TBD**")).toBe("TBD");
  });

  it("does not damage a cell that holds a middle dot or a slash", () => {
    expect(anchorDisplayText("| a · b | c/d |")).toBe("a · b · c/d");
  });

  it("tableCellDisplayText strips inline markdown, unescapes pipes and trims", () => {
    expect(tableCellDisplayText("  **TBD**  ")).toBe("TBD");
    expect(tableCellDisplayText("a \\| b")).toBe("a | b");
    expect(tableCellDisplayText("[spec](http://x) `code`")).toBe("spec code");
    expect(tableCellDisplayText("   ")).toBe("");
  });
});
