// Phase 2 policy globs: `*`, `**`, `?`, whole-string literal matching, and the
// patterns a rule file may not contain.

import { describe, expect, it } from "vitest";
import { globMatch, validateGlob } from "../../src/policy/glob.js";

const POSITIVE: ReadonlyArray<readonly [string, string]> = [
  // `*` within one segment
  ["*.md", "a.md"],
  ["*.md", ".md"],
  ["docs/*.md", "docs/a.md"],
  ["bot-*", "bot-1"],
  ["*", "anything"],
  ["a*b*c", "aXXbYYc"],
  // `?` one non-`/` character
  ["?.md", "a.md"],
  ["bot-?", "bot-7"],
  ["docs/??.md", "docs/ab.md"],
  // `**` spans segments, including zero
  ["**", "a.md"],
  ["**", "a/b/c.md"],
  ["**", ""],
  ["**/*.md", "a.md"],
  ["**/*.md", "x/y/a.md"],
  ["secret/**", "secret/a.md"],
  ["secret/**", "secret/x/y.md"],
  ["secret/**", "secret"], // trailing `**` matches zero segments: the bare directory name too
  ["a/**/b", "a/b"],
  ["a/**/b", "a/x/b"],
  ["a/**/b", "a/x/y/z/b"],
  ["**/b/**", "b"],
  ["**/b/**", "x/b/y"],
  // literal text, literal dots
  ["a.md", "a.md"],
  ["docs/a.md", "docs/a.md"],
  ["Bot", "Bot"],
  // `**` that is not a whole segment is two `*`s (stays inside one segment)
  ["a**b", "aXb"],
  ["**.md", "x.md"],
  // non-ASCII: `?` is one code point
  ["?.md", "é.md"],
  ["?.md", "😀.md"],
];

const NEGATIVE: ReadonlyArray<readonly [string, string]> = [
  ["*.md", "dir/x.md"], // `*` never crosses `/`
  ["*.md", "a.mdx"],
  ["*.md", "xmd"], // the dot is literal
  ["a.md", "aXmd"],
  ["?.md", "ab.md"],
  ["?.md", ".md"],
  ["?", "/"],
  ["a?b", "a/b"],
  ["docs/*.md", "docs/x/a.md"],
  ["secret/**", "public/a.md"],
  ["secret/**", "secretive/a.md"],
  ["a/**/b", "a/bc"],
  ["a/**/b", "x/a/b"],
  ["a/**/b", "a/b/c"],
  ["**/*.md", "a.txt"],
  ["a.md", "A.md"], // case-sensitive
  ["Bot", "bot"],
  ["a.md", "a.md/"], // whole-string
  ["a", "ab"],
  ["b", "ab"],
  ["a**b", "a/b"], // in-segment `**` never crosses `/`
  ["**.md", "x/y.md"],
  ["", "a"],
];

describe("globMatch", () => {
  it.each(POSITIVE)("%s matches %s", (pattern, value) => {
    expect(globMatch(pattern, value)).toBe(true);
  });

  it.each(NEGATIVE)("%s does not match %s", (pattern, value) => {
    expect(globMatch(pattern, value)).toBe(false);
  });

  it("never throws on a non-string argument (cast) and never matches", () => {
    expect(globMatch(undefined as unknown as string, "a")).toBe(false);
    expect(globMatch("**", null as unknown as string)).toBe(false);
    expect(globMatch(42 as unknown as string, "42")).toBe(false);
  });

  it("stays fast on pathological patterns (no backtracking blow-up)", () => {
    const pattern = `${"**/".repeat(30)}${"*a".repeat(30)}b`;
    const value = `${"x/".repeat(60)}${"a".repeat(200)}`;
    const started = Date.now();
    expect(globMatch(pattern, value)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("validateGlob", () => {
  it.each(["*.md", "**", "secret/**", "a/**/b", "bot-?", "docs/a.md", ".hidden/*", "a/./b"])(
    "accepts %s",
    (pattern) => {
      expect(validateGlob(pattern)).toBeNull();
    },
  );

  it.each([
    ["", "empty"],
    ["{a,b}.md", "braces"],
    ["a}.md", "braces"],
    ["[ab].md", "character class"],
    ["a].md", "character class"],
    ["a\\*.md", "backslash"],
    ["/abs/a.md", "leading"],
    ["../a.md", ".."],
    ["a/../b", ".."],
    ["a/..", ".."],
    ["***", "***"],
    ["a/***/b", "***"],
  ])("rejects %j (%s)", (pattern, fragment) => {
    const message = validateGlob(pattern);
    expect(message).not.toBeNull();
    expect(message).toContain(fragment);
  });

  it("rejects a non-string (cast)", () => {
    expect(validateGlob(7 as unknown as string)).toContain("string");
  });
});
