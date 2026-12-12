import { describe, expect, it } from "vitest";
import { isImportablePath, judgeImportContent } from "../../src/export/import-content.js";

const encoder = new TextEncoder();
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
/** A PNG once written through a UTF-8 text path: 0x89 became U+FFFD (issue #1517). */
const MANGLED_PNG = new Uint8Array([0xef, 0xbf, 0xbd, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const LIMIT = 1024;

describe("judgeImportContent (issue #1517)", () => {
  it("takes a real image and refuses bytes that are not the type the extension names", () => {
    expect(judgeImportContent("shots/a.png", PNG, LIMIT)).toEqual({ ok: true, content: PNG });
    expect(judgeImportContent("shots/a.png", MANGLED_PNG, LIMIT)).toEqual({
      ok: false,
      reason: "invalid_content",
      detail: "the bytes are not the image type the extension names",
    });
    // A real PNG under a .jpg name is refused too.
    expect(judgeImportContent("shots/a.jpg", PNG, LIMIT)).toMatchObject({ ok: false, reason: "invalid_content" });
  });

  it("decodes text, keeps a byte-order mark, and refuses invalid UTF-8", () => {
    expect(judgeImportContent("a.md", encoder.encode("# A\n"), LIMIT)).toEqual({ ok: true, content: "# A\n" });
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode("# A\n")]);
    const kept = judgeImportContent("a.md", withBom, LIMIT);
    expect(kept.ok && typeof kept.content === "string" && kept.content.charCodeAt(0)).toBe(0xfeff);
    expect(judgeImportContent("a.md", new Uint8Array([0x23, 0xff, 0xfe]), LIMIT)).toEqual({
      ok: false,
      reason: "invalid_content",
      detail: "a text document must be valid UTF-8",
    });
    // The format's own validation runs past the BOM.
    expect(judgeImportContent("data.json", encoder.encode("{not json"), LIMIT)).toMatchObject({ ok: false, reason: "invalid_content" });
    expect(judgeImportContent("data.json", new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode('{"a":1}')]), LIMIT)).toMatchObject({ ok: true });
  });

  it("refuses a file over its cap and a path an import cannot hold", () => {
    expect(judgeImportContent("a.md", new Uint8Array(LIMIT + 1), LIMIT)).toMatchObject({ ok: false, reason: "too_large" });
    expect(judgeImportContent("a.md", new Uint8Array(LIMIT).fill(0x61), LIMIT)).toMatchObject({ ok: true });
    expect(isImportablePath("notes/run.exe")).toBe(false);
    expect(judgeImportContent("notes/run.exe", PNG, LIMIT)).toEqual({ ok: false, reason: "out_of_scope" });
  });
});
