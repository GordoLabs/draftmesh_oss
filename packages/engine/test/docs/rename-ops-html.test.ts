/**
 * Rename link-rewriting vs the HTML doc format.
 *
 * `hasMarkdownExt` gates which files are collected as REFERRERS (the daemon's
 * walkMdFiles and the cloud store's snapshot filter) — it never gates the
 * rename target. So the two properties HTML support needs both already hold
 * with no production change:
 *
 *   (a) markdown-link rewriting never runs on `.html` file CONTENT, and
 *   (b) renaming an `.html` file still rewrites links TO it from `.md` referrers.
 *
 * These tests pin that behaviour so a future "widen the referrer gate to
 * .html" change has to be a deliberate one.
 */
import { describe, it, expect } from "vitest";
import { hasMarkdownExt, processReferrerContent } from "../../src/docs/rename-ops.js";

describe("hasMarkdownExt (the referrer-collection gate)", () => {
  it("accepts markdown extensions and rejects .html", () => {
    expect(hasMarkdownExt("notes.md")).toBe(true);
    expect(hasMarkdownExt("NOTES.MD")).toBe(true);
    expect(hasMarkdownExt("notes.markdown")).toBe(true);
    expect(hasMarkdownExt("slides.html")).toBe(false);
    expect(hasMarkdownExt("SLIDES.HTML")).toBe(false);
    expect(hasMarkdownExt("slides.htm")).toBe(false);
    expect(hasMarkdownExt("Makefile")).toBe(false);
  });

  it("(a) excludes .html files from the referrer walk, so their content is never link-rewritten", () => {
    // Both callers (apps/daemon rename.ts walkMdFiles, apps/server
    // backend-doc-store.ts referrer filter) collect a file ONLY when
    // hasMarkdownExt is true, so this false is what keeps
    // processReferrerContent away from HTML bytes.
    expect(hasMarkdownExt("index.html")).toBe(false);

    // Proof of why that matters: HTML markup is full of `[...](...)`-free
    // links, but any markdown-looking link inside it WOULD be rewritten if the
    // gate ever let HTML through.
    const htmlContent = `<a href="slides.html">deck</a>\n<p>[deck](slides.html)</p>\n`;
    const wouldRewrite = processReferrerContent(htmlContent, "index.html", "slides.html", "deck.html");
    expect(wouldRewrite.updated).toBe(true);
    expect(wouldRewrite.newContent).toContain("[deck](deck.html)");
    // The `href` attribute is NOT understood — it is left stale, which is
    // exactly why HTML must stay out of the referrer walk.
    expect(wouldRewrite.newContent).toContain('<a href="slides.html">');
  });
});

describe("(b) renaming an .html file rewrites links to it from .md referrers", () => {
  it("rewrites a same-directory markdown link to the renamed .html file", () => {
    const md = `# Deck\n\nSee [deck](slides.html) for the pitch.\n`;
    const res = processReferrerContent(md, "notes.md", "slides.html", "pitch.html");
    expect(res.updated).toBe(true);
    expect(res.newContent).toBe(`# Deck\n\nSee [deck](pitch.html) for the pitch.\n`);
  });

  it("rewrites across directories and preserves fragment + title", () => {
    const md = `[deck](../assets/slides.html#intro "The Deck")\n`;
    const res = processReferrerContent(md, "docs/notes.md", "assets/slides.html", "assets/pitch.html");
    expect(res.updated).toBe(true);
    expect(res.newContent).toBe(`[deck](../assets/pitch.html#intro "The Deck")\n`);
  });

  it("rewrites a link to an .html file from a .md referrer even when renamed to .md", () => {
    const md = `[deck](slides.html)\n`;
    const res = processReferrerContent(md, "notes.md", "slides.html", "slides.md");
    expect(res.updated).toBe(true);
    expect(res.newContent).toBe(`[deck](slides.md)\n`);
  });

  it("still reports bare-text mentions of an .html basename as skipped", () => {
    // The bare-text scan uses the basename unconditionally, so a prose mention
    // of `slides.html` outside any link is surfaced to the caller as an
    // un-rewritten reference rather than silently ignored.
    const md = `See slides.html in the repo.\n`;
    const res = processReferrerContent(md, "notes.md", "slides.html", "pitch.html");
    expect(res.updated).toBe(false);
    expect(res.skippedReasons).toContain("bare-text");
  });
});
