// Unit tests for the pure tab-title module (#313,
// `specs/browser-tab-title-design.md` D1).
//
// The separator assertions are written with an explicit "—" escape
// rather than a pasted em dash: a hyphen or an en dash typed into BOTH the
// module and the test would make every assertion pass while shipping the
// wrong title, so the test names the codepoint it means.

import { describe, expect, it } from "vitest";
import { DEFAULT_TITLE, docBasename, documentTitleFor } from "../src/workspaces/document-title";

describe("docBasename", () => {
  // These are the shapes the toolbar has always fed it; the function moved
  // out of document-view.tsx verbatim and must still answer identically.
  it("returns the last non-empty segment", () => {
    expect(docBasename("specs/browser-tab-title-design.md")).toBe("browser-tab-title-design.md");
  });

  it("returns the whole path when there is no separator", () => {
    expect(docBasename("README.md")).toBe("README.md");
  });

  it("ignores empty segments, including a trailing slash", () => {
    expect(docBasename("a//b/")).toBe("b");
    expect(docBasename("/specs/plan.md")).toBe("plan.md");
  });

  it("falls back to the whole path when no segment survives", () => {
    expect(docBasename("")).toBe("");
    expect(docBasename("/")).toBe("/");
  });
});

describe("documentTitleFor", () => {
  it("is the bare product name when no document is open", () => {
    expect(documentTitleFor(null)).toBe(DEFAULT_TITLE);
    expect(DEFAULT_TITLE).toBe("DraftMesh");
  });

  it("puts the document name first, separated by an em dash", () => {
    expect(documentTitleFor({ path: "auth-design.md" })).toBe("auth-design.md \u2014 DraftMesh");
  });

  it("uses the basename of a nested path, not the path", () => {
    expect(documentTitleFor({ path: "specs/auth/auth-design.md" })).toBe(
      "auth-design.md \u2014 DraftMesh",
    );
  });

  it("ignores a trailing slash", () => {
    expect(documentTitleFor({ path: "specs/auth/" })).toBe("auth \u2014 DraftMesh");
  });

  it("falls back to the bare product name for a degenerate path", () => {
    // "" and "/" have no segment to name the tab after; " \u2014 DraftMesh"
    // and "/ \u2014 DraftMesh" are both worse than naming nothing.
    expect(documentTitleFor({ path: "" })).toBe(DEFAULT_TITLE);
    expect(documentTitleFor({ path: "/" })).toBe(DEFAULT_TITLE);
    expect(documentTitleFor({ path: "//" })).toBe(DEFAULT_TITLE);
  });
});
