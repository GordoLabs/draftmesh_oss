// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import {
  toggleBold,
  toggleItalic,
  toggleInlineCode,
  insertLink,
  createEditorState,
  loadEditorLanguage,
} from "../../src/editor/editor-state";
import { EditorView } from "@codemirror/view";
import { language } from "@codemirror/language";
import { jsonLanguage } from "@codemirror/lang-json";

function viewWith(doc: string, from: number, to: number): EditorView {
  const state = EditorState.create({ doc, selection: EditorSelection.single(from, to) });
  return new EditorView({ state });
}

/** A view built via createEditorState (so readOnly is wired through the real
 *  Compartment) with the given selection applied post-creation — the
 *  readOnly facet doesn't block a plain selection-only dispatch. */
function readOnlyViewWith(doc: string, from: number, to: number): EditorView {
  const state = createEditorState(doc, () => {}, { readOnly: true });
  const view = new EditorView({ state });
  view.dispatch({ selection: EditorSelection.single(from, to) });
  return view;
}

describe("toggleBold", () => {
  it("wraps the selection in ** and unwraps on repeat", () => {
    const view = viewWith("a word here", 2, 6); // "word"
    toggleBold(view);
    expect(view.state.doc.toString()).toBe("a **word** here");
    toggleBold(view); // selection now covers the bolded word; toggling removes it
    expect(view.state.doc.toString()).toBe("a word here");
  });
});

describe("toggleItalic", () => {
  it("wraps a plain selection in *", () => {
    const view = viewWith("a word here", 2, 6); // "word"
    const result = toggleItalic(view);
    expect(result).toBe(true);
    expect(view.state.doc.toString()).toBe("a *word* here");
  });

  it("unwraps *word*", () => {
    const view = viewWith("a *word* here", 3, 7); // "word"
    const result = toggleItalic(view);
    expect(result).toBe(true);
    expect(view.state.doc.toString()).toBe("a word here");
  });

  it("wrapping a bolded selection produces bold+italic (***word***)", () => {
    const view = viewWith("a **word** here", 4, 8); // "word" inside **word**
    const result = toggleItalic(view);
    expect(result).toBe(true);
    expect(view.state.doc.toString()).toBe("a ***word*** here");
  });

  it("toggling a bold+italic selection back down to bold-only (**word**)", () => {
    const view = viewWith("a ***word*** here", 5, 9); // "word" inside ***word***
    const result = toggleItalic(view);
    expect(result).toBe(true);
    expect(view.state.doc.toString()).toBe("a **word** here");
  });

  it("returns false and leaves the doc unchanged on an empty selection", () => {
    const view = viewWith("a word here", 4, 4);
    const result = toggleItalic(view);
    expect(result).toBe(false);
    expect(view.state.doc.toString()).toBe("a word here");
  });
});

describe("toggleInlineCode", () => {
  it("wraps the selection in a single backtick", () => {
    const view = viewWith("a word here", 2, 6); // "word"
    const result = toggleInlineCode(view);
    expect(result).toBe(true);
    expect(view.state.doc.toString()).toBe("a `word` here");
  });

  it("unwraps `word`", () => {
    const view = viewWith("a `word` here", 3, 7); // "word"
    const result = toggleInlineCode(view);
    expect(result).toBe(true);
    expect(view.state.doc.toString()).toBe("a word here");
  });

  it("returns false and leaves the doc unchanged on an empty selection", () => {
    const view = viewWith("a word here", 4, 4);
    const result = toggleInlineCode(view);
    expect(result).toBe(false);
    expect(view.state.doc.toString()).toBe("a word here");
  });
});

describe("insertLink", () => {
  it("wraps the selection as [word](url) with the url placeholder selected", () => {
    const view = viewWith("a word here", 2, 6); // "word"
    const result = insertLink(view);
    expect(result).toBe(true);
    expect(view.state.doc.toString()).toBe("a [word](url) here");
    expect(view.state.selection.main.from).toBe(9);
    expect(view.state.selection.main.to).toBe(12);
    expect(view.state.doc.sliceString(9, 12)).toBe("url");
  });

  it("unwraps an existing [text](https://x) link back to plain text", () => {
    const view = viewWith("a [word](https://x) here", 3, 7); // "word"
    const result = insertLink(view);
    expect(result).toBe(true);
    expect(view.state.doc.toString()).toBe("a word here");
  });

  it("returns false and leaves the doc unchanged on an empty selection", () => {
    const view = viewWith("a word here", 4, 4);
    const result = insertLink(view);
    expect(result).toBe(false);
    expect(view.state.doc.toString()).toBe("a word here");
  });
});

