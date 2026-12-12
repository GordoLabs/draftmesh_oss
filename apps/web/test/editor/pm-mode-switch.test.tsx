// @vitest-environment jsdom
//
// #1460 U4: Read, Suggest and Edit are modes of ONE mounted PM editor.
//  - A live serialize failure in Edit refuses every way out of Edit: the
//    segmented control is disabled, and switchMode itself refuses for the
//    keyboard, palette and menu doors, so an edit the buffer never received
//    is never dropped by a later Read -> Source. Suggest -> Edit is the one
//    exit it lets through (PM -> PM, no bytes written), since the Edit
//    segment stays enabled through a failure.
//  - Edit's bytes survive Read and back.
//  - In Read, prosemirror-tables stands aside: a reader's drag or
//    triple-click in a table stays a text selection, never a CellSelection.

import { vi } from "vitest";

vi.mock("../../src/editor/pm/pm-serialize", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/editor/pm/pm-serialize")>();
  const { PmSerializeError } = await import("../../src/editor/pm/pm-block-serialize");
  return {
    ...original,
    serializeDocument: (
      parse: Parameters<typeof original.serializeDocument>[0],
      currentDoc: Parameters<typeof original.serializeDocument>[1]
    ) => {
      const text = currentDoc.textBetween(0, currentDoc.content.size, "\n");
      if (text.includes("TRIGGER_SERIALIZE_FAILURE")) {
        throw new PmSerializeError("node", "triggerNode", "simulated serialize failure for test");
      }
      return original.serializeDocument(parse, currentDoc);
    },
  };
});

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { CellSelection } from "@tiptap/pm/tables";
import { App } from "../../src/App";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { createConnectionStore, type ConnectionStore } from "../../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "../helpers";
import { http } from "msw";
import { mswFetch } from "../msw-fetch";
import { getDocString, getPmEditor } from "../pm-test-utils";
import { openWorkspacePicker } from "../shell-test-utils";
import { detectMac } from "../../src/ui/document-commands";
import { ISLAND_GUARD_BYPASS } from "../../src/editor/pm/pm-islands";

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

let counter = 0;

async function openDoc(content: string): Promise<void> {
  counter += 1;
  const ws = wsSummary({
    ws: `01WSVU4MS${String(counter).padEnd(17, "0")}`.slice(0, 26),
    path: `/Users/v/vu4ms-${counter}`,
  });
  const docPath = "doc.md";
  const store: ConnectionStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: mswFetch(
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () =>
        docReadResponse({ content, markers: [], versionId: "V0" })
      ),
      http.get(`*/v1/workspaces/${ws.ws}/docs`, () =>
        docsPageResponse([{ path: docPath, byteSize: 512, modifiedAt: "2026-11-09T10:00:00.000Z" }], null)
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([ws])),
      http.get("*/v1/info", () => infoResponse())
    ),
  });
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  const lastSegment = ws.path.split("/").filter((s) => s.length > 0).pop() ?? ws.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
    const btn = option?.querySelector("button");
    if (!btn) throw new Error("no workspace option");
    fireEvent.click(btn);
  });
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(docPath));
    if (!leaf) throw new Error("no doc leaf");
    fireEvent.click(leaf);
  });
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
}

function modeIndicator(): string | null {
  return document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator") ?? null;
}

function findPmPos(doc: PMNode, needle: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && (node.text ?? "").includes(needle)) {
      found = pos + (node.text as string).indexOf(needle);
      return false;
    }
    return true;
  });
  if (found === -1) throw new Error(`needle not found: ${needle}`);
  return found;
}

