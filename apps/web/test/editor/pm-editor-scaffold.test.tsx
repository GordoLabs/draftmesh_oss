// @vitest-environment jsdom
//
// Scaffold coverage: PmEditor is a disconnected Phase 2a seam (no
// user-reachable wiring yet), so these tests only assert the component's own
// contract — mount/unmount lifecycle, initial-content projection, and
// per-instance isolation — not any markdown or app integration.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import { undoDepth } from "@tiptap/pm/history";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Polyfill the minimum needed to mount.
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

describe("PmEditor scaffold", () => {
  it("renders and mounts a live editor instance", async () => {
    const ref = createRef<PmEditorHandle>();
    const { container } = await act(async () => {
      return render(<PmEditor ref={ref} />);
    });

    expect(container.querySelector('[contenteditable="true"]')).not.toBeNull();
    expect(ref.current?.editor).not.toBeNull();
  });

  it("mounts the editable surface with the .prose-dm typography class (view-parity)", async () => {
    // All LAYOUT-006 typography in styles.css is .prose-dm-scoped; without
    // this class on the PM root, Editing/Suggesting render as unstyled
    // Tailwind-preflight text (flat headings, no bullets, borderless
    // blockquotes) while Viewing renders fully styled — the live-reported
    // Phase 2b "Suggesting looks nothing like Viewing" bug.
    const ref = createRef<PmEditorHandle>();
    const { container } = await act(async () => {
      return render(<PmEditor ref={ref} source="# Title" />);
    });

    const root = container.querySelector('[contenteditable="true"]');
    expect(root).not.toBeNull();
    expect(root?.classList.contains("prose-dm")).toBe(true);
  });

  it("does not throw with empty/undefined source, and projects provided text", async () => {
    const emptyRef = createRef<PmEditorHandle>();
    await act(async () => {
      render(<PmEditor ref={emptyRef} />);
    });
    expect(emptyRef.current?.editor).not.toBeNull();
    expect(emptyRef.current?.editor?.getText()).toBe("");

    const textRef = createRef<PmEditorHandle>();
    await act(async () => {
      render(<PmEditor ref={textRef} source="hello" />);
    });
    expect(textRef.current?.editor?.getText()).toContain("hello");
  });

  it("unmounts cleanly and supports a fresh mount afterward", async () => {
    const ref = createRef<PmEditorHandle>();
    const { unmount } = await act(async () => {
      return render(<PmEditor ref={ref} />);
    });
    expect(ref.current?.editor).not.toBeNull();

    unmount();

    const secondRef = createRef<PmEditorHandle>();
    await act(async () => {
      render(<PmEditor ref={secondRef} source="fresh instance" />);
    });
    expect(secondRef.current?.editor).not.toBeNull();
    expect(secondRef.current?.editor?.getText()).toContain("fresh instance");
  });

  it("keeps two simultaneous instances independent", async () => {
    const refA = createRef<PmEditorHandle>();
    const refB = createRef<PmEditorHandle>();

    await act(async () => {
      render(
        <>
          <PmEditor ref={refA} source="alpha" />
          <PmEditor ref={refB} source="beta" />
        </>
      );
    });

    const editorA = refA.current?.editor;
    const editorB = refB.current?.editor;
    expect(editorA).not.toBeNull();
    expect(editorB).not.toBeNull();
    expect(editorA).not.toBe(editorB);

    expect(editorA?.getText()).toContain("alpha");
    expect(editorB?.getText()).toContain("beta");

    act(() => {
      editorA?.commands.setContent("<p>changed</p>");
    });

    expect(editorA?.getText()).toContain("changed");
    expect(editorB?.getText()).toContain("beta");
    expect(editorB?.getText()).not.toContain("changed");
  });
});

// ---------------------------------------------------------------------------
// storage#281: an undoable re-projection. #1461 U5.2: the one-shot
// `sourceAdoptIntent` prop is gone; the caller asks `handle.adopt(content,
// { undoable: true })` for the one replacement that is the user's own edit.
//
// The default (not undoable) is a safety property, not a style choice: an
// adopt carries bytes the daemon already owns — a marker op, an external file
// change, a suggest flush landing — and "undo my last keystroke" must never be
// able to strip those back out of the live buffer. The combine view's
// "Apply combined version" is the single exception, because that replacement
// IS the user's own edit.
// ---------------------------------------------------------------------------

describe("PmEditor undoable adopt (storage#281)", () => {
  it("leaves a re-projection out of PM's undo history by default", async () => {
    const ref = createRef<PmEditorHandle>();
    await act(async () => render(<PmEditor ref={ref} source="alpha" />));

    // #1461 U5.5: `source` is mount-only; adopt is the one re-projection.
    await act(async () => {
      ref.current?.adopt("beta");
    });
    await act(async () => {
      ref.current?.adopt("gamma");
    });

    const editor = ref.current?.editor;
    expect(editor).not.toBeNull();
    expect(editor?.getText()).toContain("gamma");
    // Nothing to undo: neither replacement entered the history stack.
    expect(undoDepth(editor!.state)).toBe(0);
    expect(editor?.commands.undo()).toBe(false);
    expect(editor?.getText()).toContain("gamma");
  });

  it("makes an undoable adopt one undo step, restoring the previous projection", async () => {
    const ref = createRef<PmEditorHandle>();
    await act(async () => render(<PmEditor ref={ref} source="alpha" />));

    await act(async () => {
      ref.current?.adopt("beta", { undoable: true });
    });

    const editor = ref.current?.editor;
    expect(editor?.getText()).toContain("beta");
    expect(undoDepth(editor!.state)).toBe(1);

    await act(async () => {
      expect(editor?.commands.undo()).toBe(true);
    });
    expect(editor?.getText()).toContain("alpha");
  });

  it("keeps a later, ordinary adopt un-undoable", async () => {
    const ref = createRef<PmEditorHandle>();
    await act(async () => render(<PmEditor ref={ref} source="alpha" />));

    await act(async () => {
      ref.current?.adopt("beta", { undoable: true });
    });
    // A second adopt with no option — e.g. a marker-op adopt arriving after
    // the combine apply.
    await act(async () => {
      ref.current?.adopt("gamma");
    });

    const editor = ref.current?.editor;
    expect(editor?.getText()).toContain("gamma");
    // Still only the undoable one on the stack, so undo cannot strip the adopt.
    expect(undoDepth(editor!.state)).toBe(1);
  });
});
