// ---------------------------------------------------------------------------
// The referenced-asset allow-list extractor, unit-level (issue #73 §4).
//
// The allow-list is only as good as this: it is what a guest link holder and
// a per-document MCP grant (issue #167) are each confined to. These cases were
// lifted from test/server/guest-asset-resource.integration.test.ts when the
// extractor moved into the engine — that suite keeps ONE case importing the
// name through the guest service, to prove the re-export; everything about
// the extractor itself is asserted here, Docker-free.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { referencedAssetPaths } from "../../src/docs/referenced-assets.js";

// ---------------------------------------------------------------------------
// Fixture — the same document body the guest asset resource suite serves, so
// the allow-list asserted here is the one that suite's HTTP cases rely on.
// ---------------------------------------------------------------------------

const DOC = "notes/spec.md";
const SECTION_HEADING = "## Scope of work";

const SCOPED_PNG = "notes/images/scoped.png";
const SPACED_PNG = "notes/images/with space.png";
const ANGLE_PNG = "notes/images/angle bracket.png";
const APPENDIX_PNG = "notes/images/appendix.png";
const INTRO_PNG = "assets/intro.png";

// Image references are deliberately doc-relative (`images/…` under
// `notes/spec.md`) and parent-relative (`../assets/…`), so the resolver is
// exercised in both directions.
const DOC_BODY = [
  "# Product spec",
  "",
  "CONFIDENTIAL_INTRO roadmap details.",
  "",
  "![intro diagram](../assets/intro.png)",
  "",
  SECTION_HEADING,
  "",
  "The scoped section a guest is invited into.",
  '![in scope](images/scoped.png "a title suffix")',
  '<img src="images/html-scoped.gif" alt="html form">',
  "![spaced](images/with%20space.png)",
  "![angle](<images/angle bracket.png>)",
  "![remote](https://cdn.example.com/remote.png)",
  "![vector](images/vector.svg)",
  "",
  "## Appendix",
  "",
  "CONFIDENTIAL_APPENDIX budget figures.",
  "![appendix only](images/appendix.png)",
  "",
].join("\n");

describe("referencedAssetPaths", () => {
  it("extracts markdown image destinations, resolved against the doc", () => {
    const set = referencedAssetPaths(DOC_BODY, DOC);
    expect([...set].sort()).toEqual(
      [
        INTRO_PNG,
        SCOPED_PNG,
        // Both spellings of the %20 destination, per the shared
        // percent-encoding rule: the raw resolution and the decoded one. The
        // raw one names no real file and simply never matches a request.
        "notes/images/with%20space.png",
        SPACED_PNG,
        ANGLE_PNG,
        APPENDIX_PNG,
        // Issue #168: .svg is an asset extension now, so a cited one is
        // allow-listed like any other image.
        "notes/images/vector.svg",
        // NOT present: SCOPED_GIF (HTML <img>, never rendered) and the
        // https:// target.
      ].sort()
    );
  });

  it("does not extract HTML <img src=…> at all", () => {
    const set = referencedAssetPaths(
      [
        '<img src="images/a.png" alt="double">',
        "<img src='images/b.png'>",
        "<img src=images/c.png>",
      ].join("\n"),
      DOC
    );
    expect([...set]).toEqual([]);
  });

  it("excludes remote, protocol-relative and data: targets", () => {
    const set = referencedAssetPaths(
      [
        "![a](https://cdn.example.com/a.png)",
        "![b](//cdn.example.com/b.png)",
        "![c](data:image/png;base64,AAAA)",
      ].join("\n"),
      DOC
    );
    expect(set.size).toBe(0);
  });

  it("excludes a scheme that only appears once the target is decoded", () => {
    // The decoded spelling must be scheme-checked in its own right; testing
    // only the raw string would let "https:/cdn.example.com/e.png" through.
    const set = referencedAssetPaths("![a](%68ttps%3A%2F%2Fcdn.example.com/e.png)", DOC);
    expect([...set]).toEqual(["notes/%68ttps%3A%2F%2Fcdn.example.com/e.png"]);
  });

  it("strips a fragment and a title suffix, and clamps .. to the root", () => {
    const set = referencedAssetPaths(
      ['![a](img/a.png#frag "title")', "![b](../../../escape.png)"].join("\n"),
      DOC
    );
    expect([...set].sort()).toEqual(["escape.png", "notes/img/a.png"]);
  });

  it("reads the angle-bracket destination form, title suffix and all", () => {
    const set = referencedAssetPaths('![a](<img/a b.png> "title")', DOC);
    expect([...set]).toEqual(["notes/img/a b.png"]);
  });

  it("still tries every '![' start position, nested ones included", () => {
    // The old regex retried from every start; the memoized scan must too, or
    // the allow-list silently narrows and images 404 for no visible reason.
    const set = referencedAssetPaths("![a![b](img/a.png)", DOC);
    expect([...set]).toEqual(["notes/img/a.png"]);
  });

  // -------------------------------------------------------------------------
  // FINDING 2 — the extractor runs per asset request on the internet-facing
  // single-threaded host. The previous regexes backtracked quadratically:
  // BOTH inputs below ran for MINUTES (measured: >120s on the first).
  //
  // The second input is the one that discriminates a correct linear scan from
  // a naive indexOf rewrite: with a single "]" at EOF, a naive scanner issues
  // one full indexOf("]") sweep per "![" and is quadratic all over again,
  // while the memoized cursor pins that "]" and answers in O(1).
  //
  // The bound is deliberately generous (500ms against a sub-10ms expectation)
  // so it cannot flake on a loaded CI box while still failing by orders of
  // magnitude if the quadratic behaviour returns.
  // -------------------------------------------------------------------------
  it.each([
    ["no closing bracket anywhere", "![x".repeat(350_000)],
    ["a single closing bracket at EOF", "![x".repeat(350_000) + "]"],
  ])("scans a ~1MB pathological document linearly (%s)", (_label, doc) => {
    expect(doc.length).toBeGreaterThan(1_000_000);
    const started = Date.now();
    const set = referencedAssetPaths(doc, DOC);
    const elapsed = Date.now() - started;
    expect(set.size).toBe(0);
    expect(elapsed).toBeLessThan(500);
  });
});
