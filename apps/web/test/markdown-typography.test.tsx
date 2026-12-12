// @vitest-environment jsdom
//
// LAYOUT-006: Markdown typography in the .prose-dm render surface must produce
// visible headings, lists, blockquotes, code blocks, rules, and emphasis that
// match the approved prototype design.
//
// Two groups, because jsdom does NOT apply or compute styles from imported
// stylesheets (getComputedStyle returns only inline styles + UA defaults):
//   A. Render structure — prove the surface the CSS targets actually emits
//      semantic h1/h2/ul/ol/blockquote/code/pre/hr/strong/em under .prose-dm
//      (and that the empty-doc note is unaffected).
//   B. CSS source contract — read styles.css as text and assert the typography
//      rules exist, are scoped under .prose-dm, set non-none list markers,
//      monospace fonts for code, etc., and that no rule leaks to global chrome
//      or overrides the marker highlight (<mark>/.dm-hl).

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProseMarkdown } from "../src/ui/markdown-view";

const __dirname = dirname(fileURLToPath(import.meta.url));

afterEach(cleanup);

// ---------------------------------------------------------------------------
// Group A — render structure
// ---------------------------------------------------------------------------

describe("LAYOUT-006 markdown render structure", () => {
  it("emits h1/h2/h3 under .prose-dm for ATX headings", () => {
    const { container } = render(
      <ProseMarkdown content={"# H1\n\n## H2\n\n### H3\n"} />,
    );
    expect(container.querySelector(".prose-dm h1")).not.toBeNull();
    expect(container.querySelector(".prose-dm h2")).not.toBeNull();
    expect(container.querySelector(".prose-dm h3")).not.toBeNull();
  });

  it("emits ul with two li items for a bullet list", () => {
    const { container } = render(<ProseMarkdown content={"- a\n- b\n"} />);
    const ul = container.querySelector(".prose-dm ul");
    expect(ul).not.toBeNull();
    expect(ul!.querySelectorAll("li")).toHaveLength(2);
  });

  it("emits ol with two li items for an ordered list", () => {
    const { container } = render(<ProseMarkdown content={"1. one\n2. two\n"} />);
    const ol = container.querySelector(".prose-dm ol");
    expect(ol).not.toBeNull();
    expect(ol!.querySelectorAll("li")).toHaveLength(2);
  });

  it("emits a nested ul (ul > li > ul) for a nested bullet list", () => {
    const { container } = render(
      <ProseMarkdown content={"- a\n  - nested\n"} />,
    );
    // A nested list produces a ul inside a li inside the outer ul.
    expect(container.querySelector(".prose-dm ul ul")).not.toBeNull();
  });

  it("emits blockquote under .prose-dm for a block quote", () => {
    const { container } = render(<ProseMarkdown content={"> quote\n"} />);
    expect(container.querySelector(".prose-dm blockquote")).not.toBeNull();
  });

  it("emits code under .prose-dm for inline code", () => {
    const { container } = render(<ProseMarkdown content={"`code`\n"} />);
    expect(container.querySelector(".prose-dm code")).not.toBeNull();
  });

  it("emits pre > code under .prose-dm for a fenced code block", () => {
    const { container } = render(
      <ProseMarkdown content={"```js\nconsole.log('hi');\n```\n"} />,
    );
    const pre = container.querySelector(".prose-dm pre");
    expect(pre).not.toBeNull();
    expect(pre!.querySelector("code")).not.toBeNull();
  });

  it("emits hr under .prose-dm for a thematic break", () => {
    // Surrounding text ensures the --- is parsed as a thematic break, not
    // a setext heading underline.
    const { container } = render(
      <ProseMarkdown content={"a\n\n---\n\nb\n"} />,
    );
    expect(container.querySelector(".prose-dm hr")).not.toBeNull();
  });

  it("emits strong and em under .prose-dm for bold and italic", () => {
    const { container } = render(
      <ProseMarkdown content={"**bold** _italic_\n"} />,
    );
    expect(container.querySelector(".prose-dm strong")).not.toBeNull();
    expect(container.querySelector(".prose-dm em")).not.toBeNull();
  });

  it("renders an empty-doc status note with no prose elements for empty content", () => {
    const { container } = render(<ProseMarkdown content="" />);
    const status = container.querySelector("[role=status]");
    expect(status).not.toBeNull();
    expect(status!.textContent).toBe("This document is empty.");
    // AC edge case: empty doc must not accidentally emit prose elements.
    expect(container.querySelector("h1")).toBeNull();
    expect(container.querySelector("ul")).toBeNull();
    expect(container.querySelector("blockquote")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Group B — CSS source contract
// ---------------------------------------------------------------------------

describe("LAYOUT-006 styles.css typography contract", () => {
  // Collapse whitespace so selector/declaration matching is robust to formatting.
  // Resolve relative to this test file (test/ is a sibling of src/ under apps/web/).
  const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8").replace(/\s+/g, " ");

  // --- AC1: Headings decrease in size across levels ---

  it(".prose-dm h1 has font-size 30px and font-weight 700", () => {
    expect(css).toMatch(/\.prose-dm h1 \{[^}]*font-size: 30px/);
    expect(css).toMatch(/\.prose-dm h1 \{[^}]*font-weight: 700/);
  });

  it(".prose-dm h2 has font-size 19px (smaller than h1)", () => {
    expect(css).toMatch(/\.prose-dm h2 \{[^}]*font-size: 19px/);
  });

  it(".prose-dm h3 has font-size 16px (smaller than h2)", () => {
    expect(css).toMatch(/\.prose-dm h3 \{[^}]*font-size: 16px/);
  });

  // --- AC2: Lists have visible markers and indentation ---

  it(".prose-dm ul/ol sets non-zero padding-left and margin", () => {
    // The combined rule covers both list types.
    expect(css).toMatch(/\.prose-dm ul,[^}]*padding-left:/);
    expect(css).toMatch(/\.prose-dm ul,[^}]*margin:/);
  });

  it(".prose-dm ul sets list-style to disc (not none)", () => {
    expect(css).toMatch(/\.prose-dm ul \{[^}]*list-style: disc/);
  });

  it(".prose-dm ol sets list-style to decimal (not none)", () => {
    expect(css).toMatch(/\.prose-dm ol \{[^}]*list-style: decimal/);
  });

  it("no .prose-dm list rule sets list-style: none", () => {
    // Ensure markers are never suppressed under .prose-dm.
    expect(css).not.toMatch(/\.prose-dm (ul|ol|li)[^}]*list-style:\s*none/);
  });

  it("a nested-list rule (li > ul / li > ol) provides its own padding-left", () => {
    expect(css).toMatch(/\.prose-dm li > (ul|ol)[^}]*padding-left:/);
  });

  // --- AC3: Blockquote, code, hr, and emphasis are styled ---

  it(".prose-dm blockquote has border-left, font-style italic, and padding-left", () => {
    expect(css).toMatch(/\.prose-dm blockquote \{[^}]*border-left:/);
    expect(css).toMatch(/\.prose-dm blockquote \{[^}]*font-style: italic/);
    expect(css).toMatch(/\.prose-dm blockquote \{[^}]*padding-left:/);
  });

  it(".prose-dm code uses a monospace font-family and has a background", () => {
    expect(css).toMatch(/\.prose-dm code \{[^}]*font-family:[^}]*(ui-monospace|monospace)/);
    expect(css).toMatch(/\.prose-dm code \{[^}]*background(-color)?:/);
  });

  it(".prose-dm pre uses a monospace font-family and has a background", () => {
    expect(css).toMatch(/\.prose-dm pre \{[^}]*font-family:[^}]*(ui-monospace|monospace)/);
    expect(css).toMatch(/\.prose-dm pre \{[^}]*background(-color)?:/);
  });

  it(".prose-dm hr has a border (thematic divider)", () => {
    expect(css).toMatch(/\.prose-dm hr \{[^}]*border(-top)?:/);
  });

  it(".prose-dm strong has font-weight 700", () => {
    expect(css).toMatch(/\.prose-dm strong \{[^}]*font-weight: 700/);
  });

  it(".prose-dm em has font-style italic", () => {
    expect(css).toMatch(/\.prose-dm em \{[^}]*font-style: italic/);
  });

  // --- AC4: Table regression guard — existing border-collapse must not be removed ---

  it(".prose-dm table still has border-collapse: collapse (regression guard)", () => {
    expect(css).toMatch(/\.prose-dm table \{[^}]*border-collapse: collapse/);
  });

  // --- AC constraint: no wildcard, all rules scoped, marker coexistence ---

  it("introduces no broad wildcard selector under .prose-dm", () => {
    expect(css).not.toMatch(/\.prose-dm \*/);
  });

  it("every typography element rule is .prose-dm-scoped (no global leaks)", () => {
    // A bare element name at the start of a rule (after `}` / start of file, or
    // after a comma in a selector list) with no `.prose-dm` context would restyle
    // the app chrome globally and must not appear.  We check for an element that
    // opens a new selector segment (after `}`, `,`, or at string start) without
    // being preceded by a `.prose-dm` chain.  Descendant / combinator selectors
    // like `.prose-dm li > ul` and `.prose-dm pre code` are legitimately scoped
    // and are intentionally not caught here.
    expect(css).not.toMatch(
      /(?:^|[},])\s*(h1|h2|h3|h4|h5|h6|ul|ol|li|blockquote|code|pre|hr|strong|em)\s*\{/,
    );
  });

  it("does not add any rule that overrides the marker highlight (.dm-hl / mark)", () => {
    // New typography rules must not touch <mark> or the .dm-hl highlight class.
    expect(css).not.toMatch(/\.prose-dm mark/);
    expect(css).not.toMatch(/\.dm-hl/);
  });
});
