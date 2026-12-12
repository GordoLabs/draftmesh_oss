// @vitest-environment jsdom
/**
 * Issue #883 — the reference grammar (`tokenizeReferences`) and the remark
 * plugin that turns prose references into render-time links without touching
 * the file (spec D1). The end-to-end cases render through the SAME pipeline
 * the app uses (react-markdown = remark-parse → remark-gfm → plugins →
 * remark-rehype → rehype plugins) with `makeRehypeSourcePos`, and assert on
 * the emitted attributes and `data-sourcepos` offsets.
 */
import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import remarkDmReferences from "../src/ui/remark-dm-references";
import { makeRehypeSourcePos } from "../src/ui/markdown-view";
import { GITHUB_ISSUE_URL, tokenizeReferences } from "../src/workspaces/doc-ref-tokenizer";

type Repo = { owner: string; repo: string } | null;

function render(src: string, defaultRepo: Repo = null): HTMLElement {
  const html = renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      {
        remarkPlugins: [remarkGfm, [remarkDmReferences, { defaultRepo }]],
        rehypePlugins: [makeRehypeSourcePos(0)],
        skipHtml: true,
      },
      src
    )
  );
  const root = document.createElement("div");
  root.innerHTML = html;
  return root;
}

/** [startOffset, endOffset] from an element's `data-sourcepos`. */
function offsets(el: Element): [number, number] {
  const m = /^\d+:\d+:(\d+)-\d+:\d+:(\d+)$/.exec(el.getAttribute("data-sourcepos") ?? "");
  if (m === null) throw new Error(`no data-sourcepos on ${el.outerHTML}`);
  return [Number(m[1]), Number(m[2])];
}

interface Node {
  type: string;
  children?: Node[];
  data?: Record<string, unknown>;
  position?: { start: { line: number; column: number; offset?: number }; end: { line: number; column: number; offset?: number } };
  value?: string;
}

function mdast(src: string, defaultRepo: Repo = null): Node {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkDmReferences, { defaultRepo });
  return processor.runSync(processor.parse(src), src) as unknown as Node;
}

/** Every node the plugin emitted (a dmDocRef, or a link carrying dmRef). */
function emittedNodes(tree: Node): Node[] {
  const out: Node[] = [];
  const walk = (n: Node): void => {
    if (n.type === "dmDocRef" || (n.type === "link" && n.data?.["dmRef"] !== undefined)) out.push(n);
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);
  return out;
}