describe("PM mode switch: a live serialize failure", () => {
  it("Mod+1 (Read) while an Edit serialize failure is live must not leave Edit (main: getMarkdown null bailed)", async () => {
    await openDoc("# Doc\n\nHello world.\n");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(modeIndicator()).toBe("edit"));
    await waitFor(() => expect(getPmEditor(document).isEditable).toBe(true));

    const editor = getPmEditor(document);
    act(() => {
      editor.commands.insertContentAt(findPmPos(editor.state.doc, "world."), "TRIGGER_SERIALIZE_FAILURE ");
    });
    // #1461 U5.3: a keystroke serializes nothing, so the failure is not known
    // yet — leaving Edit is what asks.
    expect(document.querySelector("[data-dm-pm-serialize-failed]")).toBeNull();

    const mac = detectMac();
    await act(async () => {
      fireEvent.keyDown(document, { key: "1", metaKey: mac, ctrlKey: !mac });
    });

    // On main, switchMode("view") from Edit called getMarkdown(), which
    // returned null on the failing serialization and kept the document in
    // Edit with the banner up. #1461 U5.3: leaving an editable PM mode
    // serializes first, and a failure refuses with the banner.
    expect(modeIndicator()).toBe("edit");
    expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull();
    // ...and, the failure now live, a second try is refused outright.
    await act(async () => {
      fireEvent.keyDown(document, { key: "1", metaKey: mac, ctrlKey: !mac });
    });
    expect(modeIndicator()).toBe("edit");
  });

  it("an unsaved PM edit behind a serialize failure survives Mod+1: the switch is refused, the edit stays in the editor", async () => {
    await openDoc("# Doc\n\nHello world.\n");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(getPmEditor(document).isEditable).toBe(true));
    const editor = getPmEditor(document);
    act(() => {
      editor.commands.insertContentAt(findPmPos(editor.state.doc, "world."), "TRIGGER_SERIALIZE_FAILURE ");
    });
    const mac = detectMac();
    await act(async () => {
      fireEvent.keyDown(document, { key: "1", metaKey: mac, ctrlKey: !mac });
    });
    expect(modeIndicator()).toBe("edit");
    // #1461 U5.3: the refused switch is what found the failure.
    expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull();
    // The edit the buffer could not take is still the editor's, on screen.
    expect(getPmEditor(document).state.doc.textContent).toContain("TRIGGER_SERIALIZE_FAILURE");
    // #1461 U5.5: no Code view was mounted, so nothing took the failing bytes.
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();
    // "View markdown source" is a mode switch by another name: disabled too.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    });
    const row = await screen.findByRole("menuitem", { name: "View markdown source" });
    expect(row.getAttribute("aria-disabled") === "true" || row.hasAttribute("disabled")).toBe(true);
  });
});

describe("PM mode switch: a serialize failure raised in Suggest", () => {
  it("the Edit segment stays enabled, and clicking it reaches Edit (not a dead click); Edit then keeps the failure", async () => {
    await openDoc("# Doc\n\nHello world.\n");
    fireEvent.click(screen.getByRole("button", { name: "Suggest" }));
    await waitFor(() => expect(modeIndicator()).toBe("suggest"));
    const editor = getPmEditor(document);
    // A doc-changing transaction the capture stands aside for (as for a
    // re-projection) whose serialization fails while in Suggest.
    act(() => {
      const tr = editor.state.tr.insertText("TRIGGER_SERIALIZE_FAILURE ", findPmPos(editor.state.doc, "world."));
      tr.setMeta(ISLAND_GUARD_BYPASS, true);
      editor.view.dispatch(tr);
    });
    // #1461 U5.3: nothing serializes per transaction, so leaving Suggest is
    // what finds the failure — that first attempt is refused with the banner...
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Read" }));
    });
    expect(modeIndicator()).toBe("suggest");
    await waitFor(() => expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull());
    // ...and leaving Suggest for Read is refused from then on...
    expect(screen.getByRole("button", { name: "Read" }).hasAttribute("disabled")).toBe(true);
    const editBtn = screen.getByRole("button", { name: "Edit" });
    expect(editBtn.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      fireEvent.click(editBtn);
    });
    // ...but the enabled Edit control works: no confirm (no markers), Edit.
    expect(screen.queryByRole("button", { name: /Edit anyway|Continue/i })).toBeNull();
    expect(modeIndicator()).toBe("edit");
    // The failure is still live in Edit, which refuses its own exits; the
    // buffer never took the failing bytes.
    expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull();
    const mac = detectMac();
    await act(async () => {
      fireEvent.keyDown(document, { key: "1", metaKey: mac, ctrlKey: !mac });
    });
    expect(modeIndicator()).toBe("edit");
    // #1461 U5.5: no Code view was mounted, so nothing took the failing bytes.
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();
  });
});