describe("readOnly guard", () => {
  it("toggleBold returns false and does not mutate the doc", () => {
    const view = readOnlyViewWith("a word here", 2, 6);
    const result = toggleBold(view);
    expect(result).toBe(false);
    expect(view.state.doc.toString()).toBe("a word here");
  });

  it("toggleItalic returns false and does not mutate the doc", () => {
    const view = readOnlyViewWith("a word here", 2, 6);
    const result = toggleItalic(view);
    expect(result).toBe(false);
    expect(view.state.doc.toString()).toBe("a word here");
  });

  it("toggleInlineCode returns false and does not mutate the doc", () => {
    const view = readOnlyViewWith("a word here", 2, 6);
    const result = toggleInlineCode(view);
    expect(result).toBe(false);
    expect(view.state.doc.toString()).toBe("a word here");
  });

  it("insertLink returns false and does not mutate the doc", () => {
    const view = readOnlyViewWith("a word here", 2, 6);
    const result = insertLink(view);
    expect(result).toBe(false);
    expect(view.state.doc.toString()).toBe("a word here");
  });
});

describe("json docs", () => {
  it("does not attach a late parser after the editor is destroyed", async () => {
    const view = new EditorView({ state: createEditorState("{}", () => {}, { format: "json" }) });
    const loading = loadEditorLanguage(view, "json");
    view.destroy();
    await expect(loading).resolves.toBeUndefined();
  });
  it("loads JSON into the live view without replacing its buffer, selection or read-only state", async () => {
    const state = createEditorState('{"a": 1}', () => {}, {
      format: "json",
    });
    expect(state.doc.toString()).toBe('{"a": 1}');
    expect(state.facet(language)).toBeNull();
    expect(state.readOnly).toBe(false);
    const view = new EditorView({ state });
    view.dispatch({ selection: EditorSelection.cursor(3) });
    await loadEditorLanguage(view, "json");
    expect(view.state.facet(language)).toBe(jsonLanguage);
    expect(view.state.doc.toString()).toBe('{"a": 1}');
    expect(view.state.selection.main.head).toBe(3);
    expect(view.state.readOnly).toBe(false);
    view.destroy();
  });
});

describe("script docs", () => {
  it.each(["python", "shell", "css", "javascript"] as const)(
    "keeps %s bytes literal and does not install a markdown language",
    (format) => {
      const source = "#!/usr/bin/env python3\n# **literal**\nprint('é')\n";
      const state = createEditorState(source, () => {}, {
        format,
      });

      expect(state.doc.toString()).toBe(source);
      expect(state.facet(language)).toBeNull();
      expect(state.readOnly).toBe(false);
    }
  );

  it.each(["python", "shell", "css", "javascript"] as const)(
    "preserves BOM, mixed newline bytes, lone CR, and trailing newline through a %s edit",
    (format) => {
      const source = "\ufeff#!/usr/bin/env tool\r\nfirst\nsecond\rthird\r\n";
      const changes: string[] = [];
      const state = createEditorState(source, (doc) => changes.push(doc), {
        format,
      });
      const view = new EditorView({ state });

      expect(view.state.doc.toString()).toBe(source);
      expect(view.state.facet(EditorState.lineSeparator)).toBe("\n");

      const inserted = "# edited\r\n";
      view.dispatch({ changes: { from: source.length, insert: inserted } });
      const expected = source + inserted;

      expect(view.state.doc.toString()).toBe(expected);
      expect(changes).toEqual([expected]);
      expect(view.state.doc.toString().charCodeAt(0)).toBe(0xfeff);
      view.destroy();
    }
  );
});

describe("source documents", () => {
  for (const format of ["css", "javascript"] as const) {
    it(`${format} stays raw and editable`, () => {
      const source = "/* # Heading */\nconst html = '<b>literal</b>';";
      const state = createEditorState(source, () => {}, { format });
      expect(state.facet(language)).toBe(null);
      expect(state.readOnly).toBe(false);
      const updated = state.update({ changes: { from: source.length, insert: "\n" } }).state;
      expect(updated.doc.toString()).toBe(source + "\n");
    });
  }
});
