// @vitest-environment jsdom
//
// #498: every PM keystroke round-trips its serialized markdown through the
// CM6 buffer into DocumentView state, re-rendering DocumentView — and, before
// the fix, PmEditor with it (inline `onSuggestFlush`/`suggestGuard` lambdas
// and plain per-render handler functions defeated any memo). PmEditor is now
// React.memo'd and DocumentView hands it fixed-identity props, so typing in
// Editing or Suggesting re-renders DocumentView without re-rendering PmEditor.
//
// #1461 U5.3: the round trip itself is gone. A keystroke serializes nothing
// (PmEditor's `onEdited` only flips DocumentView's dirty bit, once, and arms
// the autosave), so DocumentView re-renders at most once for a run of typing.

import { vi } from "vitest";

// Count PmEditor renders: it is the app's only `useEditor` caller, once per render.
const pmRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("@tiptap/react", async (importOriginal) => {
  const original = await importOriginal<typeof import("@tiptap/react")>();
  return {
    ...original,
    useEditor: ((...args: Parameters<typeof original.useEditor>) => {
      pmRenders.count += 1;
      return original.useEditor(...args);
    }) as typeof original.useEditor,
  };
});

// #1461 U5.3: count whole-document serializations.
const serializeCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/editor/pm/pm-serialize", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/editor/pm/pm-serialize")>();
  return {
    ...original,
    serializeDocument: ((...args: Parameters<typeof original.serializeDocument>) => {
      serializeCalls.count += 1;
      return original.serializeDocument(...args);
    }) as typeof original.serializeDocument,
  };
});

// Count DocumentView renders: it calls `useMarkerOpAdopt` exactly once per render.
const dvRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/workspaces/use-marker-op-adopt", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/workspaces/use-marker-op-adopt")>();
  return {
    ...original,
    useMarkerOpAdopt: ((...args: Parameters<typeof original.useMarkerOpAdopt>) => {
      dvRenders.count += 1;
      return original.useMarkerOpAdopt(...args);
    }) as typeof original.useMarkerOpAdopt,
  };
});

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { getDocString, getPmEditor } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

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

const CONTENT = "# Memo Fixture\n\nFirst plain paragraph alpha.\n\nSecond plain paragraph beta.\n";

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSMEMO${tag.padEnd(18, "0").slice(0, 18).toUpperCase()}`,
    path: `/Users/memo/${tag}`,
  });
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
}

async function pickWorkspace(ws: ReturnType<typeof wsSummary>): Promise<void> {
  const lastSegment = ws.path.split("/").filter((s) => s.length > 0).pop() ?? ws.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
    if (!option) throw new Error(`no workspace option for ${lastSegment}`);
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

async function openDocument(path: string): Promise<void> {
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(path));
    if (!leaf) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

async function openDocInMode(tag: string, modeButton: "Edit" | "Suggest"): Promise<void> {
  const ws = makeWs(tag);
  const docPath = "doc.md";
  const store = storeWith(
    mswFetch(
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () =>
        docReadResponse({ content: CONTENT, markers: [], versionId: "V0" })
      ),
      http.get(`*/v1/workspaces/${ws.ws}/docs`, () =>
        docsPageResponse([{ path: docPath, byteSize: 1024, modifiedAt: "2026-07-05T10:00:00.000Z" }], null)
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([ws])),
      http.get("*/v1/info", () => infoResponse())
    )
  );
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await pickWorkspace(ws);
  await openDocument(docPath);
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: modeButton }));
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
  // Let the editor settle (onReady, Tiptap's deferred create) before counting.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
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
  if (found === -1) throw new Error(`findPmPos: "${needle}" not found`);
  return found;
}

afterEach(() => {
  cleanup();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
});

describe("#498: typing does not re-render the memoized PmEditor", () => {
  it("Editing: keystrokes re-render DocumentView once (the buffer goes dirty) and never PmEditor", async () => {
    await openDocInMode("edit1", "Edit");
    const editor = getPmEditor(document);
    const before = pmRenders.count;
    const dvBefore = dvRenders.count;

    for (const ch of ["X", "Y", "Z"]) {
      await act(async () => {
        editor.commands.insertContentAt(findPmPos(editor.state.doc, "alpha."), ch);
      });
    }

    // The keystrokes really did reach DocumentView: it re-rendered for the
    // dirty bit, and the document holds them.
    expect(dvRenders.count).toBeGreaterThan(dvBefore);
    expect(pmRenders.count).toBe(before);
    expect(getDocString()).toContain("XYZalpha.");
  });

  it("#1461 U5.3: 20 Edit keystrokes serialize nothing and re-render DocumentView at most once", async () => {
    await openDocInMode("edit20", "Edit");
    const editor = getPmEditor(document);
    const pmBefore = pmRenders.count;
    const dvBefore = dvRenders.count;
    const serializeBefore = serializeCalls.count;

    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        editor.commands.insertContentAt(findPmPos(editor.state.doc, "alpha."), "k");
      });
    }

    // No per-keystroke serialize: the autosave (not yet due) is the one that
    // will serialize, once.
    expect(serializeCalls.count - serializeBefore).toBe(0);
    // One re-render at most: the clean → dirty transition.
    expect(dvRenders.count - dvBefore).toBeLessThanOrEqual(1);
    expect(pmRenders.count).toBe(pmBefore);
    // The bytes are there when asked for.
    expect(getDocString()).toContain(`${"k".repeat(20)}alpha.`);
  });

  it("Suggesting: a flush's re-renders only reach PmEditor through `readOnly`, not through fresh suggest-flush props", async () => {
    await openDocInMode("suggest1", "Suggest");
    const editor = getPmEditor(document);
    const before = pmRenders.count;

    const dvBefore = dvRenders.count;
    for (const ch of ["X", "Y", "Z"]) {
      await act(async () => {
        editor.commands.insertContentAt(findPmPos(editor.state.doc, "alpha."), ch);
      });
    }
    // Moving the caret off the pending span flushes it: the flush controller
    // POSTs (this harness fails it) and DocumentView re-renders through the
    // posting/save-status states.
    await act(async () => {
      editor.commands.setTextSelection(findPmPos(editor.state.doc, "beta."));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const dvDelta = dvRenders.count - dvBefore;
    const pmDelta = pmRenders.count - before;
    // The only prop that legitimately changes across all of that is
    // `readOnly`, true while the drain posts and false again after — two
    // renders. Per-render `onSuggestFlush`/`suggestGuard` lambdas made every
    // DocumentView render a PmEditor render too.
    expect(pmDelta).toBeLessThanOrEqual(2);
    expect(dvDelta).toBeGreaterThan(pmDelta + 1);
  });
});
