/**
 * #741 D13: the block a comment's anchor sits in, hashed over marker-stripped
 * prose. The hash is what a comment records at write time and what the read
 * path compares to say "the paragraph changed after this comment".
 */
import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { parseMarkers } from "@draftmesh/contracts";
import { anchoredBlockHash, createAnchoredBlockIndex } from "../../src/docs/anchored-block.js";

const SECTION_71 = [
  "### 7.1 Liability cap",
  "",
  "Our paper: 12 months' fees. Their redline: 3 months. Counsel to advise whether a connector that",
  'causes data loss is "direct damages".',
  "",
  "### 9 Termination",
  "",
  "Either party on 90 days' notice; connector must keep working for customers for 180 days after.",
  "",
].join("\n");

const ELENA = '<!-- @draftmesh{"type":"comment","id":"c-1","author":"Elena","anchor":"Their redline: 3 months.","status":"open","payload":{"text":"Is 3 final?"}} -->';

function at(content: string, quote: string): { anchor: string; spliceByteOffset: number } {
  return { anchor: quote, spliceByteOffset: content.indexOf(quote) + quote.length };
}

describe("anchoredBlockHash", () => {
  it("the block is the paragraph holding the anchor", () => {
    const quote = "Their redline: 3 months.";
    const h = anchoredBlockHash(SECTION_71, at(SECTION_71, quote));
    expect(h).toMatch(/^sha256:[0-9a-f]{64}$/);
    // The same paragraph alone hashes the same: the block is the paragraph,
    // not the section or the document.
    const para = SECTION_71.split("\n\n")[1]!;
    expect(anchoredBlockHash(para, at(para, quote))).toBe(h);
    // An edit to ANOTHER block leaves it alone.
    const elsewhere = SECTION_71.replace("90 days'", "60 days'");
    expect(anchoredBlockHash(elsewhere, at(elsewhere, quote))).toBe(h);
  });

  it("the Ridgeline 7.1 edit changes the hash while the quote survives", () => {
    const quote = "Their redline: 3 months.";
    const before = anchoredBlockHash(SECTION_71, at(SECTION_71, quote));
    const edited = SECTION_71.replace("12 months' fees", "9 months' fees");
    const after = anchoredBlockHash(edited, at(edited, quote));
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it("markers inside the block do not change the hash", () => {
    const quote = "Their redline: 3 months.";
    const before = anchoredBlockHash(SECTION_71, at(SECTION_71, quote));
    // An inline marker right after the quote, and an own-line one after the
    // paragraph — both are marker-only changes.
    const inline = SECTION_71.replace(quote, `${quote}${ELENA}`);
    const parsed = parseMarkers(inline).annotations[0]!;
    expect(anchoredBlockHash(inline, parsed)).toBe(before);
    const ownLine = SECTION_71.replace('"direct damages".\n', `"direct damages".\n${ELENA}\n`);
    const own = parseMarkers(ownLine).annotations[0]!;
    expect(anchoredBlockHash(ownLine, own)).toBe(before);
  });

  it("a table anchor hashes its row", () => {
    const table = ["| Part | Rating |", "| --- | --- |", "| Lid | IP67 |", "| Gasket | IP65 |", ""].join("\n");
    const lid = anchoredBlockHash(table, at(table, "IP67"));
    expect(lid).not.toBeNull();
    // Editing the OTHER row leaves the Lid row's hash alone; editing its own row moves it.
    const otherRow = table.replace("IP65", "IP54");
    expect(anchoredBlockHash(otherRow, at(otherRow, "IP67"))).toBe(lid);
    const ownRow = table.replace("| Lid |", "| Lid v2 |");
    expect(anchoredBlockHash(ownRow, at(ownRow, "IP67"))).not.toBe(lid);
  });

  it("a heading and a code block are blocks too; a list item measures its paragraph", () => {
    const doc = ["# Scope", "", "- one item", "- two item", "", "```", "let x = 1;", "```", ""].join("\n");
    for (const quote of ["Scope", "two item", "let x = 1;"]) {
      expect(anchoredBlockHash(doc, at(doc, quote))).not.toBeNull();
    }
    const edited = doc.replace("one item", "first item");
    expect(anchoredBlockHash(edited, at(edited, "two item"))).toBe(anchoredBlockHash(doc, at(doc, "two item")));
  });

  it("a quote spanning two paragraphs measures both", () => {
    const doc = "Alpha one.\n\nBeta two.\n\nGamma three.\n";
    const quote = "one.\n\nBeta";
    const h = anchoredBlockHash(doc, at(doc, quote));
    expect(h).not.toBeNull();
    const edited = doc.replace("two.", "2.");
    expect(anchoredBlockHash(edited, at(edited, quote))).not.toBe(h);
    const untouched = doc.replace("three", "3");
    expect(anchoredBlockHash(untouched, at(untouched, quote))).toBe(h);
  });

  it("no quote, an orphaned quote, or front matter has nothing to measure", () => {
    expect(anchoredBlockHash(SECTION_71, { spliceByteOffset: 0 })).toBeNull();
    expect(anchoredBlockHash(SECTION_71, { anchor: "", spliceByteOffset: 0 })).toBeNull();
    expect(anchoredBlockHash(SECTION_71, at(SECTION_71, "nowhere in this text"))).toBeNull();
    const fm = "---\ntitle: Contract\n---\n\nBody text here.\n";
    expect(anchoredBlockHash(fm, at(fm, "title: Contract"))).toBeNull();
    expect(anchoredBlockHash(fm, at(fm, "Body text"))).not.toBeNull();
  });

  it("a hash is sha256 over exactly the stripped block's text, so stored stamps keep comparing equal (#1642)", () => {
    // Pinned against an independent sha256 of the block's bytes: what a hash
    // is computed over must never move, or every `blockHash` already written
    // into a customer's document would read as "the paragraph changed".
    const para = `Our paper: 12 months' fees. Their redline: 3 months. Counsel to advise whether a connector that\ncauses data loss is "direct damages".`;
    const expected = `sha256:${createHash("sha256").update(para, "utf8").digest("hex")}`;
    const withMarker = SECTION_71.replace("Their redline: 3 months.", `Their redline: 3 months.${ELENA}`);
    const parsed = parseMarkers(withMarker).annotations[0]!;
    expect(anchoredBlockHash(SECTION_71, at(SECTION_71, "Their redline: 3 months."))).toBe(expected);
    expect(anchoredBlockHash(withMarker, parsed)).toBe(expected);
    const row = "| Item | Rating |\n| --- | --- |\n| Lid | IP67 |\n";
    expect(anchoredBlockHash(row, at(row, "IP67"))).toBe(
      `sha256:${createHash("sha256").update("| Lid | IP67 |", "utf8").digest("hex")}`
    );
  });

  it("the index parses once however many markers ask, and agrees with the one-shot form", () => {
    const index = createAnchoredBlockIndex(SECTION_71);
    for (const quote of ["Our paper", "Their redline: 3 months.", "180 days"]) {
      expect(index.hashFor(at(SECTION_71, quote))).toBe(anchoredBlockHash(SECTION_71, at(SECTION_71, quote)));
    }
  });
});
