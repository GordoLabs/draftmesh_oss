// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undoDepth } from "@codemirror/commands";
import { adoptCanonicalContent, anchorFromCurrentSelection } from "../../src/editor/annotation-controller";

// #1462 U6.3: only the CodeMirror-bound helpers remain in annotation-controller.ts;
// the surface-neutral ones are covered in anchor-hints.test.ts.
describe("annotation-controller", () => {
  it("derives a CM-native anchor from a source-block selection", () => {
    const doc = "a word here";
    const from = doc.indexOf("word");
    const view = new EditorView({
      state: EditorState.create({ doc, selection: EditorSelection.single(from, from + 4) }),
      parent: document.body,
    });
    view.focus();
    const anchor = anchorFromCurrentSelection(view, doc);
    expect(anchor).toEqual({ quote: "word", spliceByteOffset: from });
  });

  describe("adoptCanonicalContent (review iteration 1, marker-byte divergence fix)", () => {
    function makeView(doc: string, selFrom: number, selTo = selFrom): EditorView {
      return new EditorView({
        state: EditorState.create({ doc, selection: EditorSelection.single(selFrom, selTo) }),
        parent: document.body,
      });
    }

    it("is a no-op when the buffer already matches the canonical content", () => {
      const view = makeView("unchanged", 3);
      const dispatchSpy = vi.spyOn(view, "dispatch");
      adoptCanonicalContent(view, "unchanged");
      expect(dispatchSpy).not.toHaveBeenCalled();
      expect(view.state.doc.toString()).toBe("unchanged");
    });

    it("replaces ONLY the differing span (common-prefix/suffix diff), preserving a selection outside it", () => {
      // A mid-paragraph "add" op: the daemon's canonical content has a marker
      // inserted before "jumps", identical everywhere else.
      const before = "The quick brown fox. jumps";
      const marker = "<!-- @draftmesh{\"id\":\"c-1\"} -->";
      const insertAt = before.indexOf("jumps");
      const after = before.slice(0, insertAt) + marker + before.slice(insertAt);

      // Selection sits on "jumps", AFTER the insertion point.
      const jumpsStart = before.indexOf("jumps");
      const view = makeView(before, jumpsStart, jumpsStart + "jumps".length);

      adoptCanonicalContent(view, after);

      expect(view.state.doc.toString()).toBe(after);
      // A blind {from:0,to:length} replace would collapse the selection to a
      // single boundary; the minimal diff instead maps it forward by exactly
      // the inserted marker's length, keeping it on "jumps" — this is what
      // keeps live-preview.ts's selection-head-derived "active block"
      // tracking from jumping away to a different block (the real-browser
      // regression e2e/thesis.spec.ts caught against a blind full replace).
      const mappedFrom = view.state.selection.main.from;
      const mappedTo = view.state.selection.main.to;
      expect(after.slice(mappedFrom, mappedTo)).toBe("jumps");
    });

    it("does not add the replacement to CM's undo history", () => {
      const view = new EditorView({
        state: EditorState.create({ doc: "before", extensions: [history()] }),
        parent: document.body,
      });
      adoptCanonicalContent(view, "before-and-after");
      expect(view.state.doc.toString()).toBe("before-and-after");
      // No history entry was recorded for the adopt dispatch, so there is
      // nothing for undo to revert (pr-test-analyzer Critical #2: an
      // already-persisted marker must never be strippable by Cmd-Z).
      expect(undoDepth(view.state)).toBe(0);
    });
  });
});