describe("tokenizeReferences — grammar", () => {
  it("finds a doc path and stops before sentence punctuation", () => {
    const text = "See notes.md.";
    const [t, ...rest] = tokenizeReferences(text);
    expect(rest).toHaveLength(0);
    expect(t).toMatchObject({ kind: "doc", path: "notes.md", raw: "notes.md", start: 4, end: 12 });
    expect(text.slice(t!.start, t!.end)).toBe("notes.md");
  });

  it("accepts nested, relative and root paths, with a fragment", () => {
    expect(tokenizeReferences("open product/overview.md now")).toEqual([
      { kind: "doc", start: 5, end: 24, raw: "product/overview.md", path: "product/overview.md" },
    ]);
    expect(tokenizeReferences("./a/b.md#sec")).toEqual([
      { kind: "doc", start: 0, end: 12, raw: "./a/b.md#sec", path: "./a/b.md", fragment: "sec" },
    ]);
    expect(tokenizeReferences("see ../specs/foo-design.md, then")[0]).toMatchObject({ path: "../specs/foo-design.md" });
    expect(tokenizeReferences("/root.md")).toEqual([{ kind: "doc", start: 0, end: 8, raw: "/root.md", path: "/root.md" }]);
    expect(tokenizeReferences("(a.md#intro.)")[0]).toMatchObject({ path: "a.md", fragment: "intro", raw: "a.md#intro" });
    expect(tokenizeReferences("my%20notes.md")[0]).toMatchObject({ path: "my%20notes.md" });
  });

  it("needs a listable extension and real boundaries on both sides", () => {
    expect(tokenizeReferences("notes.txt and archive.zip")).toEqual([]);
    expect(tokenizeReferences("prefixnotes.md")).toHaveLength(1); // a whole word is fine…
    expect(tokenizeReferences("x=notes.md")).toEqual([]); // …but `=` is not a start boundary
    expect(tokenizeReferences("notes.mdx")).toEqual([]);
    expect(tokenizeReferences("notes.md/child")).toEqual([]);
    expect(tokenizeReferences("a .md b")).toEqual([]); // no name before the extension
    expect(tokenizeReferences('"quoted.md" and [braced.md]').map((t) => t.raw)).toEqual(["quoted.md", "braced.md"]);
  });

  it("never tokenizes inside a URL", () => {
    expect(tokenizeReferences("https://x.y/a.md")).toEqual([]);
    expect(tokenizeReferences("at https://x.y/docs/'a.md' ok")).toEqual([]);
    expect(tokenizeReferences("https://github.com/o/r#12")).toEqual([]);
  });

  it("GitHub references: owner/repo#N and bare #N", () => {
    expect(tokenizeReferences("fixed in ExampleCo/draftmesh_example#312.")).toEqual([
      {
        kind: "github",
        start: 9,
        end: 40,
        raw: "ExampleCo/draftmesh_example#312",
        owner: "ExampleCo",
        repo: "draftmesh_example",
        number: 312,
      },
    ]);
    expect(tokenizeReferences("owner/repo#12")[0]).toMatchObject({ kind: "github", owner: "owner", repo: "repo", number: 12 });
    expect(tokenizeReferences("#12")).toEqual([{ kind: "github", start: 0, end: 3, raw: "#12", number: 12 }]);
    expect(tokenizeReferences("(see #7)")[0]).toMatchObject({ raw: "#7", number: 7 });
    // a dotted repo whose name looks like a listable file reads as GitHub
    expect(tokenizeReferences("vercel/next.js#123")[0]).toMatchObject({ kind: "github", repo: "next.js", number: 123 });
    // …while a markdown document with a numeric fragment stays a document
    expect(tokenizeReferences("docs/a.md#12")[0]).toMatchObject({ kind: "doc", path: "docs/a.md", fragment: "12" });
  });

  it("never matches a colour, an over-long number, or an issue glued to a word", () => {
    expect(tokenizeReferences("color: #ff8800;")).toEqual([]);
    expect(tokenizeReferences("#1234567")).toEqual([]);
    expect(tokenizeReferences("issue#12 x#3")).toEqual([]);
    expect(tokenizeReferences("#12abc #12-3")).toEqual([]);
    expect(tokenizeReferences("o/r#1234567890")).toEqual([]);
  });

  it("GITHUB_ISSUE_URL is the issues URL (GitHub redirects PRs)", () => {
    expect(GITHUB_ISSUE_URL("o", "r", 5)).toBe("https://github.com/o/r/issues/5");
  });
});

