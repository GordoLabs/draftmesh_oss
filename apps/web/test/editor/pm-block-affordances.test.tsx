// @vitest-environment jsdom
//
// #1460 U4: View's hover affordances on the ProseMirror surface — the block 💬
// (WEB-011; per list item since #208 part B) and the heading 🔗 (#47) — which
// live-preview.ts drew on the rendered CodeMirror surface. A click reports
// SOURCE offsets from the projection's block map, never DOM text; the buttons
// live outside the contenteditable; nothing is offered outside View or on a
// block that is still pending.

import { Editor } from "@tiptap/core";
import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseMarkdownToPm, parseMarkdownToPmProgressive, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { pmExtensions } from "../../src/editor/pm/pm-schema";
import { BlockAffordancesExtension } from "../../src/editor/pm/pm-block-affordances";
import { listItemSourceRanges } from "../../src/editor/pm/pm-anchor-range";

if (!document.elementFromPoint) document.elementFromPoint = () => null;

const R1 = "- **R1.** Sign-in works offline.";
const R2 = "- **R2.** A reviewer can comment on any block.";
const R3 = "- **R3.** Invitations expire after seven days.";
const LIST_DOC = `# Requirements\n\n${R1}\n${R2}\n${R3}\n\nOut of scope: billing.\n`;

let editor: Editor | null = null;

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = "";
});

interface Mounted {
  editor: Editor;
  onBlockComment: ReturnType<typeof vi.fn>;
  onHeadingLink: ReturnType<typeof vi.fn>;
  setActive(active: boolean): void;
}

function mount(source: string, opts: { progressive?: boolean; comment?: boolean } = {}): Mounted {
  const host = document.createElement("div");
  document.body.appendChild(host);
  let active = true;
  let parse: ParseResult | null = null;
  const onBlockComment = vi.fn();
  const onHeadingLink = vi.fn();
  const e = new Editor({
    element: host,
    editable: false,
    content: "",
    extensions: [
      ...pmExtensions(),
      BlockAffordancesExtension.configure({
        getParse: () => parse,
        isActive: () => active,
        getOnBlockComment: () => (opts.comment === false ? undefined : onBlockComment),
        getOnHeadingLink: () => onHeadingLink,
      }),
    ],
  });
  parse = opts.progressive === true
    ? parseMarkdownToPmProgressive(source, e.schema, { eagerChars: 30 })
    : parseMarkdownToPm(source, e.schema);
  e.view.dispatch(e.state.tr.replaceWith(0, e.state.doc.content.size, parse.doc.content));
  editor = e;
  return { editor: e, onBlockComment, onHeadingLink, setActive: (a) => (active = a) };
}

function li(e: Editor, label: string): HTMLElement {
  const found = Array.from(e.view.dom.querySelectorAll("li")).find((el) => el.textContent?.includes(label));
  if (found === undefined) throw new Error(`no li ${label}`);
  return found;
}

function commentBtn(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>("[data-dm-block-comment-btn]");
}

function linkBtn(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>("[data-dm-heading-link-btn]");
}

describe("block 💬 on a list", () => {
  it.each([
    ["first", "R1.", R1],
    ["middle", "R2.", R2],
    ["last", "R3.", R3],
  ])("the %s item's own source range", (_name, label, line) => {
    const m = mount(LIST_DOC);
    fireEvent.mouseOver(li(m.editor, label).querySelector("p") ?? li(m.editor, label));
    const btn = commentBtn();
    expect(btn).not.toBeNull();
    fireEvent.click(btn!);
    const from = LIST_DOC.indexOf(line);
    expect(m.onBlockComment).toHaveBeenCalledTimes(1);
    expect(m.onBlockComment.mock.calls[0]!.slice(0, 2)).toEqual([from, from + line.length]);
  });

  it("is sticky: crossing the list's own box on the way to the button keeps the item", () => {
    const m = mount(LIST_DOC);
    fireEvent.mouseOver(li(m.editor, "R2.").querySelector("p")!);
    fireEvent.mouseOver(li(m.editor, "R2.").parentElement!);
    fireEvent.click(commentBtn()!);
    const from = LIST_DOC.indexOf(R2);
    expect(m.onBlockComment.mock.calls[0]!.slice(0, 2)).toEqual([from, from + R2.length]);
  });

  it("lives outside the contenteditable", () => {
    const m = mount(LIST_DOC);
    fireEvent.mouseOver(li(m.editor, "R1.").querySelector("p")!);
    const btn = commentBtn();
    expect(btn).not.toBeNull();
    expect(m.editor.view.dom.contains(btn)).toBe(false);
    expect(m.editor.view.dom.parentElement!.contains(btn)).toBe(true);
  });

  it("a paragraph comments on its whole block", () => {
    const m = mount(LIST_DOC);
    const para = Array.from(m.editor.view.dom.querySelectorAll("p")).find((p) => p.textContent?.includes("Out of scope"))!;
    fireEvent.mouseOver(para);
    fireEvent.click(commentBtn()!);
    const from = LIST_DOC.indexOf("Out of scope");
    expect(m.onBlockComment.mock.calls[0]!.slice(0, 2)).toEqual([from, from + "Out of scope: billing.".length]);
  });

  it("leaving the document takes the button down", () => {
    const m = mount(LIST_DOC);
    fireEvent.mouseOver(li(m.editor, "R1.").querySelector("p")!);
    expect(commentBtn()).not.toBeNull();
    fireEvent.mouseLeave(m.editor.view.dom, { relatedTarget: document.body });
    expect(commentBtn()).toBeNull();
  });
});

