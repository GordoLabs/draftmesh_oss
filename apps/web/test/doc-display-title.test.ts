// Epic #406 Phase 0+1: what the header calls the open document.
import { describe, expect, it } from "vitest";
import { docDisplayTitle, docKicker } from "../src/workspaces/doc-display-title";

describe("docDisplayTitle", () => {
  it("takes the FIRST heading by position, not the first H1", () => {
    const source = "## Overview\n\nSome prose.\n\n# A later top-level heading\n";
    expect(docDisplayTitle(source, "plans/2026-09-14-ui.md")).toBe("Overview");
  });

  it("strips a marker comment out of the heading it shares a line with", () => {
    const source =
      '# Relevance-gated chrome <!-- @draftmesh{"v":1,"type":"comment","id":"c-1"} -->\n\nBody.\n';
    expect(docDisplayTitle(source, "specs/x.md")).toBe("Relevance-gated chrome");
  });

  it("skips a heading that is NOTHING but a marker and falls through to the next", () => {
    // The scan labels such a heading "Untitled section" (#230) — right for a
    // section picker, useless as a document title.
    const source =
      '# <!-- @draftmesh{"v":1,"type":"comment","id":"c-1"} -->\n\n## Real title\n\nBody.\n';
    expect(docDisplayTitle(source, "specs/fallback.md")).toBe("Real title");
  });

  it("falls back to the basename when the source has no usable heading", () => {
    expect(docDisplayTitle("just prose, no headings\n", "a/b/plan.md")).toBe("plan.md");
    expect(docDisplayTitle("", "a/b/plan.md")).toBe("plan.md");
    expect(docDisplayTitle(null, "a/b/plan.md")).toBe("plan.md");
    expect(docDisplayTitle(undefined, "plan.md")).toBe("plan.md");
  });
});

describe("docKicker", () => {
  it("is empty at the workspace root", () => {
    expect(docKicker("plan.md")).toBe("");
    expect(docKicker("/plan.md")).toBe("");
  });

  it("renders the folder trail with a trailing slash", () => {
    expect(docKicker("requirements/SUMMARY.md")).toBe("requirements /");
    expect(docKicker("a/b/c.md")).toBe("a/b /");
    expect(docKicker("/a/b/c.md")).toBe("a/b /");
  });
});
