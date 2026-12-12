// @vitest-environment jsdom
//
// Issue #436: typing into a hard-wrapped paragraph in Edit mode rewrote bytes
// the user never touched. The source soft wrap ("hard\nwrapped") lives in the
// PM doc as a "\n" inside a text node; on the first keystroke ProseMirror
// re-read the paragraph's DOM with the stock parser, which hands every "\n" to
// Tiptap's HardBreak (`linebreakReplacement: true`) — so the save wrote a
// backslash hard break. A leading space typed at paragraph start was also
// saved as the `&#x20;` character reference.
//
// These specs drive the real browser-edit path: mutate the rendered text node
// the way a keystroke does, flush PM's DOM observer (which runs
// readDOMChange -> parseBetween through the view's `domParser`), then save
// through serializeDocument exactly as pm-editor.tsx does.

import { Editor } from "@tiptap/core";
import type { AnyExtension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import { pmExtensions } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";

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
const CONTROL = "An untouched paragraph that is also\nhard wrapped.";
const SOURCE = `# Title\n\n${WRAPPED}\n\n${CONTROL}\n`;

let editor: Editor | null = null;

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = "";
});

function mount(source: string, extensions: AnyExtension[] = pmExtensions()): { editor: Editor; parse: ParseResult } {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, extensions, content: "" });
  const parse = parseMarkdownToPm(source, e.schema);
  e.view.dispatch(e.state.tr.replaceWith(0, e.state.doc.content.size, parse.doc.content));
  editor = e;
  // Re-anchor the ParseResult to the doc the editor now holds, the same way
  // pm-editor.tsx re-parses against the editor's own schema.
  return { editor: e, parse: { ...parse, doc: e.state.doc } };
}

/** The rendered DOM text node of top-level block `blockIndex` that contains `needle`. */
function textNodeContaining(e: Editor, blockIndex: number, needle: string): Text {
  const block = e.view.dom.children[blockIndex];
  if (block === undefined) throw new Error(`no block ${blockIndex}`);
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    if ((n as Text).data.includes(needle)) return n as Text;
  }
  throw new Error(`no text node containing ${JSON.stringify(needle)}`);
}

/**
 * Do what the browser does for a keystroke in a contenteditable: insert the
 * characters into the rendered text node and move the caret after them, then
 * let PM read the change back (its DOMObserver flush -> readDOMChange).
 */
