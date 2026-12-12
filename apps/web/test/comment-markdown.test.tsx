// @vitest-environment jsdom
//
// CommentMarkdown: agent-authored comment bodies are full markdown, and may
// carry inline HTML. This is the only render path in the app with rehype-raw,
// so its sanitization allowlist is the whole safety story — these tests are the
// invariant, not a nicety.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { render, cleanup } from "@testing-library/react";
import { CommentMarkdown } from "../src/ui/comment-markdown";

const __dirname = dirname(fileURLToPath(import.meta.url));

afterEach(() => {
  cleanup();
});

describe("CommentMarkdown — GFM rendering", () => {
  it("renders bold and inline code", () => {
    const { container } = render(<CommentMarkdown content="This is **bold** and `code`." />);
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("code")?.textContent).toBe("code");
  });

  it("renders a bullet list", () => {
    const { container } = render(<CommentMarkdown content={"- one\n- two\n"} />);
    const items = container.querySelectorAll("li");
    expect(items.length).toBe(2);
    expect(items[0]?.textContent).toBe("one");
    expect(items[1]?.textContent).toBe("two");
  });

  it("renders a fenced code block and keeps its language class", () => {
    const { container } = render(
      <CommentMarkdown content={"```js\nconst a = 1;\n```\n"} />
    );
    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    const code = pre?.querySelector("code");
    expect(code?.textContent).toContain("const a = 1;");
    // rehype-sanitize's schema must not strip `language-js` off the <code>.
    expect(code?.className).toContain("language-js");
  });

  it("renders a link, external links opening in a new tab", () => {
    const { container } = render(
      <CommentMarkdown content="see [the docs](https://example.com/x)" />
    );
    const a = container.querySelector("a");
    expect(a?.getAttribute("href")).toBe("https://example.com/x");
    expect(a?.getAttribute("target")).toBe("_blank");
    expect(a?.getAttribute("rel")).toContain("noreferrer");
  });

  it("renders a GFM table", () => {
    const { container } = render(
      <CommentMarkdown content={"| a | b |\n| - | - |\n| 1 | 2 |\n"} />
    );
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelectorAll("th").length).toBe(2);
    expect(container.querySelectorAll("tbody td").length).toBe(2);
  });

  it("renders a blockquote", () => {
    const { container } = render(<CommentMarkdown content="> quoted line" />);
    expect(container.querySelector("blockquote")?.textContent).toContain("quoted line");
  });

  it("renders plain text unchanged", () => {
    const { container } = render(<CommentMarkdown content="just a sentence." />);
    expect(container.textContent).toBe("just a sentence.");
  });
});

describe("CommentMarkdown — raw HTML is rendered, through the allowlist", () => {
  it("renders allowlisted inline HTML", () => {
    const { container } = render(<CommentMarkdown content="a <b>bee</b> here" />);
    expect(container.querySelector("b")?.textContent).toBe("bee");
  });

  it("renders <details>/<summary>", () => {
    const { container } = render(
      <CommentMarkdown content={"<details><summary>More</summary>\n\nhidden\n\n</details>"} />
    );
    expect(container.querySelector("details")).not.toBeNull();
    expect(container.querySelector("summary")?.textContent).toBe("More");
  });
});

