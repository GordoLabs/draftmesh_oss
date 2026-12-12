// @vitest-environment jsdom
//
// STORY-009: ProseToolbar (apps/web/src/editor/pm/prose-toolbar.tsx) —
// true-toggle formatting controls (bold/italic/link/heading/lists) over the
// live PM editor. Mounts PmEditor + ProseToolbar together via a small local
// Harness component; ProseToolbar needs the live `Editor` instance as a
// REACT PROP (not just a ref) so it re-renders as the editor's selection and
// doc change — the Harness wires PmEditor's `onReady` callback into state,
// mirroring document-view.tsx's own `readyPmEditor`/`handlePmReady` plumbing.
//
// jsdom polyfills and PmEditor-via-ref conventions mirror
// marker-chip-pm-node.test.tsx / pm-editor-scaffold.test.tsx.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef, useState } from "react";
import type { JSX, RefObject } from "react";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { ProseToolbar } from "../../src/editor/pm/prose-toolbar";

if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: function* () {},
  }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

// ---------------------------------------------------------------------------
// Harness: mounts ProseToolbar wired to a live PmEditor instance.
// ---------------------------------------------------------------------------

function Harness(props: {
  pmRef: RefObject<PmEditorHandle | null>;
  source?: string;
  disabled?: boolean;
}): JSX.Element {
  const [editor, setEditor] = useState<Editor | null>(null);
  return (
    <>
      <ProseToolbar editor={editor} disabled={props.disabled} />
      <PmEditor
        ref={props.pmRef}
        source={props.source}
        readOnly={props.disabled}
        onReady={setEditor}
      />
    </>
  );
}

async function mount(source: string, disabled = false): Promise<RefObject<PmEditorHandle | null>> {
  const pmRef = createRef<PmEditorHandle>();
  await act(async () => {
    render(<Harness pmRef={pmRef} source={source} disabled={disabled} />);
  });
  return pmRef;
}

/** Absolute PM position range of the first occurrence of `needle` inside a single text node's own run. */
function findTextRange(doc: PMNode, needle: string): { from: number; to: number } {
  let result: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (result !== null) return false;
    if (node.isText) {
      const idx = (node.text ?? "").indexOf(needle);
      if (idx !== -1) {
        result = { from: pos + idx, to: pos + idx + needle.length };
        return false;
      }
    }
    return true;
  });
  if (result === null) throw new Error(`findTextRange: ${JSON.stringify(needle)} not found`);
  return result;
}

/** Absolute PM position of the sole opaqueBlock node in `doc`. */
function findOpaqueBlockPos(doc: PMNode): number {
  let pos: number | null = null;
  doc.descendants((node, p) => {
    if (pos !== null) return false;
    if (node.type.name === "opaqueBlock") {
      pos = p;
      return false;
    }
    return true;
  });
  if (pos === null) throw new Error("findOpaqueBlockPos: no opaqueBlock in doc");
  return pos;
}

function select(editor: Editor, from: number, to: number): void {
  act(() => {
    editor.commands.setTextSelection({ from, to });
  });
}

function boldButton(): HTMLElement {
  return screen.getByRole("button", { name: "Bold" });
}
function italicButton(): HTMLElement {
  return screen.getByRole("button", { name: "Italic" });
}
function linkButton(): HTMLElement {
  return screen.getByRole("button", { name: "Link" });
}
function bulletButton(): HTMLElement {
  return screen.getByRole("button", { name: "Bullet list" });
}
function orderedButton(): HTMLElement {
  return screen.getByRole("button", { name: "Ordered list" });
}
function headingSelect(): HTMLSelectElement {
  return screen.getByRole("combobox", { name: "Heading level" }) as HTMLSelectElement;
}

/** No jest-dom matchers are installed in this repo — plain `.disabled` property check instead of `toBeDisabled()`. */
function isDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement | HTMLSelectElement).disabled === true;
}

