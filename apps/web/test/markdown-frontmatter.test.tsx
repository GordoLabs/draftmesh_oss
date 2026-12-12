// @vitest-environment jsdom
//
// YAML frontmatter at the top of a document must not render as visible prose.
// remark-frontmatter parses the leading --- block as a yaml mdast node;
// react-markdown has no renderer for it, so it produces no DOM. Docs without
// frontmatter must be unaffected. The fixture below happens to reuse the
// `draftmesh_import:` shape once written by the (now-removed) chat-import
// feature — those on-disk docs must keep opening as ordinary markdown with
// the frontmatter rendered inert, so this generic suppression behavior stays
// covered even though the feature that produced the fixture is gone.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProseMarkdown } from "../src/ui/markdown-view";

afterEach(cleanup);

const FRONTMATTER_DOC = `---
draftmesh_import:
  sourceId: "claude-code"
  sourceConversationId: "abc"
  importedAt: "2026-06-17T00:00:00.000Z"
  sourceUpdatedAt: "2026-06-16T00:00:00.000Z"
---

## User

Hello`;

describe("ProseMarkdown frontmatter suppression", () => {
  it("does not render frontmatter keys as prose text", () => {
    const { container } = render(<ProseMarkdown content={FRONTMATTER_DOC} />);
    const text = container.textContent ?? "";
    expect(text).not.toContain("draftmesh_import");
    expect(text).not.toContain("sourceId");
    expect(text).not.toContain("sourceConversationId");
    expect(text).not.toContain("importedAt");
  });

  it("does not render a stray <hr> for the frontmatter fences", () => {
    const { container } = render(<ProseMarkdown content={FRONTMATTER_DOC} />);
    expect(container.querySelector("hr")).toBeNull();
  });

  it("renders the body content after the frontmatter block", () => {
    const { container } = render(<ProseMarkdown content={FRONTMATTER_DOC} />);
    const heading = container.querySelector("h2");
    expect(heading).not.toBeNull();
    expect(heading!.textContent).toBe("User");
    expect(container.textContent).toContain("Hello");
  });

  it("renders a normal doc with no frontmatter exactly as before", () => {
    const normalDoc = "## Title\n\nSome paragraph text.";
    const { container } = render(<ProseMarkdown content={normalDoc} />);
    const heading = container.querySelector("h2");
    expect(heading).not.toBeNull();
    expect(heading!.textContent).toBe("Title");
    expect(container.textContent).toContain("Some paragraph text.");
    expect(container.querySelector("hr")).toBeNull();
  });
});