describe("listItemSourceRanges", () => {
  it("trims each item to its own line and lists nested items after their parent", () => {
    const slice = "- one\n- two\n  - inner\n- three";
    const ranges = listItemSourceRanges(slice, 100);
    expect(ranges.map((r) => (r === null ? null : slice.slice(r.from - 100, r.to - 100)))).toEqual([
      "- one",
      "- two\n  - inner",
      "- inner",
      "- three",
    ]);
  });
});

describe("heading 🔗", () => {
  it("reports the heading block's source start, beside the 💬", () => {
    const source = "Intro paragraph.\n\n## Second heading\n\nBody.\n";
    const m = mount(source);
    fireEvent.mouseOver(m.editor.view.dom.querySelector("h2")!);
    const btn = linkBtn();
    expect(btn).not.toBeNull();
    expect(commentBtn()).not.toBeNull();
    fireEvent.click(btn!);
    expect(m.onHeadingLink).toHaveBeenCalledWith(source.indexOf("## Second heading"));
  });

  it("is drawn without the 💬 when the viewer cannot comment", () => {
    const m = mount("# Title\n\nBody.\n", { comment: false });
    fireEvent.mouseOver(m.editor.view.dom.querySelector("h1")!);
    expect(linkBtn()).not.toBeNull();
    expect(commentBtn()).toBeNull();
  });

  it("is not offered on a paragraph", () => {
    const m = mount("# Title\n\nBody.\n");
    fireEvent.mouseOver(m.editor.view.dom.querySelector("p")!);
    expect(commentBtn()).not.toBeNull();
    expect(linkBtn()).toBeNull();
  });
});

describe("where nothing is offered", () => {
  it("outside View", () => {
    const m = mount(LIST_DOC);
    m.setActive(false);
    fireEvent.mouseOver(m.editor.view.dom.querySelector("h1")!);
    expect(commentBtn()).toBeNull();
    expect(linkBtn()).toBeNull();
  });

  it("a switch out of View takes a shown button down", () => {
    const m = mount(LIST_DOC);
    fireEvent.mouseOver(m.editor.view.dom.querySelector("h1")!);
    expect(linkBtn()).not.toBeNull();
    m.setActive(false);
    m.editor.view.dispatch(m.editor.state.tr.setMeta("modeSwitch", true));
    expect(linkBtn()).toBeNull();
    expect(commentBtn()).toBeNull();
  });

  it("on a block that is still pending", () => {
    const filler = Array.from({ length: 5 }, (_, i) => `Filler paragraph ${i}.`).join("\n\n");
    const m = mount(`Intro.\n\n${filler}\n\n## Late heading\n`, { progressive: true });
    const pending = m.editor.view.dom.querySelectorAll("[data-pending-block]");
    expect(pending.length).toBeGreaterThan(0);
    for (const el of Array.from(pending)) {
      fireEvent.mouseOver(el);
      expect(commentBtn()).toBeNull();
      expect(linkBtn()).toBeNull();
    }
    // A projected block next to them still offers it.
    fireEvent.mouseOver(m.editor.view.dom.querySelector("p")!);
    expect(commentBtn()).not.toBeNull();
  });
});
