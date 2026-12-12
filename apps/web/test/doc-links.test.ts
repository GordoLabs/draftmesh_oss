// Unit tests for doc-links.ts — pure functions only, no DOM required.
// Tests: classifyHref, resolveDocPath, decodeAssetTarget, parseInternalTarget,
// and nav-stack helpers.

import { describe, expect, it } from "vitest";
import {
  hasUrlScheme,
  classifyHref,
  resolveDocPath,
  decodeAssetTarget,
  parseInternalTarget,
  navOpen,
  navPush,
  navBack,
  navCanGoBack,
  docRefHref,
} from "../src/ui/doc-links";

// ---------------------------------------------------------------------------
// hasUrlScheme
// ---------------------------------------------------------------------------

describe("hasUrlScheme", () => {
  it("returns true for https:", () => {
    expect(hasUrlScheme("https://example.com")).toBe(true);
  });
  it("returns true for http:", () => {
    expect(hasUrlScheme("http://example.com")).toBe(true);
  });
  it("returns true for mailto:", () => {
    expect(hasUrlScheme("mailto:a@b.com")).toBe(true);
  });
  it("returns true for protocol-relative //", () => {
    expect(hasUrlScheme("//cdn/x.js")).toBe(true);
  });
  it("returns false for relative path ./a.md", () => {
    expect(hasUrlScheme("./a.md")).toBe(false);
  });
  it("returns false for plain relative path a.md", () => {
    expect(hasUrlScheme("a.md")).toBe(false);
  });
  it("returns false for #fragment", () => {
    expect(hasUrlScheme("#section")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// classifyHref
// ---------------------------------------------------------------------------

describe("classifyHref", () => {
  it("classifies https:// as external", () => {
    expect(classifyHref("https://x.com")).toEqual({ kind: "external" });
  });

  it("classifies http:// as external", () => {
    expect(classifyHref("http://x.com")).toEqual({ kind: "external" });
  });

  it("classifies mailto: as external", () => {
    expect(classifyHref("mailto:a@b.com")).toEqual({ kind: "external" });
  });

  it("classifies protocol-relative // as external", () => {
    expect(classifyHref("//cdn/x")).toEqual({ kind: "external" });
  });

  it("classifies ./a.md as internal", () => {
    expect(classifyHref("./a.md")).toEqual({ kind: "internal", path: "./a.md", fragment: undefined });
  });

  it("classifies ../d/a.md as internal", () => {
    expect(classifyHref("../d/a.md")).toEqual({ kind: "internal", path: "../d/a.md", fragment: undefined });
  });

  it("classifies a.md#sec as internal with fragment", () => {
    expect(classifyHref("a.md#sec")).toEqual({ kind: "internal", path: "a.md", fragment: "sec" });
  });

  it('classifies a.md "title" as internal (strips title suffix)', () => {
    expect(classifyHref('a.md "My Title"')).toEqual({ kind: "internal", path: "a.md", fragment: undefined });
  });

  it("classifies pure #frag as other", () => {
    expect(classifyHref("#frag")).toEqual({ kind: "other" });
  });

  it("classifies image.png as other", () => {
    expect(classifyHref("image.png")).toEqual({ kind: "other" });
  });

  it("classifies empty string as other", () => {
    expect(classifyHref("")).toEqual({ kind: "other" });
  });

  it("classifies whitespace-only as other", () => {
    expect(classifyHref("   ")).toEqual({ kind: "other" });
  });

  it("classifies .MD (uppercase) as internal (case-insensitive)", () => {
    const result = classifyHref("README.MD");
    expect(result.kind).toBe("internal");
  });

  it("classifies other.md#my-heading as internal with hyphenated fragment", () => {
    expect(classifyHref("other.md#my-heading")).toEqual({
      kind: "internal",
      path: "other.md",
      fragment: "my-heading",
    });
  });
});

// ---------------------------------------------------------------------------
// resolveDocPath
// ---------------------------------------------------------------------------

describe("resolveDocPath", () => {
  it("resolves ./c.md relative to a/b.md → a/c.md", () => {
    expect(resolveDocPath("a/b.md", "./c.md")).toBe("a/c.md");
  });

  it("resolves ../c.md relative to a/b.md → c.md", () => {
    expect(resolveDocPath("a/b.md", "../c.md")).toBe("c.md");
  });

  it("resolves ../../x.md relative to a/b/c.md → x.md", () => {
    expect(resolveDocPath("a/b/c.md", "../../x.md")).toBe("x.md");
  });

  it("resolves using the path part only (ignores fragment in relPath)", () => {
    // resolveDocPath only takes a path string, not href — caller strips fragment
    // via classifyHref first. But if called with a fragment: treat as path.
    // This test validates the base behavior with a plain path.
    expect(resolveDocPath("a/b.md", "c.md")).toBe("a/c.md");
  });

  it("resolves d/e.md relative to b.md (no directory) → d/e.md", () => {
    expect(resolveDocPath("b.md", "d/e.md")).toBe("d/e.md");
  });

  it("clamps .. above root: ../c.md relative to b.md stays at root", () => {
    // b.md has no directory, so .. has nothing to pop — clamp to root.
    expect(resolveDocPath("b.md", "../c.md")).toBe("c.md");
  });

  it("clamps deep .. above root", () => {
    // a/b.md: dir = a. ../../../x.md would try to go 3 levels up from "a".
    // Pop "a" (1), then clamp (2 remaining ..s dropped). Result: x.md.
    expect(resolveDocPath("a/b.md", "../../../x.md")).toBe("x.md");
  });

  it("treats a leading / as workspace-root-relative (ignores current dir)", () => {
    // "/foo.md" resolves from the workspace root regardless of where we are.
    expect(resolveDocPath("docs/guide.md", "/foo.md")).toBe("foo.md");
  });

  it("resolves a nested root-absolute path from the workspace root", () => {
    expect(resolveDocPath("a/b/c.md", "/notes/x.md")).toBe("notes/x.md");
  });

  it("normalizes . and .. within a root-absolute path", () => {
    expect(resolveDocPath("deep/dir/file.md", "/a/./b/../c.md")).toBe("a/c.md");
  });
});

// ---------------------------------------------------------------------------
// decodeAssetTarget — the client half of the shared percent-encoding rule
// (issue #73). A markdown image target is a URI; the workspace path it names
// is the DECODED string, and the guest server's referenced-asset allow-list
// applies the identical decode + fallback so the two sides always meet.
// ---------------------------------------------------------------------------

describe("decodeAssetTarget", () => {
  it("decodes an escaped space: a%20b.png names the file 'a b.png'", () => {
    expect(decodeAssetTarget("shots/a%20b.png")).toBe("shots/a b.png");
  });

  it("leaves an unescaped target alone", () => {
    expect(decodeAssetTarget("shots/foo.png")).toBe("shots/foo.png");
  });

  it("returns the RAW string when the escape is malformed", () => {
    // `decodeURIComponent` throws on a lone `%` and on a bad hex pair. The
    // honest reading of `100%.png` is a filename containing a literal `%`,
    // not an encoding — and throwing into a render is never an option.
    expect(decodeAssetTarget("shots/100%.png")).toBe("shots/100%.png");
    expect(decodeAssetTarget("shots/%zz.png")).toBe("shots/%zz.png");
  });

  it("decodes exactly ONCE: a%2520b.png names the file 'a%20b.png'", () => {
    // The reason this lives here and not inside classifyImageSrc: the CM6
    // hydration path classifies the raw attribute a second time, so a decode
    // in the classifier would strip both layers.
    expect(decodeAssetTarget("shots/a%2520b.png")).toBe("shots/a%20b.png");
  });
});

// ---------------------------------------------------------------------------
// parseInternalTarget
// ---------------------------------------------------------------------------

describe("parseInternalTarget", () => {
  it("returns resolved path for an internal .md href", () => {
    const result = parseInternalTarget("docs/guide.md", "./setup.md");
    expect(result).toEqual({ path: "docs/setup.md", fragment: undefined });
  });

  it("returns resolved path + fragment for href with #", () => {
    const result = parseInternalTarget("docs/guide.md", "setup.md#usage");
    expect(result).toEqual({ path: "docs/setup.md", fragment: "usage" });
  });

  it("returns null for an external href", () => {
    expect(parseInternalTarget("docs/guide.md", "https://example.com")).toBeNull();
  });

  it("returns null for a plain anchor fragment #section", () => {
    expect(parseInternalTarget("docs/guide.md", "#section")).toBeNull();
  });

  it("returns null for a non-.md path", () => {
    expect(parseInternalTarget("docs/guide.md", "image.png")).toBeNull();
  });

  it("preserves a URL-encoded fragment verbatim (raw from href)", () => {
    // The fragment is preserved raw so the scroll handler can decodeURIComponent
    // before CSS.escape — matching rehype-slug's raw-text id generation.
    const result = parseInternalTarget("docs/guide.md", "setup.md#my%20section");
    expect(result).toEqual({ path: "docs/setup.md", fragment: "my%20section" });
  });
});

// ---------------------------------------------------------------------------
// Navigation stack helpers
// ---------------------------------------------------------------------------

describe("navOpen", () => {
  it("returns a stack with a single entry", () => {
    const result = navOpen({ ws: "ws-1", path: "a.md" });
    expect(result).toEqual([{ ws: "ws-1", path: "a.md" }]);
  });

  it("replaces an existing stack", () => {
    const prev = [{ ws: "ws-1", path: "a.md" }, { ws: "ws-1", path: "b.md" }];
    const result = navOpen({ ws: "ws-1", path: "c.md" });
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({ ws: "ws-1", path: "c.md" });
    // prev is unaffected (pure)
    expect(prev).toHaveLength(2);
  });
});

describe("navPush", () => {
  it("pushes a new entry onto an existing stack", () => {
    const stack = [{ ws: "ws-1", path: "a.md" }];
    const result = navPush(stack, { ws: "ws-1", path: "b.md" });
    expect(result).toEqual([
      { ws: "ws-1", path: "a.md" },
      { ws: "ws-1", path: "b.md" },
    ]);
  });

  it("is a no-op when the new entry matches the stack top", () => {
    const stack = [{ ws: "ws-1", path: "a.md" }, { ws: "ws-1", path: "b.md" }];
    const result = navPush(stack, { ws: "ws-1", path: "b.md" });
    expect(result).toBe(stack); // same reference
  });

  it("pushes when ws differs even if path matches", () => {
    const stack = [{ ws: "ws-1", path: "a.md" }];
    const result = navPush(stack, { ws: "ws-2", path: "a.md" });
    expect(result).toHaveLength(2);
  });
});

describe("navBack", () => {
  it("pops the top entry from a multi-entry stack", () => {
    const stack = [{ ws: "ws-1", path: "a.md" }, { ws: "ws-1", path: "b.md" }];
    const result = navBack(stack);
    expect(result).toEqual([{ ws: "ws-1", path: "a.md" }]);
  });

  it("returns the same stack when there is only one entry", () => {
    const stack = [{ ws: "ws-1", path: "a.md" }];
    const result = navBack(stack);
    expect(result).toBe(stack);
  });

  it("returns the same stack when empty", () => {
    const stack: { ws: string; path: string }[] = [];
    const result = navBack(stack);
    expect(result).toBe(stack);
  });
});

describe("navCanGoBack", () => {
  it("returns true for a two-entry stack", () => {
    expect(navCanGoBack([{ ws: "w", path: "a.md" }, { ws: "w", path: "b.md" }])).toBe(true);
  });

  it("returns false for a one-entry stack", () => {
    expect(navCanGoBack([{ ws: "w", path: "a.md" }])).toBe(false);
  });

  it("returns false for an empty stack", () => {
    expect(navCanGoBack([])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Integration: classifyHref + resolveDocPath through parseInternalTarget
// ---------------------------------------------------------------------------

describe("parseInternalTarget integration", () => {
  it("open A → nav B → back gives A; canGoBack false after back", () => {
    let stack = navOpen({ ws: "ws-1", path: "a.md" });
    expect(navCanGoBack(stack)).toBe(false);

    stack = navPush(stack, { ws: "ws-1", path: "b.md" });
    expect(navCanGoBack(stack)).toBe(true);
    expect(stack[stack.length - 1]).toEqual({ ws: "ws-1", path: "b.md" });

    stack = navBack(stack);
    expect(stack[stack.length - 1]).toEqual({ ws: "ws-1", path: "a.md" });
    expect(navCanGoBack(stack)).toBe(false);
  });

  it("navigate same doc as top is a no-op", () => {
    let stack = navOpen({ ws: "ws-1", path: "a.md" });
    const before = stack;
    stack = navPush(stack, { ws: "ws-1", path: "a.md" });
    expect(stack).toBe(before);
    expect(navCanGoBack(stack)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Issue #883 — G4 (listable extensions, percent-decoding) and G5 (same-origin
// deep links), plus the autolink href round trip.
// ---------------------------------------------------------------------------

describe("classifyHref — #883 widening", () => {
  it.each(["notes.markdown", "page.html", "data.json", "./a/b.MD"])("classifies %s as internal", (href) => {
    expect(classifyHref(href, null)).toMatchObject({ kind: "internal", path: href });
  });

  it("still classifies a non-document path as other", () => {
    expect(classifyHref("image.png", null)).toEqual({ kind: "other" });
    expect(classifyHref("notes.txt", null)).toEqual({ kind: "other" });
  });

  it("percent-decodes the path part once", () => {
    expect(classifyHref("my%20notes.md#sec", null)).toEqual({ kind: "internal", path: "my notes.md", fragment: "sec" });
    // a.md named `a%20b.md` on disk is written a%2520b.md — decoded ONCE.
    expect(classifyHref("a%2520b.md", null)).toEqual({ kind: "internal", path: "a%20b.md", fragment: undefined });
  });

  it("keeps a malformed escape literal", () => {
    expect(classifyHref("100%.md", null)).toEqual({ kind: "internal", path: "100%.md", fragment: undefined });
  });

  it("recognises a same-origin deep link as internal-deeplink", () => {
    const origin = "https://app.example.com";
    expect(classifyHref(`${origin}/?openWs=W1&doc=specs%2Fa.md#retention`, origin)).toEqual({
      kind: "internal-deeplink",
      ws: "W1",
      path: "specs/a.md",
      fragment: "retention",
    });
    expect(classifyHref(`${origin}/?openWs=W1&doc=a.md`, origin)).toEqual({
      kind: "internal-deeplink",
      ws: "W1",
      path: "a.md",
    });
  });

  it("treats another origin's deep link, or a same-origin non-deep link, as external", () => {
    const origin = "https://app.example.com";
    expect(classifyHref("https://evil.example/?openWs=W1&doc=a.md", origin)).toEqual({ kind: "external" });
    expect(classifyHref(`${origin}/pricing`, origin)).toEqual({ kind: "external" });
    // No origin known (non-browser) → plain external, as before.
    expect(classifyHref(`${origin}/?openWs=W1&doc=a.md`, null)).toEqual({ kind: "external" });
  });
});

describe("docRefHref", () => {
  it("is root-relative and resolves to exactly the listed path from any document", () => {
    const href = docRefHref("specs/x.md");
    expect(href).toBe("/specs/x.md");
    expect(resolveDocPath("deep/nested/doc.md", "/specs/x.md")).toBe("specs/x.md");
    expect(parseInternalTarget("deep/nested/doc.md", href)).toEqual({ path: "specs/x.md", fragment: undefined });
  });

  it("round-trips a filename carrying a space, % or # through classifyHref", () => {
    const href = docRefHref("notes/a b%#1.md", "intro");
    expect(parseInternalTarget("x.md", href)).toEqual({ path: "notes/a b%#1.md", fragment: "intro" });
  });
});