describe("CommentMarkdown — sanitization", () => {
  it("strips <script>", () => {
    const { container } = render(
      <CommentMarkdown content={"before\n\n<script>alert(1)</script>\n\nafter"} />
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.innerHTML).not.toContain("<script");
    expect(container.innerHTML).not.toContain("alert(1)");
  });

  it("strips event-handler attributes", () => {
    const { container } = render(
      <CommentMarkdown content={'<img src="x" onerror="alert(1)">'} />
    );
    expect(container.innerHTML).not.toContain("onerror");
    expect(container.querySelector("img")?.getAttribute("onerror")).toBeNull();
  });

  it("strips <iframe>", () => {
    const { container } = render(
      <CommentMarkdown content={'<iframe src="https://evil.example"></iframe>'} />
    );
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.innerHTML).not.toContain("<iframe");
  });

  it("strips <style> — element AND its CSS text", () => {
    const { container } = render(
      <CommentMarkdown content={"<style>body{display:none}</style>"} />
    );
    expect(container.querySelector("style")).toBeNull();
    expect(container.innerHTML).not.toContain("<style");
    // Review finding: hast-util-sanitize UNWRAPS a disallowed element (keeping
    // its children) unless the tag is in `strip` — whose default is `script`
    // alone. Asserting only element-absence passed while the CSS source was
    // rendered verbatim as visible comment text.
    expect(container.textContent).not.toContain("display:none");
    expect(container.textContent?.trim()).toBe("");
  });

  it("does not let a comment author carry app utility classes onto a <span>", () => {
    // Review finding (blocker): an unrestricted `className` on `span` let a
    // comment body pull `fixed inset-0 z-50` out of the app's own Tailwind
    // bundle — a full-viewport clickable overlay rendered from stored comment
    // content (UI redress). The schema must NOT widen `className`.
    const { container } = render(
      <CommentMarkdown
        content={
          '<a href="https://evil.example/phish">' +
          '<span class="fixed inset-0 z-50 block bg-white">x</span></a>'
        }
      />
    );
    const span = container.querySelector("span:not(.dm-external-icon)");
    expect(span).not.toBeNull();
    expect(span?.getAttribute("class")).toBeNull();
    expect(container.innerHTML).not.toContain("inset-0");
    expect(container.innerHTML).not.toContain("z-50");
  });

  it("keeps `language-*` on <code> but drops any other class", () => {
    const { container } = render(
      <CommentMarkdown content={'<code class="fixed inset-0 z-50">y</code>'} />
    );
    expect(container.innerHTML).not.toContain("inset-0");
    // The allowed-but-restricted entry (`className` limited to /^language-./)
    // is what makes the fenced-code test above pass; this pins that it is a
    // restriction and not a blanket allow.
    expect(container.querySelector("code")?.className).toBe("");
  });

  it("drops a javascript: href", () => {
    const { container } = render(
      // eslint-disable-next-line no-script-url
      <CommentMarkdown content={'<a href="javascript:alert(1)">click</a>'} />
    );
    expect(container.innerHTML).not.toContain("javascript:");
  });

  it("renders nothing visible for an embedded @draftmesh marker envelope", () => {
    // HTML comments are not in the allowlist (allowComments is off), so raw
    // marker syntax pasted into a comment body never reaches the DOM.
    const { container } = render(
      <CommentMarkdown
        content={'body\n\n<!-- @draftmesh{"type":"comment","id":"x"} -->\n'}
      />
    );
    expect(container.textContent).not.toContain("@draftmesh");
    expect(container.innerHTML).not.toContain("@draftmesh");
  });
});

// ---------------------------------------------------------------------------
// CSS source contract
//
// jsdom applies no imported stylesheet, so — exactly as
// markdown-table-borders.test.tsx does — the rules are asserted as SOURCE TEXT.
// ---------------------------------------------------------------------------

describe("CommentMarkdown — .prose-comment CSS contract", () => {
  const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8").replace(/\s+/g, " ");

  it("resets white-space, so a host's pre-wrap does not hard-break markdown prose", () => {
    // Review finding: `.dm-guest-comment-text` and `.dm-m-msg-body` both set
    // `white-space: pre-wrap` from when their contents were a raw text node.
    // Inherited into parsed markdown, every soft wrap in the SOURCE became a
    // hard line break on screen — an agent comment wrapped at 80 columns
    // rendered as a ragged column instead of reflowing.
    expect(css).toMatch(/\.prose-comment \{[^}]*white-space: normal/);
  });

  it("keeps fenced code on `white-space: pre`", () => {
    // The reset above must not reach inside a code fence.
    expect(css).toMatch(/\.prose-comment pre code \{[^}]*white-space: pre/);
  });
});

// ---------------------------------------------------------------------------
// Issue #762: opt-in inert images (a suggestion's reason). Comment bodies keep
// rendering images exactly as before.
// ---------------------------------------------------------------------------

describe("CommentMarkdown — inertImages", () => {
  const BODY = 'Look ![shot](https://example.invalid/s.png) and <img src="https://example.invalid/r.png" alt="raw">';

  it("without inertImages a comment-body image still renders <img>", () => {
    const { container } = render(<CommentMarkdown content={BODY} />);
    const imgs = container.querySelectorAll("img");
    expect(imgs.length).toBe(2);
    expect(imgs[0]?.getAttribute("src")).toBe("https://example.invalid/s.png");
    expect(container.querySelector("[data-dm-inert-image]")).toBeNull();
  });

  it("with inertImages there is no <img> and the placeholder shows", () => {
    const { container } = render(<CommentMarkdown content={BODY} inertImages />);
    expect(container.querySelector("img")).toBeNull();
    const placeholders = [...container.querySelectorAll("[data-dm-inert-image]")].map(
      (n) => n.textContent
    );
    expect(placeholders).toEqual(["[image: shot]", "[image: raw]"]);
  });

  it("with inertImages and mentions, images stay inert", () => {
    const { container } = render(
      <CommentMarkdown
        content={"@Sasha see ![s](https://example.invalid/s.png)"}
        mentions={[{ name: "Sasha", principalId: "p1" }]}
        inertImages
      />
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-dm-mention-pill]")).not.toBeNull();
    expect(container.querySelector("[data-dm-inert-image]")?.textContent).toBe("[image: s]");
  });
});