describe("remarkDmReferences — rendered output", () => {
  it("(a) emits a doc-ref span and a GitHub link with the source text", () => {
    const root = render("See notes.md and ExampleCo/draftmesh_example#312 today.");
    const span = root.querySelector("span[data-dm-docref]");
    expect(span?.getAttribute("data-dm-docref")).toBe("notes.md");
    expect(span?.textContent).toBe("notes.md");
    expect(span?.hasAttribute("data-dm-docref-fragment")).toBe(false);
    const a = root.querySelector("a[data-dm-autolink='github']");
    expect(a?.getAttribute("href")).toBe("https://github.com/ExampleCo/draftmesh_example/issues/312");
    expect(a?.textContent).toBe("ExampleCo/draftmesh_example#312");
    expect(root.textContent).toBe("See notes.md and ExampleCo/draftmesh_example#312 today.");
  });

  it("carries the fragment as its own attribute", () => {
    const span = render("go to ./a/b.md#sec now").querySelector("span[data-dm-docref]");
    expect(span?.getAttribute("data-dm-docref")).toBe("./a/b.md");
    expect(span?.getAttribute("data-dm-docref-fragment")).toBe("sec");
    expect(span?.textContent).toBe("./a/b.md#sec");
  });

  it("bare #N links only with a default repo; #ff8800 never", () => {
    const without = render("Fixes #12 and #ff8800.");
    expect(without.querySelector("a")).toBeNull();
    expect(without.textContent).toBe("Fixes #12 and #ff8800.");
    const withRepo = render("Fixes #12 and #ff8800.", { owner: "ExampleCo", repo: "draftmesh_example" });
    const links = withRepo.querySelectorAll("a[data-dm-autolink='github']");
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe("https://github.com/ExampleCo/draftmesh_example/issues/12");
    expect(links[0]!.textContent).toBe("#12");
  });

  it("(b) a later paragraph's data-sourcepos is identical to the same document without references", () => {
    const withRefs = "Read notes.md and ExampleCo/x#3 or #9 today.\n\nSecond paragraph here.\n\n- item";
    const plain = "Read xxxxxxxx and xxxxxxxxxxxxx or xx today.\n\nSecond paragraph here.\n\n- item";
    expect(plain.length).toBe(withRefs.length);
    const a = render(withRefs, { owner: "o", repo: "r" });
    const b = render(plain, { owner: "o", repo: "r" });
    expect(a.querySelectorAll("[data-dm-docref], [data-dm-autolink]")).toHaveLength(3);
    const pick = (root: HTMLElement): string[] =>
      [...root.querySelectorAll("p, ul, li")].map((el) => el.getAttribute("data-sourcepos") ?? "");
    expect(pick(a)).toEqual(pick(b));
    expect(pick(a)[1]).toMatch(/:46-/);
  });

  it("(d) every emitted node's data-sourcepos equals its source slice — incl. blockquote / list continuations, escapes and entities", () => {
    const src = [
      "Lead notes.md here.",
      "",
      "> quoted first line",
      "> and specs/x.md second",
      "",
      "- item one",
      "  continues o/r#41 here",
      "",
      "Esc \\_ then a/b.md and &amp; then c.md.",
      "",
      "Tab\tthen d.md end",
    ].join("\n");
    const root = render(src);
    const tokens = ["notes.md", "specs/x.md", "o/r#41", "a/b.md", "c.md", "d.md"];
    const els = [...root.querySelectorAll("[data-dm-docref], [data-dm-autolink]")];
    expect(els.map((el) => el.textContent)).toEqual(tokens);
    for (const el of els) {
      const [s, e] = offsets(el);
      expect(src.slice(s, e), el.outerHTML).toBe(el.textContent);
      expect(s).toBe(src.indexOf(el.textContent!));
    }
  });

  it("(d) mdast positions: emitted nodes and the remaining text pieces cover the parent exactly, with correct line/column", () => {
    const src = "> first line\n> see notes.md and o/r#2 end";
    const tree = mdast(src);
    const nodes = emittedNodes(tree);
    expect(nodes).toHaveLength(2);
    for (const n of nodes) {
      const text = n.children?.[0]?.value ?? "";
      const { start, end } = n.position!;
      expect(src.slice(start.offset, end.offset)).toBe(text);
      expect(n.children?.[0]?.position).toEqual(n.position);
      // line/column point into the SOURCE (after the `> ` prefix)
      const lineStart = src.lastIndexOf("\n", start.offset! - 1) + 1;
      expect(start.line).toBe(2);
      expect(start.column).toBe(start.offset! - lineStart + 1);
      expect(end.column).toBe(end.offset! - lineStart + 1);
    }
    // The paragraph's children tile its range without gaps or overlaps.
    const para = tree.children![0]!.children![0]!;
    const kids = para.children!;
    expect(kids[0]!.position!.start.offset).toBe(para.position!.start.offset);
    expect(kids[kids.length - 1]!.position!.end.offset).toBe(para.position!.end.offset);
    for (let i = 1; i < kids.length; i++) {
      expect(kids[i]!.position!.start.offset).toBe(kids[i - 1]!.position!.end.offset);
    }
  });

  it("(c) nothing inside inline code, fenced code, an existing link, an image or an html marker is detected", () => {
    const control = mdast("plain notes.md and o/r#1");
    expect(emittedNodes(control)).toHaveLength(2);
    for (const src of [
      "use `notes.md` and `o/r#1`",
      "```\nnotes.md o/r#1\n```",
      "    indented notes.md o/r#1",
      "[see notes.md o/r#1](other.md)",
      "[ref notes.md][r]\n\n[r]: notes.md",
      "![notes.md o/r#1](notes.md)",
      "<!-- @draftmesh{\"id\":\"m1\",\"quote\":\"notes.md o/r#1\"} -->",
      "<span title=\"notes.md\">x</span>",
      "https://example.com/notes.md and www.example.com/a.md",
    ]) {
      expect(emittedNodes(mdast(src, { owner: "o", repo: "r" })), src).toEqual([]);
    }
    // …and the rendered output carries no reference markup for them either.
    const root = render("use `notes.md`, [see notes.md](x.md) and ![notes.md](notes.md)");
    expect(root.querySelector("[data-dm-docref], [data-dm-autolink]")).toBeNull();
  });

  it("detects inside emphasis, headings and table cells", () => {
    const root = render("# About notes.md\n\n*see a.md*\n\n| h |\n|---|\n| b.md |");
    expect([...root.querySelectorAll("[data-dm-docref]")].map((e) => e.textContent)).toEqual([
      "notes.md",
      "a.md",
      "b.md",
    ]);
  });
});
