// @vitest-environment node
// INV-2: the #141 routing seam is keyed off `formatDescriptorForPath(path)
// ?.encoding === "binary"` — NEVER `docFormatForPath`, which is total with a
// markdown fallback. This pins the predicate the two mount sites
// (connection-screens.tsx desktop, reader-screen.tsx mobile) share: every
// binary row routes to the shell, every text row and every UNKNOWN extension
// keeps routing to today's text path.

import { describe, expect, it } from "vitest";
import { docFormatForPath, formatDescriptorForPath } from "@draftmesh/contracts";

function routesToOpaqueShell(path: string): boolean {
  return formatDescriptorForPath(path)?.encoding === "binary";
}

describe("#141 routing predicate", () => {
  it("routes every binary-encoding descriptor row to the shell", () => {
    for (const path of ["report.docx", "sheet.xlsx", "deck.pptx", "dir/REPORT.DOCX"]) {
      expect(routesToOpaqueShell(path), path).toBe(true);
    }
  });

  it("keeps every text-encoding row on the text path", () => {
    for (const path of ["notes.md", "page.html", "data.json"]) {
      expect(routesToOpaqueShell(path), path).toBe(false);
    }
  });

  it("an unknown extension routes as today (text path, markdown fallback) — descriptor undefined", () => {
    for (const path of ["notes.txt", "archive.zip", "README", "notes.markdown"]) {
      expect(formatDescriptorForPath(path), path).toBeUndefined();
      expect(routesToOpaqueShell(path), path).toBe(false);
      // docFormatForPath stays total — which is exactly why it must never be
      // the routing key: it would claim "markdown" for these too.
      expect(docFormatForPath(path)).toBe("markdown");
    }
  });
});
