// @vitest-environment jsdom
//
// #1460 U4: a document reference inside a ProseMirror island upgrades to an
// anchor once the resolver names it. The island NodeView can do that
// (pm-islands.ts `hydrateIslandDocRefs`) only when pm-editor.tsx hands it
// `getDocRefResolver` / `getDocRefFromPath`. This mounts the real PmEditor —
// the production wiring — with a resolver that names the target. The
// NodeView's own behaviour is covered in pm-island-read-mode.test.ts.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { createDocRefResolver } from "../../src/workspaces/doc-ref-resolver";

if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

// A table row with more cells than the header does not round-trip through
// the PM table model, so it stays a Table island (rendered by block-render);
// its cell names another document.
const SOURCE = "Intro.\n\n| Ref |\n|---|\n| see notes.md | extra |\n";

describe("#1460 U4: island document references in the mounted PmEditor", () => {
  it("upgrades a resolvable reference inside an island in View", async () => {
    const ref = createRef<PmEditorHandle>();
    await act(async () =>
      render(
        <PmEditor
          ref={ref}
          source={SOURCE}
          mode="view"
          docRefResolver={createDocRefResolver({ docs: [{ path: "notes.md" }], complete: true })}
          docRefFromPath="index.md"
        />
      )
    );
    const editor = ref.current?.editor;
    if (!editor) throw new Error("editor did not mount");
    // Pending blocks hydrate lazily; make sure the island is mounted.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const content = editor.view.dom.querySelector(".pm-island-content");
    expect(content, "the table should project as an island").not.toBeNull();
    expect(content!.querySelector("[data-dm-docref]"), "block-render emits the inert reference").not.toBeNull();
    const anchor = content!.querySelector("a[data-dm-docref]");
    expect(anchor, "the reference the resolver names should be an anchor").not.toBeNull();
    expect(anchor!.getAttribute("href")).toBe("/notes.md");
  });
});