function typeIntoDom(e: Editor, text: Text, offset: number, typed: string): void {
  text.insertData(offset, typed);
  const selection = document.getSelection();
  if (selection !== null) {
    const range = document.createRange();
    range.setStart(text, offset + typed.length);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  (e.view as unknown as { domObserver: { flush(): void } }).domObserver.flush();
}

function hardBreakCount(e: Editor): number {
  let count = 0;
  e.state.doc.descendants((node) => {
    if (node.type.name === "hardBreak") count++;
  });
  return count;
}

describe("issue #436 — editing a hard-wrapped paragraph keeps every untouched byte", () => {
  it("a space typed at paragraph start (Home, ' TWO'): wraps survive, the space stays a space", () => {
    const { editor: e, parse } = mount(SOURCE);
    typeIntoDom(e, textNodeContaining(e, 1, "First sentence"), 0, " TWO");

    expect(hardBreakCount(e)).toBe(0);
    expect(serializeDocument(parse, e.state.doc)).toBe(
      `# Title\n\n TWO${WRAPPED}\n\n${CONTROL}\n`
    );
  });

  it("an edit in the middle of the paragraph keeps both soft wraps", () => {
    const { editor: e, parse } = mount(SOURCE);
    const text = textNodeContaining(e, 1, "column forty");
    typeIntoDom(e, text, text.data.indexOf("column"), "exactly ");

    expect(hardBreakCount(e)).toBe(0);
    expect(serializeDocument(parse, e.state.doc)).toBe(
      `# Title\n\n${WRAPPED.replace("column", "exactly column")}\n\n${CONTROL}\n`
    );
  });

  it("an edit at the end of the paragraph keeps both soft wraps", () => {
    const { editor: e, parse } = mount(SOURCE);
    const text = textNodeContaining(e, 1, "careful author");
    typeIntoDom(e, text, text.data.length, " Really.");

    expect(hardBreakCount(e)).toBe(0);
    expect(serializeDocument(parse, e.state.doc)).toBe(
      `# Title\n\n${WRAPPED} Really.\n\n${CONTROL}\n`
    );
  });

  it("a genuine two-space hard break still round-trips as itself through an edit", () => {
    const source = "before  \nafter the break\nand a soft wrap\n";
    const { editor: e, parse } = mount(source);
    expect(hardBreakCount(e)).toBe(1);
    const text = textNodeContaining(e, 0, "after the break");
    typeIntoDom(e, text, text.data.indexOf("break"), "hard ");

    expect(hardBreakCount(e)).toBe(1);
    expect(serializeDocument(parse, e.state.doc)).toBe("before  \nafter the hard break\nand a soft wrap\n");
  });

  it("a genuine backslash hard break still round-trips as itself through an edit", () => {
    const source = "before\\\nafter the break\nand a soft wrap\n";
    const { editor: e, parse } = mount(source);
    expect(hardBreakCount(e)).toBe(1);
    const text = textNodeContaining(e, 0, "before");
    typeIntoDom(e, text, 0, "Just ");

    expect(hardBreakCount(e)).toBe(1);
    expect(serializeDocument(parse, e.state.doc)).toBe("Just before\\\nafter the break\nand a soft wrap\n");
  });

  it("control: the stock DOMParser is what turned the soft wrap into a hard break", () => {
    // Pins the root cause, so the specs above are known to exercise the
    // DOM re-read path rather than passing vacuously.
    // Issue #466's display decoration is dropped too: it splits the paragraph
    // into one DOM text node per soft-wrap segment, which narrows PM's re-read
    // to the typed-into segment and would hide the second conversion.
    const stock = pmExtensions().filter(
      (extension) => extension.name !== "sourceFaithfulDomParser" && extension.name !== "dmSoftWrapDisplay"
    );
    const { editor: e, parse } = mount(SOURCE, stock);
    typeIntoDom(e, textNodeContaining(e, 1, "First sentence"), 0, "X");

    expect(hardBreakCount(e)).toBe(2);
    expect(serializeDocument(parse, e.state.doc)).toContain("hard\\\nwrapped");
  });
});

// Issue #1180: Enter then Backspace (or Delete) inside a soft-wrapped
// paragraph is a net-zero edit, but ProseMirror's `join()` turned every "\n"
// of the joined paragraph into a hardBreak — saving a backslash hard break,
// and sometimes inserting one beside the kept "\n". pm-soft-wrap-join.ts's
// SoftWrapJoinGuard undoes exactly those conversions.
describe("issue #1180 — split then rejoin keeps soft-wrap bytes", () => {
  /** The doc position just before the first occurrence of `needle` in the PM text. */
  function posOf(e: Editor, needle: string, occurrence = 0): number {
    let found = -1;
    let seen = 0;
    e.state.doc.descendants((node, pos) => {
      if (found >= 0 || !node.isText) return found < 0;
      let from = node.text!.indexOf(needle);
      while (from >= 0) {
        if (seen === occurrence) {
          found = pos + from;
          return false;
        }
        seen++;
        from = node.text!.indexOf(needle, from + 1);
      }
      return true;
    });
    if (found < 0) throw new Error(`no ${JSON.stringify(needle)} in the doc`);
    return found;
  }

  function caret(e: Editor, pos: number): void {
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, pos)));
  }

  /**
   * Press a structural key the way a real keystroke does: through the view's
   * `handleKeyDown` props (Tiptap's keymap), which dispatch the command's
   * transaction as-is. Not `editor.commands.keyboardShortcut`: that re-maps
   * the captured steps through its own growing mapping, which shifts
   * `join()`'s multi-step transaction onto the wrong characters.
   */
  function key(e: Editor, name: "Enter" | "Backspace" | "Delete"): void {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
    const handled = e.view.someProp("handleKeyDown", (handler) => handler(e.view, event));
    expect(handled).toBe(true);
  }

  /** Start a new undo event, as a pause between keystrokes does. */
  function pause(e: Editor): void {
    e.view.dispatch(closeHistory(e.state.tr));
  }

  function save(e: Editor, parse: ParseResult): string {
    return serializeDocument(parse, e.state.doc);
  }

  const MAYA = "# ADR\n\nOwner: Maya.\nReviewed by Claude.\n";

  it("Enter then Backspace in the middle of a soft-wrapped paragraph", () => {
    const { editor: e, parse } = mount(SOURCE);
    caret(e, posOf(e, "column"));
    key(e, "Enter");
    expect(e.state.doc.childCount).toBe(4);
    key(e, "Backspace");

    expect(e.state.doc.childCount).toBe(3);
    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(SOURCE);
  });

  it("Enter then Backspace at the wrap point, caret before the \\n", () => {
    const { editor: e, parse } = mount(MAYA);
    caret(e, posOf(e, "\n"));
    key(e, "Enter");
    expect(e.state.doc.child(2).textContent).toBe("Reviewed by Claude.");
    key(e, "Backspace");

    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(MAYA);
  });

  it("Enter then Backspace at the wrap point, caret after the \\n", () => {
    const { editor: e, parse } = mount(MAYA);
    caret(e, posOf(e, "Reviewed"));
    key(e, "Enter");
    expect(e.state.doc.child(1).textContent).toBe("Owner: Maya.");
    key(e, "Backspace");

    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(MAYA);
  });

  it("Maya's repro: End, Enter, type, delete the typed text, Backspace", () => {
    const { editor: e, parse } = mount(MAYA);
    caret(e, posOf(e, "Claude.") + "Claude.".length);
    key(e, "Enter");
    e.view.dispatch(e.state.tr.insertText("abc"));
    const { from } = e.state.selection;
    e.view.dispatch(e.state.tr.delete(from - 3, from));
    expect(e.state.doc.childCount).toBe(3);
    key(e, "Backspace");

    expect(e.state.doc.childCount).toBe(2);
    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(MAYA);
    expect(save(e, parse)).not.toContain("\\\n");
  });

  it("Delete at the end of the first of two soft-wrapped paragraphs (joinForward)", () => {
    const source = "a\nb\n\nc\nd\n";
    const { editor: e, parse } = mount(source);
    caret(e, posOf(e, "b") + 1);
    key(e, "Delete");

    expect(e.state.doc.childCount).toBe(1);
    expect(e.state.doc.child(0).textContent).toBe("a\nbc\nd");
    expect(hardBreakCount(e)).toBe(0);
    // The join itself is the only change: both soft wraps survive, and no
    // hard break appears between b and c.
    expect(save(e, parse)).toBe("a\nbc\nd\n");
  });

  it("Delete after an Enter at a soft-wrapped paragraph's middle restores the source", () => {
    const { editor: e, parse } = mount(SOURCE);
    const at = posOf(e, "column");
    caret(e, at);
    key(e, "Enter");
    caret(e, at);
    key(e, "Delete");

    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(SOURCE);
  });

  it("a CRLF soft wrap keeps its \\r\\n through a join", () => {
    // md-to-pm keeps a CRLF paragraph a source-only island (a parser gap), so
    // build the editable paragraphs directly: `join()` replaces the "\r" of
    // each "\r\n" with a hardBreak and leaves the "\n" behind.
    const { editor: e } = mount("seed\n");
    const { schema } = e.state;
    const paragraph = (text: string) => schema.nodes["paragraph"]!.create(null, schema.text(text));
    e.view.dispatch(
      e.state.tr.replaceWith(0, e.state.doc.content.size, [paragraph("a\r\nb"), paragraph("c\r\nd")])
    );
    caret(e, posOf(e, "c"));
    key(e, "Backspace");

    expect(e.state.doc.childCount).toBe(1);
    expect(hardBreakCount(e)).toBe(0);
    expect(e.state.doc.child(0).textContent).toBe("a\r\nbc\r\nd");
  });

  it("a CRLF source is untouched by an Enter then Backspace in another paragraph", () => {
    const source = "# ADR\r\n\r\nOwner: Maya.\r\nReviewed by Claude.\r\n\r\nSoft\nwrapped.\n";
    const { editor: e, parse } = mount(source);
    caret(e, posOf(e, "wrapped."));
    key(e, "Enter");
    key(e, "Backspace");

    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(source);
  });

  for (const hard of ["x\\\ny", "x  \ny"]) {
    it(`a genuine hard break (${JSON.stringify(hard)}) survives a join with its neighbour`, () => {
      const source = `${hard}\nsoft\n\nnext\nline\n`;
      const { editor: e, parse } = mount(source);
      expect(hardBreakCount(e)).toBe(1);
      caret(e, posOf(e, "next"));
      key(e, "Backspace");

      expect(e.state.doc.childCount).toBe(1);
      expect(hardBreakCount(e)).toBe(1);
      expect(save(e, parse)).toBe(`${hard}\nsoftnext\nline\n`);
    });
  }

  it("a Shift+Enter hard break typed before the join survives it", () => {
    const { editor: e, parse } = mount(MAYA);
    caret(e, posOf(e, "Maya."));
    e.commands.setHardBreak();
    expect(hardBreakCount(e)).toBe(1);
    const withBreak = save(e, parse);
    caret(e, posOf(e, "by"));
    key(e, "Enter");
    key(e, "Backspace");

    expect(hardBreakCount(e)).toBe(1);
    expect(save(e, parse)).toBe(withBreak);
  });

  it("undo after the rejoin returns to the split state, then to the original", () => {
    const { editor: e, parse } = mount(MAYA);
    caret(e, posOf(e, "Claude.") + "Claude.".length);
    pause(e);
    key(e, "Enter");
    const split = e.state.doc;
    pause(e);
    key(e, "Backspace");
    expect(save(e, parse)).toBe(MAYA);

    expect(e.commands.undo()).toBe(true);
    expect(e.state.doc.eq(split)).toBe(true);
    expect(e.state.doc.childCount).toBe(3);
    expect(hardBreakCount(e)).toBe(0);

    expect(e.commands.undo()).toBe(true);
    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(MAYA);
  });

  // Found in a real browser (the retired local-daemon soft-wrap spec): an
  // Enter at the wrap point left the new paragraph's text starting with the
  // "\n". That char is collapsed whitespace at a line start, Chromium's text
  // insertion dropped it when "x" was typed there, and the rejoin glued
  // `Owner: Maya.Reviewed…`. The split now consumes the wrap instead.
  for (const [side, needle] of [
    ["before", "\n"],
    ["after", "Reviewed"],
  ] as const) {
    it(`an Enter at the wrap point (caret ${side} the \\n) consumes the wrap from both fragments`, () => {
      const { editor: e, parse } = mount(MAYA);
      caret(e, posOf(e, needle));
      key(e, "Enter");

      expect(e.state.doc.childCount).toBe(3);
      expect(e.state.doc.child(1).textContent).toBe("Owner: Maya.");
      expect(e.state.doc.child(2).textContent).toBe("Reviewed by Claude.");
      expect(e.state.doc.child(2).attrs["mdSoftWrapBefore"]).toBe("\n");
      expect(e.state.selection.from).toBe(posOf(e, "Reviewed"));
      expect(save(e, parse)).toBe("# ADR\n\nOwner: Maya.\n\nReviewed by Claude.\n");
    });
  }

  it("split at the wrap point, type at the new paragraph's start through the DOM, delete it, Backspace twice", () => {
    const { editor: e, parse } = mount(MAYA);
    caret(e, posOf(e, "\n"));
    key(e, "Enter");
    const split = save(e, parse);
    typeIntoDom(e, textNodeContaining(e, 2, "Reviewed"), 0, "x");
    expect(e.state.doc.child(2).textContent).toBe("xReviewed by Claude.");
    expect(save(e, parse)).toBe(split.replace("Reviewed", "xReviewed"));
    const { from } = e.state.selection;
    e.view.dispatch(e.state.tr.delete(from - 1, from));
    expect(save(e, parse)).toBe(split);
    key(e, "Backspace");

    expect(e.state.doc.childCount).toBe(2);
    expect(e.state.doc.child(1).textContent).toBe("Owner: Maya.\nReviewed by Claude.");
    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(MAYA);
  });

  it("Delete at the end of the first fragment also writes the consumed wrap back", () => {
    const { editor: e, parse } = mount(MAYA);
    caret(e, posOf(e, "\n"));
    key(e, "Enter");
    caret(e, posOf(e, "Maya.") + "Maya.".length);
    key(e, "Delete");

    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(MAYA);
  });

  it("a wrap inside a mark spanning it comes back inside that mark", () => {
    const source = "**Owner: Maya.\nReviewed by Claude.**\n";
    const { editor: e, parse } = mount(source);
    caret(e, posOf(e, "\n"));
    key(e, "Enter");
    key(e, "Backspace");

    expect(save(e, parse)).toBe(source);
  });

  for (const [label, needle] of [
    ["between the \\r and the \\n", "\n"],
    ["before the \\r", "\r"],
    ["after the \\n", "b"],
  ] as const) {
    it(`a CRLF wrap split ${label} comes back whole`, () => {
      const { editor: e } = mount("seed\n");
      const { schema } = e.state;
      e.view.dispatch(
        e.state.tr.replaceWith(0, e.state.doc.content.size, schema.nodes["paragraph"]!.create(null, schema.text("a\r\nb")))
      );
      caret(e, posOf(e, needle));
      key(e, "Enter");
      expect(e.state.doc.child(0).textContent).toBe("a");
      expect(e.state.doc.child(1).textContent).toBe("b");
      expect(e.state.doc.child(1).attrs["mdSoftWrapBefore"]).toBe("\r\n");
      key(e, "Backspace");

      expect(e.state.doc.childCount).toBe(1);
      expect(e.state.doc.child(0).textContent).toBe("a\r\nb");
    });
  }

  it("a further split of the recorded paragraph does not copy the wrap onto the new fragment", () => {
    const { editor: e, parse } = mount(MAYA);
    caret(e, posOf(e, "\n"));
    key(e, "Enter");
    caret(e, posOf(e, "by"));
    key(e, "Enter");

    expect(e.state.doc.child(2).attrs["mdSoftWrapBefore"]).toBe("\n");
    expect(e.state.doc.child(3).attrs["mdSoftWrapBefore"]).toBe("");
    // Rejoining that second split adds nothing between "Reviewed " and "by".
    key(e, "Backspace");
    expect(e.state.doc.child(2).textContent).toBe("Reviewed by Claude.");
    caret(e, posOf(e, "Reviewed"));
    key(e, "Backspace");

    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(MAYA);
  });

  it("joining the recorded paragraph onto an empty one does not write a wrap at a paragraph end", () => {
    const { editor: e, parse } = mount(MAYA);
    caret(e, posOf(e, "\n"));
    key(e, "Enter");
    const { from } = e.state.selection;
    const left = e.state.doc.child(1);
    e.view.dispatch(e.state.tr.delete(from - 2 - left.content.size, from - 2));
    expect(e.state.doc.child(1).content.size).toBe(0);
    caret(e, posOf(e, "Reviewed"));
    key(e, "Backspace");

    expect(e.state.doc.child(1).textContent).toBe("Reviewed by Claude.");
    expect(save(e, parse)).toBe("# ADR\n\nReviewed by Claude.\n");
  });

  it("undo of an Enter at the wrap point returns the original paragraph in one step", () => {
    const { editor: e, parse } = mount(MAYA);
    const original = e.state.doc;
    caret(e, posOf(e, "\n"));
    pause(e);
    key(e, "Enter");
    expect(e.commands.undo()).toBe(true);

    expect(e.state.doc.eq(original)).toBe(true);
    expect(save(e, parse)).toBe(MAYA);
  });

  // Review of PR #1205: in a blockquote the first Backspace after the split
  // lifts the new paragraph out of the quote, and the second rejoins it
  // through prosemirror-commands' joinTextblocksAround — a plain ReplaceStep
  // that rebuilds the paragraph from a slice (dropping `mdSoftWrapBefore`),
  // not join()'s structural step. A guard keyed on the step shape saved
  // `> Owner: Maya.Reviewed by Claude.`.
  const QUOTED = "> Owner: Maya.\n> Reviewed by Claude.\n";

  it("blockquote: Enter at the wrap point, then Backspace twice, round-trips the bytes", () => {
    const { editor: e, parse } = mount(QUOTED);
    caret(e, posOf(e, "\n"));
    key(e, "Enter");
    expect(save(e, parse)).toBe("> Owner: Maya.\n>\n> Reviewed by Claude.\n");
    key(e, "Backspace");
    expect(save(e, parse)).toBe("> Owner: Maya.\n\nReviewed by Claude.\n");
    // The first Backspace lifts the new paragraph out of the quote (stock
    // behaviour); the recorded wrap rides along on the paragraph.
    expect(e.state.doc.child(0).type.name).toBe("blockquote");
    expect(e.state.doc.child(1).textContent).toBe("Reviewed by Claude.");
    expect(e.state.doc.child(1).attrs["mdSoftWrapBefore"]).toBe("\n");
    key(e, "Backspace");

    expect(e.state.doc.child(0).textContent).toBe("Owner: Maya.\nReviewed by Claude.");
    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(QUOTED);
  });

  it("blockquote: Delete at the quote's end pulls the lifted paragraph back in, wrap kept for the rejoin", () => {
    const { editor: e, parse } = mount(QUOTED);
    caret(e, posOf(e, "\n"));
    key(e, "Enter");
    key(e, "Backspace");
    caret(e, posOf(e, "Maya.") + "Maya.".length);
    key(e, "Delete");
    // Stock deleteBarrier moves the paragraph back into the quote as its own
    // paragraph (a ReplaceAroundStep that keeps the node); no text is joined.
    expect(e.state.doc.child(0).childCount).toBe(2);
    expect(e.state.doc.child(0).child(1).attrs["mdSoftWrapBefore"]).toBe("\n");
    // From there the same two Backspaces as above (lift, then rejoin).
    caret(e, posOf(e, "Reviewed"));
    key(e, "Backspace");
    key(e, "Backspace");

    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(QUOTED);
  });

  it("list item in a blockquote: Enter at the wrap point, then Backspace twice, round-trips the bytes", () => {
    const source = "> - Owner: Maya.\n>   Reviewed by Claude.\n";
    const { editor: e, parse } = mount(source);
    caret(e, posOf(e, "\n"));
    key(e, "Enter");
    key(e, "Backspace");
    key(e, "Backspace");

    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(source);
  });

  it("undo of a rejoin keeps the recorded wrap, so Backspace again still round-trips", () => {
    const { editor: e, parse } = mount(MAYA);
    caret(e, posOf(e, "\n"));
    pause(e);
    key(e, "Enter");
    const split = e.state.doc;
    pause(e);
    key(e, "Backspace");
    expect(e.commands.undo()).toBe(true);
    expect(e.state.doc.eq(split)).toBe(true);
    expect(e.commands.redo()).toBe(true);
    expect(save(e, parse)).toBe(MAYA);
    expect(e.commands.undo()).toBe(true);
    key(e, "Backspace");

    expect(hardBreakCount(e)).toBe(0);
    expect(save(e, parse)).toBe(MAYA);
  });

  // A selection that spans exactly the paragraph boundary (Shift+Right at
  // the first fragment's end) removes no characters, so its Backspace is a
  // plain rejoin and the wrap comes back. A selection that also covers
  // characters on either side deletes text the wrap sat between: the
  // survivors are glued as the user asked, with no wrap invented.
  it("a selection spanning only the boundary, then Backspace, restores the wrap", () => {
    for (const source of [MAYA, QUOTED]) {
      const { editor: e, parse } = mount(source);
      caret(e, posOf(e, "\n"));
      key(e, "Enter");
      const leftEnd = posOf(e, "Maya.") + "Maya.".length;
      e.view.dispatch(
        e.state.tr.setSelection(TextSelection.create(e.state.doc, leftEnd, posOf(e, "Reviewed")))
      );
      key(e, "Backspace");

      expect(hardBreakCount(e)).toBe(0);
      expect(save(e, parse)).toBe(source);
      e.destroy();
      editor = null;
    }
  });

  for (const [label, from, to, expected] of [
    ["both sides", "a.", "eviewed", "# ADR\n\nOwner: Mayaeviewed by Claude.\n"],
    ["the left side", "a.", "Reviewed", "# ADR\n\nOwner: MayaReviewed by Claude.\n"],
    ["the right side", "\n", "eviewed", "# ADR\n\nOwner: Maya.eviewed by Claude.\n"],
  ] as const) {
    it(`a selection across the boundary covering characters on ${label}: Backspace adds no wrap`, () => {
      const { editor: e, parse } = mount(MAYA);
      caret(e, posOf(e, "\n"));
      key(e, "Enter");
      // "\n" is no longer in the doc after the split; it stands for the
      // first fragment's end. Otherwise the selection starts after `from`'s
      // first character ("Maya" keeps its "a", loses its ".").
      const anchor = from === "\n" ? posOf(e, "Maya.") + "Maya.".length : posOf(e, from) + 1;
      e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, anchor, posOf(e, to))));
      key(e, "Backspace");

      expect(e.state.doc.childCount).toBe(2);
      expect(save(e, parse)).toBe(expected);
    });
  }

  // The survivors can repeat the deleted text by coincidence: here the third
  // paragraph ends in "yes", the recorded paragraph's whole content. Deleting
  // from the first fragment's end into the third paragraph removes "yes" and
  // "no ", so no wrap may come back even though "x" + "yes" looks like a rejoin.
  it("a selection delete whose survivors repeat the deleted text adds no wrap", () => {
    const { editor: e, parse } = mount("x\nyes\n\nno yes\n");
    caret(e, posOf(e, "\n"));
    key(e, "Enter");
    const leftEnd = posOf(e, "x") + 1;
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, leftEnd, posOf(e, "no ") + 3)));
    key(e, "Backspace");

    expect(save(e, parse)).toBe("xyes\n");
  });

  it("control: without the guard the join saves Maya's backslash hard break", () => {
    // Pins the root cause, so the specs above exercise prosemirror-transform's
    // join() conversion rather than passing vacuously.
    const stock = pmExtensions().filter((extension) => extension.name !== "dmSoftWrapJoinGuard");
    const { editor: e, parse } = mount(MAYA, stock);
    caret(e, posOf(e, "Claude.") + "Claude.".length);
    key(e, "Enter");
    key(e, "Backspace");

    expect(hardBreakCount(e)).toBe(1);
    expect(save(e, parse)).toBe("# ADR\n\nOwner: Maya.\\\nReviewed by Claude.\n");
  });
});
