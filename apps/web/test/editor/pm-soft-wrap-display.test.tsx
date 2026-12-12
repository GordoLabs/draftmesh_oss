// @vitest-environment jsdom
//
// Issue #466: Suggest mode (the PM surface) and the phone showed a source soft
// wrap — a bare "\n" inside a paragraph, kept as text since #436 — as a visible
// line break, while Read mode reflowed the paragraph. The fix is display-only:
// on PM, a decoration wraps each soft-wrap "\n" in `span.dm-pm-softwrap`, and
// styles.css gives it `white-space: normal` (a collapsed inter-word space).
// The bytes never change: saving still writes "\n".
//
// jsdom does not cascade styles.css (see markdown-typography.test.tsx), so the
// layout claim is proven in two halves, as the other CSS contracts here are:
// the render emits the element the rule targets, and the rule exists.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, render } from "@testing-library/react";
import { createRef, type RefObject } from "react";
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { pmExtensions } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { SOFT_WRAP_CLASS } from "../../src/editor/pm/pm-soft-wrap-display";

const __dirname = dirname(fileURLToPath(import.meta.url));

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

const WRAPPED =
  "First sentence of a paragraph that is hard\nwrapped at column forty, the way a\ncareful author writes it.";
const SOURCE = `# Title\n\n${WRAPPED}\n\n- a list item that is\n  wrapped too\n\n\`\`\`\ncode keeps\nits lines\n\`\`\`\n`;

let editors: Editor[] = [];

afterEach(() => {
  cleanup();
  for (const e of editors) e.destroy();
  editors = [];
  document.body.innerHTML = "";
});

/**
 * Count the line breaks `root` would paint on the PM surface: every `<br>`,
 * plus every "\n" in a text node Tiptap's `break-spaces` still governs — i.e.
 * not inside a `.dm-pm-softwrap` span (`white-space: normal`, a space) and not
 * inside a `<pre>` (a code block, whose newlines are real).
 */
function renderedLineBreaks(root: Element): number {
  let breaks = root.querySelectorAll("br").length;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    const text = n as Text;
    if (text.parentElement?.closest("pre") !== null) continue;
    if (text.parentElement?.closest(`.${SOFT_WRAP_CLASS}`) !== null) continue;
    breaks += (text.data.match(/\n/g) ?? []).length;
  }
  return breaks;
}

async function mountPm(props: { mode?: "suggest" }): Promise<{ root: Element; ref: RefObject<PmEditorHandle | null> }> {
  const ref = createRef<PmEditorHandle>();
  const { container } = await act(async () => render(<PmEditor ref={ref} source={SOURCE} {...props} />));
  const root = container.querySelector(".ProseMirror");
  if (root === null) throw new Error("no PM root");
  return { root, ref };
}

describe("issue #466 — a source soft wrap renders as a space on the PM surface", () => {
  it("Suggest: the hard-wrapped paragraph renders without a line break, and saves its \\n bytes", async () => {
    const { root, ref } = await mountPm({ mode: "suggest" });

    const paragraph = root.querySelector("p");
    expect(paragraph?.textContent).toBe(WRAPPED);
    const spans = paragraph?.querySelectorAll(`.${SOFT_WRAP_CLASS}`) ?? [];
    expect(spans.length).toBe(2);
    for (const span of spans) expect(span.textContent).toBe("\n");
    expect(renderedLineBreaks(paragraph as Element)).toBe(0);

    // The list item's continuation line is a soft wrap too.
    const item = root.querySelector("li");
    expect(item?.querySelectorAll(`.${SOFT_WRAP_CLASS}`).length).toBe(1);
    expect(renderedLineBreaks(item as Element)).toBe(0);

    // #436's invariant: the display change touches no bytes.
    expect(ref.current?.serialize()).toBe(SOURCE);
  });

  it("Edit agrees with Suggest (one PM surface): the paragraph reflows there too", async () => {
    const { root, ref } = await mountPm({});
    expect(root.querySelector("p")?.querySelectorAll(`.${SOFT_WRAP_CLASS}`).length).toBe(2);
    expect(renderedLineBreaks(root.querySelector("p") as Element)).toBe(0);
    expect(ref.current?.serialize()).toBe(SOURCE);
  });

  it("does not touch a fenced code block's newlines or a genuine hard break", async () => {
    const element = document.createElement("div");
    document.body.appendChild(element);
    const e = new Editor({ element, extensions: pmExtensions(), content: "" });
    editors.push(e);
    const source = "before  \nafter the break\n\n```\na\nb\n```\n";
    const parse = parseMarkdownToPm(source, e.schema);
    e.view.dispatch(e.state.tr.replaceWith(0, e.state.doc.content.size, parse.doc.content));

    // #1458: a fence is an editable codeBlock (spec.code): its newlines are
    // code and stay newlines, never soft-wrap spaces.
    const fence = e.view.dom.querySelector("pre.dm-code-block");
    expect(fence).not.toBeNull();
    expect(fence?.textContent).toBe("a\nb");
    expect(fence?.querySelector(`.${SOFT_WRAP_CLASS}`)).toBeNull();
    const p = e.view.dom.querySelector("p");
    expect(p?.querySelector("br")).not.toBeNull();
    expect(p?.querySelector(`.${SOFT_WRAP_CLASS}`)).toBeNull();
    expect(serializeDocument({ ...parse, doc: e.state.doc }, e.state.doc)).toBe(source);
  });

  it("typing beside a decorated soft wrap still saves the \\n as \\n", () => {
    const element = document.createElement("div");
    document.body.appendChild(element);
    const e = new Editor({ element, extensions: pmExtensions(), content: "" });
    editors.push(e);
    const parsed = parseMarkdownToPm(`${WRAPPED}\n`, e.schema);
    e.view.dispatch(e.state.tr.replaceWith(0, e.state.doc.content.size, parsed.doc.content));
    // Re-anchor to the doc the editor holds BEFORE the edit (as pm-editor.tsx
    // does), so the serializer sees the paragraph as touched.
    const parse = { ...parsed, doc: e.state.doc };

    // The browser inserting into the segment right before the first wrap.
    const walker = document.createTreeWalker(e.view.dom, NodeFilter.SHOW_TEXT);
    let target: Text | null = null;
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      if ((n as Text).data.endsWith("is hard")) target = n as Text;
    }
    if (target === null) throw new Error("segment not found");
    const at = target.data.length;
    target.insertData(at, "er");
    const selection = document.getSelection();
    if (selection !== null) {
      const range = document.createRange();
      range.setStart(target, at + 2);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    (e.view as unknown as { domObserver: { flush(): void } }).domObserver.flush();

    expect(serializeDocument(parse, e.state.doc)).toBe(
      `${WRAPPED.replace("is hard\n", "is harder\n")}\n`
    );
    expect(e.view.dom.querySelectorAll(`.${SOFT_WRAP_CLASS}`).length).toBe(2);
  });
});

describe("issue #466 — styles.css contract", () => {
  const css = readFileSync(resolve(__dirname, "../../src/styles.css"), "utf8").replace(/\s+/g, " ");

  it("a decorated soft wrap on the PM root collapses to a space", () => {
    expect(css).toMatch(/\.ProseMirror \.dm-pm-softwrap \{[^}]*white-space: normal/);
    expect(SOFT_WRAP_CLASS).toBe("dm-pm-softwrap");
  });
});
