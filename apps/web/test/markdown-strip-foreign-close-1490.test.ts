// Issue #1490: the marker scan treats a non-marker `<!--` ahead of a marker as
// literal text. Markdown disagrees when that `<!--` starts a line or sits in
// running prose: there it opens an html node that runs to the marker's `-->`.
// Stripping the whole marker left that `<!--` unclosed, and the re-parsed text
// lost everything after it. The render strip keeps such a marker's `-->`.

import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import ReactMarkdown from "react-markdown";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import { stripMarkersForRender } from "../src/ui/markdown-strip";

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"private note"}} -->';

function render(text: string): string {
  return renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkFrontmatter], skipHtml: true }, text)
  );
}

describe("a marker that closes an earlier markdown comment keeps its `-->` (#1490)", () => {
  it("renders the document after a line-start stray `<!--` and a marker", () => {
    const content = `# T\n\n<!-- stray opener\n\nPara A.\n\nPara B. ${MARKER}\n\nPara C.\n\nPara D.\n`;
    const stripped = stripMarkersForRender(content).text;
    expect(stripped).not.toContain("@draftmesh");
    const html = render(stripped);
    // Exactly what the raw document renders: markdown hides A and B.
    expect(html).toBe(render(content));
    expect(html).toContain("Para C.");
    expect(html).toContain("Para D.");
  });

  it("keeps an inline html note hidden when a marker closes it", () => {
    const content = `# T\n\nPara <!-- secret note ${MARKER} tail.\n\nNext.\n`;
    const html = render(stripMarkersForRender(content).text);
    expect(html).not.toContain("secret note");
    expect(html).toContain("tail.");
    expect(html).toContain("Next.");
  });

  it("removes the whole marker when the stray `<!--` is in a code span", () => {
    const content = `Prose with \`<!--\` in a code span.\n\nPara B.\n${MARKER}\n\nPara C.\n`;
    const stripped = stripMarkersForRender(content).text;
    expect(stripped).not.toContain("@draftmesh");
    expect(stripped).not.toContain("-->");
    expect(render(stripped)).toContain("Para C.");
  });

  it("removes the whole marker after a comment that is already closed on its line", () => {
    const content = `<!-- a --> text ${MARKER}\n\nNext.\n`;
    expect(stripMarkersForRender(content).text).not.toContain("@draftmesh");
    expect(stripMarkersForRender(content).text).not.toMatch(/text\s*-->/u);
  });
});
