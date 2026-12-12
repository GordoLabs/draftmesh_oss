import { describe, it, expect } from "vitest";
import { htmlSafeOffset } from "../../packages/contracts/src/markers/html-offset.js";

// ---------------------------------------------------------------------------
// htmlSafeOffset
// ---------------------------------------------------------------------------

describe("htmlSafeOffset", () => {
  it("leaves an offset in plain text between elements unchanged", () => {
    const html = "<p>Hello</p>\ntext here\n<p>Bye</p>";
    const offset = html.indexOf("text here") + 4;

    expect(htmlSafeOffset(html, offset)).toBe(offset);
  });

  it("nudges out of an attribute value that contains '>'", () => {
    const html = '<div title="a > b">body</div>';
    const offset = html.indexOf("a > b") + 2; // inside the quoted value, on the '>'

    expect(htmlSafeOffset(html, offset)).toBe(html.indexOf("body"));
  });

  it("nudges out of a <script> body to just past </script>", () => {
    const html = "<p>a</p><script>var x = 1;</script>tail";
    const offset = html.indexOf("var x");

    expect(htmlSafeOffset(html, offset)).toBe(html.indexOf("tail"));
  });

  it("ends a raw-text region early at a </script> inside a JS string (documented limitation)", () => {
    const html = '<script>var s = "</script>";</script>tail';
    const offset = html.indexOf("var s");

    // The literal search stops at the FIRST "</script", so the region ends
    // there and the remaining `";</script>` is treated as ordinary markup:
    // the string fragment `";` is plain text and therefore safe.
    expect(htmlSafeOffset(html, offset)).toBe(html.indexOf('";'));
  });

  it("nudges out of a <style> body", () => {
    const html = "<style>body { color: red; }</style>after";
    const offset = html.indexOf("color");

    expect(htmlSafeOffset(html, offset)).toBe(html.indexOf("after"));
  });

  it("nudges out of a <pre> body", () => {
    const html = "<pre>  indented\n  lines\n</pre>after";
    const offset = html.indexOf("indented");

    expect(htmlSafeOffset(html, offset)).toBe(html.indexOf("after"));
  });

  it("nudges out of a <textarea> body", () => {
    const html = "<textarea>typed text</textarea>after";
    const offset = html.indexOf("typed");

    expect(htmlSafeOffset(html, offset)).toBe(html.indexOf("after"));
  });

  it("does not treat <preview> as a raw-text <pre> element", () => {
    const html = "<preview>content</preview>tail";
    const offset = html.indexOf("content") + 2;

    expect(htmlSafeOffset(html, offset)).toBe(offset);
  });

  it("nudges out of an existing @draftmesh marker comment", () => {
    const html = 'before<!-- @draftmesh{"id":"m1"} -->after';
    const offset = html.indexOf('"id"');

    expect(htmlSafeOffset(html, offset)).toBe(html.indexOf("after"));
  });

  it("treats an unterminated comment as running to the end of the document", () => {
    const html = "<p>a</p><!-- never closed";
    const offset = html.indexOf("never");

    expect(htmlSafeOffset(html, offset)).toBe(html.length);
  });

  it("nudges out of a <!DOCTYPE …> declaration", () => {
    const html = "<!DOCTYPE html>\n<p>a</p>";
    const offset = html.indexOf("html");

    expect(htmlSafeOffset(html, offset)).toBe(html.indexOf("\n"));
  });

  it("nudges an offset of 0 past a leading <!DOCTYPE …>", () => {
    const html = "<!DOCTYPE html>\n<p>a</p>";

    expect(htmlSafeOffset(html, 0)).toBe(html.indexOf("\n"));
  });

  it("ends a CDATA section at ']]>' rather than at an interior '>'", () => {
    const html = "<![CDATA[ x > y ]]>tail";
    const offset = html.indexOf("x > y");

    expect(htmlSafeOffset(html, offset)).toBe(html.indexOf("tail"));
  });

  it("walks through abutting regions ('--><div>') until it reaches safe text", () => {
    const html = "<!-- note --><div>body</div>";
    const offset = html.indexOf("note");

    // Nudging out of the comment lands on the '<' of <div>, which is itself
    // unsafe — the walk must continue past that tag's '>'.
    expect(htmlSafeOffset(html, offset)).toBe(html.indexOf("body"));
  });

  it("clamps an offset beyond content.length to content.length", () => {
    const html = "<p>a</p>";

    expect(htmlSafeOffset(html, html.length + 50)).toBe(html.length);
  });

  it("clamps a negative offset and then nudges past the leading tag", () => {
    const html = "<p>a</p>";

    expect(htmlSafeOffset(html, -5)).toBe(html.indexOf("a"));
  });

  it("treats a '<' not followed by a name start as literal text", () => {
    const html = "1 < 2 and 3 > 2";
    const offset = html.indexOf("<");

    expect(htmlSafeOffset(html, offset)).toBe(offset);
  });

  it("returns content.length for an offset inside an unterminated tag", () => {
    const html = "<p>a</p><div class=\"x\"";
    const offset = html.indexOf("class");

    expect(htmlSafeOffset(html, offset)).toBe(html.length);
  });
});