/**
 * Every top-level child beyond `fromIndex` must be an empty, untouched
 * paragraph — StarterKit's bundled `trailingNode` extension (enabled by
 * default, see pm-schema.ts's `pmExtensions()`) auto-appends an empty
 * paragraph whenever the document's last block isn't already a plain
 * paragraph, so a heading/list conversion landing on the last block
 * legitimately grows the doc's childCount by one. This asserts that growth is
 * ONLY ever that affordance node — never a genuine nesting/duplication
 * artifact from the toolbar's own commands.
 */
function expectOnlyTrailingEmptyParagraphsAfter(doc: PMNode, fromIndex: number): void {
  for (let i = fromIndex; i < doc.childCount; i++) {
    const child = doc.child(i);
    expect(child.type.name).toBe("paragraph");
    expect(child.textContent).toBe("");
  }
}

// ---------------------------------------------------------------------------
// (a) Select bold text -> click Bold -> mark removed; aria-pressed flips
//     false; markdown loses its ** wrapper.
// ---------------------------------------------------------------------------

describe("ProseToolbar: Bold", () => {
  it("(a) un-bolds an already-bold selection, flips aria-pressed, and drops ** from the serialized markdown", async () => {
    const pmRef = await mount("Some bold word here.");
    const editor = pmRef.current!.editor!;
    const { from, to } = findTextRange(editor.state.doc, "bold");

    // Setup (not the assertion): make "bold" actually bold first.
    select(editor, from, to);
    act(() => {
      editor.chain().focus().toggleBold().run();
    });
    expect(editor.isActive("bold")).toBe(true);
    expect(boldButton().getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(boldButton());

    expect(editor.isActive("bold")).toBe(false);
    expect(boldButton().getAttribute("aria-pressed")).toBe("false");

    const md = pmRef.current!.serialize();
    expect(md).not.toContain("**bold**");
    expect(md).toContain("bold");
  });

  // -------------------------------------------------------------------------
  // (b) Select plain text -> click Bold -> mark applied to exactly that range.
  // -------------------------------------------------------------------------

  it("(b) applies bold to exactly the selected plain-text range", async () => {
    const pmRef = await mount("Left middle right.");
    const editor = pmRef.current!.editor!;
    const middle = findTextRange(editor.state.doc, "middle");

    select(editor, middle.from, middle.to);
    expect(editor.isActive("bold")).toBe(false);

    fireEvent.click(boldButton());

    expect(editor.isActive("bold")).toBe(true);
    expect(boldButton().getAttribute("aria-pressed")).toBe("true");

    // Neighboring text is untouched.
    const left = findTextRange(editor.state.doc, "Left");
    select(editor, left.from, left.to);
    expect(editor.isActive("bold")).toBe(false);

    const md = pmRef.current!.serialize();
    expect(md).toBe("Left **middle** right.");
  });

  // -------------------------------------------------------------------------
  // (c) Mixed selection (part bold, part plain) -> one click -> whole
  //     selection bold; second click -> whole selection plain.
  // -------------------------------------------------------------------------

  it("(c) mixed bold/plain selection: one click bolds the whole thing, a second click un-bolds it entirely", async () => {
    const pmRef = await mount("AAAA BBBB end.");
    const editor = pmRef.current!.editor!;

    // Setup: bold only "AAAA".
    const aRange = findTextRange(editor.state.doc, "AAAA");
    select(editor, aRange.from, aRange.to);
    act(() => {
      editor.chain().focus().toggleBold().run();
    });

    // Select "AAAA BBBB" as a whole — mixed bold/plain.
    const bRange = findTextRange(editor.state.doc, "BBBB");
    select(editor, aRange.from, bRange.to);
    expect(editor.isActive("bold")).toBe(false); // not fully covered -> not "active"

    fireEvent.click(boldButton());
    expect(editor.isActive("bold")).toBe(true); // whole selection now bold

    fireEvent.click(boldButton());
    expect(editor.isActive("bold")).toBe(false); // whole selection back to plain
  });

  // -------------------------------------------------------------------------
  // (i) Double-click idempotency: two Bold clicks on plain text -> bold then
  //     plain, no double-wrap artifacts.
  // -------------------------------------------------------------------------

  it("(i) two Bold clicks on plain text produce bold then plain, never a double-wrapped artifact", async () => {
    const pmRef = await mount("Plain word here.");
    const editor = pmRef.current!.editor!;
    const word = findTextRange(editor.state.doc, "word");
    select(editor, word.from, word.to);

    fireEvent.click(boldButton());
    expect(editor.isActive("bold")).toBe(true);
    expect(pmRef.current!.serialize()).toBe("Plain **word** here.");

    fireEvent.click(boldButton());
    expect(editor.isActive("bold")).toBe(false);
    const finalMd = pmRef.current!.serialize();
    expect(finalMd).toBe("Plain word here.");
    expect(finalMd).not.toContain("****");
  });
});

// ---------------------------------------------------------------------------
// (d) Heading: paragraph + H2 select -> block becomes H2; re-apply H2 ->
//     paragraph; apply H3 on H2 -> H3 (not nested).
// ---------------------------------------------------------------------------

describe("ProseToolbar: Heading level", () => {
  it("(d) toggles paragraph<->H2 and converts H2->H3 without nesting", async () => {
    const pmRef = await mount("Heading candidate text.");
    const editor = pmRef.current!.editor!;
    const pos = findTextRange(editor.state.doc, "candidate").from;
    select(editor, pos, pos); // collapsed cursor — heading is block-scoped

    expect(headingSelect().value).toBe("");

    fireEvent.change(headingSelect(), { target: { value: "2" } });
    expect(editor.isActive("heading", { level: 2 })).toBe(true);
    expect(headingSelect().value).toBe("2");

    // Re-apply H2 -> back to paragraph (toggleHeading's own toggle semantics).
    fireEvent.change(headingSelect(), { target: { value: "2" } });
    expect(editor.isActive("paragraph")).toBe(true);
    expect(headingSelect().value).toBe("");

    // H2 -> H3 converts in place, no nesting.
    fireEvent.change(headingSelect(), { target: { value: "2" } });
    fireEvent.change(headingSelect(), { target: { value: "3" } });
    expect(editor.isActive("heading", { level: 3 })).toBe(true);
    expect(editor.state.doc.firstChild!.type.name).toBe("heading");
    expect(editor.state.doc.firstChild!.attrs["level"]).toBe(3);
    expect(editor.state.doc.firstChild!.textContent).toBe("Heading candidate text.");
    // Not nested: exactly one heading node — any further child is only
    // StarterKit's trailingNode affordance (an empty paragraph), not a
    // duplicated/wrapped heading.
    expectOnlyTrailingEmptyParagraphsAfter(editor.state.doc, 1);
  });
});

// ---------------------------------------------------------------------------
// (e) Lists: paragraph -> bullet toggle -> single-item bullet list; toggle
//     again -> paragraph; ordered toggle on a bullet item -> ordered (not
//     nested).
// ---------------------------------------------------------------------------

describe("ProseToolbar: Lists", () => {
  it("(e) toggles paragraph<->bullet list and converts bullet<->ordered without nesting", async () => {
    const pmRef = await mount("List candidate text.");
    const editor = pmRef.current!.editor!;
    const pos = findTextRange(editor.state.doc, "candidate").from;
    select(editor, pos, pos);

    fireEvent.click(bulletButton());
    expect(editor.isActive("bulletList")).toBe(true);
    expect(editor.state.doc.firstChild!.type.name).toBe("bulletList");
    expect(editor.state.doc.firstChild!.childCount).toBe(1); // single item
    expectOnlyTrailingEmptyParagraphsAfter(editor.state.doc, 1);

    fireEvent.click(bulletButton());
    expect(editor.isActive("bulletList")).toBe(false);
    expect(editor.state.doc.firstChild!.type.name).toBe("paragraph");

    fireEvent.click(bulletButton());
    expect(editor.isActive("bulletList")).toBe(true);

    fireEvent.click(orderedButton());
    expect(editor.isActive("orderedList")).toBe(true);
    expect(editor.isActive("bulletList")).toBe(false);
    // Converted in place — still exactly one top-level list, not a bulletList
    // wrapping (or wrapped by) an orderedList.
    expect(editor.state.doc.firstChild!.type.name).toBe("orderedList");
    expectOnlyTrailingEmptyParagraphsAfter(editor.state.doc, 1);
  });
});

// ---------------------------------------------------------------------------
// (f) Link: plain selection -> link action + URL entry -> link mark present
//     with href. Select existing link text -> link action -> mark removed.
// ---------------------------------------------------------------------------

describe("ProseToolbar: Link", () => {
  it("(f) wraps a plain selection in a link via the URL panel, and unwraps an existing link immediately", async () => {
    const pmRef = await mount("Click here for more.");
    const editor = pmRef.current!.editor!;
    const here = findTextRange(editor.state.doc, "here");
    select(editor, here.from, here.to);

    expect(screen.queryByRole("textbox", { name: "Link URL" })).toBeNull();
    fireEvent.click(linkButton());

    const urlInput = screen.getByRole("textbox", { name: "Link URL" });
    fireEvent.change(urlInput, { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm link" }));

    expect(editor.isActive("link")).toBe(true);
    expect(editor.getAttributes("link").href).toBe("https://example.com");
    expect(screen.queryByRole("textbox", { name: "Link URL" })).toBeNull();

    const md = pmRef.current!.serialize();
    expect(md).toContain("[here](https://example.com)");

    // Re-select exactly the (now linked) text and unwrap in one click.
    const reselected = findTextRange(editor.state.doc, "here");
    select(editor, reselected.from, reselected.to);
    expect(editor.isActive("link")).toBe(true);

    fireEvent.click(linkButton());
    expect(editor.isActive("link")).toBe(false);
    expect(pmRef.current!.serialize()).not.toContain("[here]");
  });
});

// ---------------------------------------------------------------------------
// (g) Collapsed selection: Bold/Italic/Link disabled (no-op). Heading select
//     and list toggles still work on the current block.
// ---------------------------------------------------------------------------

describe("ProseToolbar: collapsed selection", () => {
  it("(g) disables Bold/Italic/Link but leaves heading/list controls block-scoped and usable", async () => {
    const pmRef = await mount("Cursor only, no range.");
    const editor = pmRef.current!.editor!;
    const pos = findTextRange(editor.state.doc, "range").from;
    select(editor, pos, pos);

    expect(isDisabled(boldButton())).toBe(true);
    expect(isDisabled(italicButton())).toBe(true);
    expect(isDisabled(linkButton())).toBe(true);
    expect(isDisabled(headingSelect())).toBe(false);
    expect(isDisabled(bulletButton())).toBe(false);
    expect(isDisabled(orderedButton())).toBe(false);

    // Disabled buttons are true no-ops (jsdom doesn't fire click on disabled
    // real DOM buttons, matching browser behavior).
    fireEvent.click(boldButton());
    expect(editor.isActive("bold")).toBe(false);

    fireEvent.change(headingSelect(), { target: { value: "1" } });
    expect(editor.isActive("heading", { level: 1 })).toBe(true);

    fireEvent.click(bulletButton());
    expect(editor.isActive("bulletList")).toBe(true);
  });

  it("with no active selection/focus at all (fresh mount), controls render disabled/neutral and never throw", async () => {
    await mount("Untouched paragraph.");
    expect(boldButton().getAttribute("aria-pressed")).toBe("false");
    expect(isDisabled(boldButton())).toBe(true);
    expect(italicButton().getAttribute("aria-pressed")).toBe("false");
    expect(linkButton().getAttribute("aria-pressed")).toBe("false");
    expect(headingSelect().value).toBe("");
  });
});

// ---------------------------------------------------------------------------
// (h) Two-block selection: heading level applies to BOTH blocks
//     independently; same for list toggle.
// ---------------------------------------------------------------------------

describe("ProseToolbar: multi-block selection", () => {
  it("(h) applies a heading level to both selected blocks independently, and shows a blank value for a mixed selection", async () => {
    const pmRef = await mount("First block one.\n\nSecond block two.\n");
    const editor = pmRef.current!.editor!;
    const from = findTextRange(editor.state.doc, "First").from;
    const to = findTextRange(editor.state.doc, "two.").to;
    select(editor, from, to);

    fireEvent.change(headingSelect(), { target: { value: "2" } });
    const doc = editor.state.doc;
    expect(doc.child(0).type.name).toBe("heading");
    expect(doc.child(0).attrs["level"]).toBe(2);
    expect(doc.child(1).type.name).toBe("heading");
    expect(doc.child(1).attrs["level"]).toBe(2);
    // Both blocks converted independently — not merged into one block, and
    // any growth beyond these two is only the trailingNode affordance (see
    // expectOnlyTrailingEmptyParagraphsAfter's doc comment).
    expectOnlyTrailingEmptyParagraphsAfter(doc, 2);
    expect(headingSelect().value).toBe("2");

    // Make the second block a different level -> mixed selection shows blank.
    const secondBlockPos = findTextRange(editor.state.doc, "Second").from;
    select(editor, secondBlockPos, secondBlockPos);
    fireEvent.change(headingSelect(), { target: { value: "3" } });

    select(editor, from, findTextRange(editor.state.doc, "two.").to);
    expect(headingSelect().value).toBe("");
  });

  it("(h) toggling a bullet list over two blocks wraps both as list items, not two separate lists", async () => {
    const pmRef = await mount("First block one.\n\nSecond block two.\n");
    const editor = pmRef.current!.editor!;
    const from = findTextRange(editor.state.doc, "First").from;
    const to = findTextRange(editor.state.doc, "two.").to;
    select(editor, from, to);

    fireEvent.click(bulletButton());

    expect(editor.state.doc.firstChild!.type.name).toBe("bulletList");
    expect(editor.state.doc.firstChild!.childCount).toBe(2);
    expectOnlyTrailingEmptyParagraphsAfter(editor.state.doc, 1);
  });
});

// ---------------------------------------------------------------------------
// (j) Island selection: NodeSelection on an opaqueBlock -> all toolbar
//     controls disabled.
// ---------------------------------------------------------------------------

describe("ProseToolbar: island selection", () => {
  it("(j) disables every control when the selection is a NodeSelection over an opaqueBlock", async () => {
    const pmRef = await mount("<div>\nconst x = 1;\n</div>\n");
    const editor = pmRef.current!.editor!;
    const opaquePos = findOpaqueBlockPos(editor.state.doc);

    act(() => {
      editor.commands.setNodeSelection(opaquePos);
    });

    expect(isDisabled(boldButton())).toBe(true);
    expect(isDisabled(italicButton())).toBe(true);
    expect(isDisabled(linkButton())).toBe(true);
    expect(isDisabled(headingSelect())).toBe(true);
    expect(isDisabled(bulletButton())).toBe(true);
    expect(isDisabled(orderedButton())).toBe(true);
  });
});

describe("ProseToolbar: code block selection (#1458)", () => {
  it("disables Bold/Italic/Link and the heading and list conversions inside a code block", async () => {
    const pmRef = await mount("Intro paragraph.\n\n```js\nconst total = 1;\n```\n");
    const editor = pmRef.current!.editor!;
    const range = findTextRange(editor.state.doc, "total");
    expect(editor.state.doc.resolve(range.from).parent.type.name).toBe("codeBlock");
    select(editor, range.from, range.to);

    expect(isDisabled(boldButton())).toBe(true);
    expect(isDisabled(italicButton())).toBe(true);
    expect(isDisabled(linkButton())).toBe(true);
    expect(isDisabled(headingSelect())).toBe(true);
    expect(isDisabled(bulletButton())).toBe(true);
    expect(isDisabled(orderedButton())).toBe(true);

    // Back in the paragraph, the controls return.
    const prose = findTextRange(editor.state.doc, "Intro");
    select(editor, prose.from, prose.to);
    expect(isDisabled(boldButton())).toBe(false);
    expect(isDisabled(headingSelect())).toBe(false);
  });
});

describe("ProseToolbar: Code block (#1485)", () => {
  function codeButton(): HTMLElement {
    return screen.getByRole("button", { name: "Code block" });
  }

  it("turns the caret's paragraph into a code block holding its text; every other byte stays", async () => {
    const pmRef = await mount("Intro paragraph.\n\nlet x = a * b;\n\nAfter.\n");
    const editor = pmRef.current!.editor!;
    const at = findTextRange(editor.state.doc, "let x");
    select(editor, at.from, at.from);
    expect(isDisabled(codeButton())).toBe(false);
    fireEvent.mouseDown(codeButton());
    fireEvent.click(codeButton());
    expect(editor.state.doc.child(1).type.name).toBe("codeBlock");
    expect(editor.state.doc.child(1).textContent).toBe("let x = a * b;");
    expect(pmRef.current!.serialize()).toBe("Intro paragraph.\n\n```\nlet x = a * b;\n```\n\nAfter.\n");
    // Inside the new block the button is off: it never turns code back into prose.
    expect(isDisabled(codeButton())).toBe(true);
  });

  it("is off in a paragraph with formatting, in a list item, and across two blocks", async () => {
    const pmRef = await mount("Some **bold** text.\n\n- item\n\nOne.\n\nTwo.\n");
    const editor = pmRef.current!.editor!;
    const bold = findTextRange(editor.state.doc, "Some");
    select(editor, bold.from, bold.from);
    expect(isDisabled(codeButton())).toBe(true);
    const item = findTextRange(editor.state.doc, "item");
    select(editor, item.from, item.from);
    expect(isDisabled(codeButton())).toBe(true);
    const one = findTextRange(editor.state.doc, "One");
    const two = findTextRange(editor.state.doc, "Two");
    select(editor, one.from, two.to);
    expect(isDisabled(codeButton())).toBe(true);
    select(editor, two.from, two.from);
    expect(isDisabled(codeButton())).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Accessibility affordances: every control has type="button" (or is a native
// select) and an accessible name; the heading control is a proper labeled
// <select>, not an unlabeled icon menu.
// ---------------------------------------------------------------------------

describe("ProseToolbar: accessibility affordances", () => {
  it("every button is type=\"button\" and the heading control is a labeled select", async () => {
    await mount("Some text.");
    const codeBlockButton = screen.getByRole("button", { name: "Code block" });
    for (const btn of [boldButton(), italicButton(), linkButton(), bulletButton(), orderedButton(), codeBlockButton]) {
      expect(btn.getAttribute("type")).toBe("button");
    }
    expect(headingSelect().tagName).toBe("SELECT");
    expect(screen.getByLabelText("Heading level")).toBe(headingSelect());
  });
});

// ---------------------------------------------------------------------------
// The toolbar stays pinned while a long document scrolls: sticky, just under
// the 48px sticky doc header bar (`top-12`), above the prose. jsdom has no
// layout, so this guards the classes; the scroll behaviour itself is checked
// in a real browser.
// ---------------------------------------------------------------------------

describe("ProseToolbar: pinned while scrolling", () => {
  it("is sticky below the doc header bar", async () => {
    await mount("Some text.");
    const toolbar = screen.getByRole("toolbar", { name: "Formatting" });
    expect(toolbar.classList.contains("sticky")).toBe(true);
    expect(toolbar.classList.contains("top-12")).toBe(true);
    // Below the card's z-40 floating menus, so a selection menu is never hidden behind it.
    expect(toolbar.classList.contains("z-20")).toBe(true);
  });
});