describe("PM mode switch: Edit edits survive Read and back", () => {
  it("edit → read → source keeps the typed bytes in the buffer", async () => {
    await openDoc("# Doc\n\nHello world.\n");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(getPmEditor(document).isEditable).toBe(true));
    const editor = getPmEditor(document);
    act(() => {
      editor.commands.insertContentAt(findPmPos(editor.state.doc, "world."), "big ");
    });
    await waitFor(() => expect(getDocString()).toContain("Hello big world."));
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(() => expect(modeIndicator()).toBe("view"));
    expect(document.querySelector(".ProseMirror")?.textContent).toContain("Hello big world.");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(modeIndicator()).toBe("edit"));
    act(() => {
      getPmEditor(document).commands.undo();
    });
    await waitFor(() => expect(getDocString()).toBe("# Doc\n\nHello world.\n"));
  });
});

describe("PM mode switch: Read keeps a reader's text selection in tables", () => {
  it("a drag from one table cell into the next on Read stays a text selection, not a CellSelection", async () => {
    const ref = createRef<PmEditorHandle>();
    const source = "Intro.\n\n| Alpha | Beta |\n| --- | --- |\n| one | two |\n";
    await act(async () => {
      render(<PmEditor ref={ref} source={source} mode="view" />);
    });
    const editor = ref.current!.editor!;
    const view = editor.view;
    expect(view.editable).toBe(false);
    const posOne = findPmPos(view.state.doc, "one");
    const posTwo = findPmPos(view.state.doc, "two");
    // jsdom has no layout: x=1 is over "one", x=2 over "two".
    view.posAtCoords = ((coords: { left: number; top: number }) =>
      coords.left === 1 ? { pos: posOne + 1, inside: -1 } : { pos: posTwo + 1, inside: -1 }) as typeof view.posAtCoords;
    const cellOne = view.domAtPos(posOne + 1).node;
    const cellTwoDom = view.domAtPos(posTwo + 1).node;
    const cellTwo = cellTwoDom instanceof Element ? cellTwoDom : cellTwoDom.parentElement!;
    act(() => {
      (cellOne instanceof Element ? cellOne : cellOne.parentElement!).dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 1, clientY: 1 })
      );
    });
    act(() => {
      cellTwo.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, button: 0, clientX: 2, clientY: 1 }));
    });
    act(() => {
      cellTwo.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 2, clientY: 1 }));
    });
    // Read (main: the CM rendered surface) never formed cell selections; a
    // reader's drag across cells was a native text selection.
    expect(view.state.selection instanceof CellSelection).toBe(false);
    expect(view.dom.classList.contains("ProseMirror-hideselection")).toBe(false);
    expect(view.dom.querySelector(".selectedCell")).toBeNull();
  });

  it("a CellSelection made in Edit is dropped on the switch into Read", async () => {
    const ref = createRef<PmEditorHandle>();
    const source = "| Alpha | Beta |\n| --- | --- |\n| one | two |\n";
    const mounted: { rerender?: ReturnType<typeof render>["rerender"] } = {};
    await act(async () => {
      mounted.rerender = render(<PmEditor ref={ref} source={source} mode="edit" />).rerender;
    });
    const view = ref.current!.editor!.view;
    const $one = view.state.doc.resolve(findPmPos(view.state.doc, "one"));
    const $two = view.state.doc.resolve(findPmPos(view.state.doc, "two"));
    const cellPos = ($pos: typeof $one): number => {
      for (let d = $pos.depth; d > 0; d--) {
        const role = $pos.node(d).type.spec["tableRole"];
        if (role === "cell" || role === "header_cell") return $pos.before(d);
      }
      throw new Error("not in a cell");
    };
    act(() => {
      view.dispatch(view.state.tr.setSelection(CellSelection.create(view.state.doc, cellPos($one), cellPos($two))));
    });
    expect(view.state.selection instanceof CellSelection).toBe(true);
    await act(async () => {
      mounted.rerender?.(<PmEditor ref={ref} source={source} mode="view" />);
    });
    expect(view.state.selection instanceof CellSelection).toBe(false);
  });

  it("a triple-click in a table cell on Read does not make a CellSelection", async () => {
    const ref = createRef<PmEditorHandle>();
    const source = "| Alpha | Beta |\n| --- | --- |\n| one | two |\n";
    await act(async () => {
      render(<PmEditor ref={ref} source={source} mode="view" />);
    });
    const view = ref.current!.editor!.view;
    const pos = findPmPos(view.state.doc, "one");
    const handled = view.someProp("handleTripleClick", (f) =>
      f(view, pos + 1, new MouseEvent("mousedown", { detail: 3 }))
    );
    expect(handled === true && view.state.selection instanceof CellSelection).toBe(false);
  });
});
