// @vitest-environment jsdom
//
// STORY-007: DocMode gains a fourth "edit" mode that mounts the Phase 2a
// ProseMirror editor (PmEditor) over the live document. This file covers the
// live-editor mount, cross-block editing, the PM->CM6 flush-on-exit
// mechanism, and unmount/remount hygiene on rapid toggling.
//
// Mirrors document-view-mode.test.tsx's App-level render/navigation
// conventions (each test uses its own workspace id — doc-mode-memory.ts is a
// module-level Map that persists for this file's process) and
// marker-chip-pm-node.test.tsx's jsdom polyfills for mounting a real
// ProseMirror view.

import { vi } from "vitest";

// Defensive-contract coverage (bottom of this file): mock pm-serialize's
// serializeDocument to throw a PmSerializeError whenever the current PM doc
// contains a magic trigger string, otherwise delegate to the real
// implementation — mirrors document-view-parsedoc-failsafe.test.tsx's
// renderBlockHtml mock (a conditional throw scoped to a marker string, not a
// blanket mock, so every other test in this file keeps exercising the real
// serializer). Hoisted above the rest of the imports per vitest's vi.mock
// contract.
vi.mock("../src/editor/pm/pm-serialize", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/editor/pm/pm-serialize")>();
  const { PmSerializeError } = await import("../src/editor/pm/pm-block-serialize");
  return {
    ...original,
    serializeDocument: (
      parse: Parameters<typeof original.serializeDocument>[0],
      currentDoc: Parameters<typeof original.serializeDocument>[1]
    ) => {
      const text = currentDoc.textBetween(0, currentDoc.content.size, "\n");
      if (text.includes("TRIGGER_SERIALIZE_FAILURE")) {
        throw new PmSerializeError(
          "node",
          "triggerNode",
          "simulated serialize failure for test"
        );
      }
      return original.serializeDocument(parse, currentDoc);
    },
  };
});

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { serializeMarker, type Annotation, type Capability } from "@draftmesh/contracts";
import { App } from "../src/App";
import { PmEditor, type PmEditorHandle } from "../src/editor/pm/pm-editor";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  docSaveResponse,
  marker,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView } from "./cm-test-utils";
import { getPmEditor } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Polyfill the minimum needed to mount
// (same polyfills as marker-chip-pm-node.test.tsx / pm-editor-scaffold.test.tsx).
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

// ---------------------------------------------------------------------------
// Fixture: heading, a plain paragraph carrying an inline marker chip, two
// ordinary prose paragraphs (for the cross-block edit), a bullet list, and a
// GFM table (#1172 Unit 4: an editable table node in Editing).
// ---------------------------------------------------------------------------

const MARKER_ID = "c-editfix-1";
const markerAnnotation = marker({
  id: MARKER_ID,
  status: "open",
  payload: { text: "an inline note" },
});
const ser = serializeMarker(markerAnnotation);
if (!ser.ok) throw new Error(`test fixture: failed to serialize marker: ${ser.error}`);

const HEADING = "# Edit Mode Fixture";
const NOTE_PARAGRAPH = `A note lives here ${ser.marker} inline.`;
const PARA_B = "First plain paragraph alpha.";
const PARA_C = "Second plain paragraph beta.";
const LIST_BLOCK = "- List item one\n- List item two\n";
const TABLE_BLOCK = "| Col A | Col B |\n| ----- | ----- |\n| 1     | 2     |\n";

const FIXTURE_CONTENT = `${HEADING}\n\n${NOTE_PARAGRAPH}\n\n${PARA_B}\n\n${PARA_C}\n\n${LIST_BLOCK}\n${TABLE_BLOCK}`;

const createdMarker: Annotation = {
  ...markerAnnotation,
  spliceByteOffset: FIXTURE_CONTENT.indexOf("<!--"),
};

// ---------------------------------------------------------------------------
// Render / navigation helpers (mirrors document-view-mode.test.tsx)
// ---------------------------------------------------------------------------

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSEDIT${tag.padEnd(18, "0").slice(0, 18).toUpperCase()}`,
    path: `/Users/edit/${tag}`,
  });
}

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-07-05T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

function baseRoutes(ws: ReturnType<typeof wsSummary>, paths: string[]): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () => docsPageResponse(paths.map(doc), null)),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  render(<App store={store} telemetry={telemetry} />);
  await act(async () => {
    await store.connect();
  });
}

/** A recording telemetry stub — captures every emitted event + tags (mirrors
 *  document-view-autosave.test.tsx's helper of the same name). */
function recordingTelemetry(): {
  telemetry: Telemetry;
  events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }>;
} {
  const events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }> = [];
  return {
    events,
    telemetry: {
      emit(event, tags) {
        events.push({ event, tags: tags as TelemetryTags | undefined });
      },
    },
  };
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
  const leafName = path.split("/").filter((s) => s.length > 0).pop() ?? path;
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const items = within(tree).getAllByRole("treeitem");
    const leaf = items.find(
      (item) =>
        item.hasAttribute("aria-selected") &&
        (item.textContent ?? "").includes(leafName)
    );
    if (!leaf) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/** Open a single-doc workspace, wait for the prose root to mount, then switch
 *  to Editing and wait for the live PM editor to mount. */
async function openDocInEditMode(
  tag: string,
  content: string,
  markers: Annotation[] = [],
  telemetry?: Telemetry,
  access?: { capability?: Capability; imageUploadAllowed?: boolean }
): Promise<void> {
  const ws = makeWs(tag);
  const docPath = "doc.md";
  const routes: RequestHandler[] = [
    http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
      const response = docReadResponse({
        content,
        markers,
        versionId: "V0",
        ...(access?.capability === undefined ? {} : { capability: access.capability }),
      });
      if (access?.imageUploadAllowed === true) {
        response.headers.set("x-dm-image-upload-allowed", "1");
      }
      return response;
    }),
    // #1461 U5.3 (spec D6): leaving Edit for Code saves first.
    http.put(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => docSaveResponse("V1")),
    ...baseRoutes(ws, [docPath]),
  ];
  await renderAndSettle(storeWith(mswFetch(...routes)), telemetry);
  await pickWorkspace(ws);
  await openDocument(docPath);
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });

  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
}

/** Absolute PM position of the start of the first text run containing `needle`. */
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
  if (found === -1) throw new Error(`findPmPos: "${needle}" not found in doc`);
  return found;
}

afterEach(() => {
  cleanup();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
});

// ---------------------------------------------------------------------------
// 1. Mount: PmEditor renders heading, list, table island, and marker chip.
// ---------------------------------------------------------------------------

/**
 * Epic #406: Code stopped being a mode segment on a markdown document. It is
 * the overflow menu's "View markdown source" row (an owner decision, settled
 * by the prototype boards), and the pressed "Source" segment appears only once
 * the reader is in it — so Read is always there to leave by.
 */
/** #1461 U5.3: Cmd/Ctrl-S. A keystroke serializes nothing any more, so a
 *  serialize failure surfaces when something asks — a save, or a switch. */
function pressSave(): void {
  act(() => {
    fireEvent.keyDown(document, { key: "s", metaKey: true, ctrlKey: true });
  });
}

function clickViewSource(): void {
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "View markdown source" }));
}

describe("STORY-007: entering edit mode mounts PmEditor over the document", () => {
  it("heading text, a list item, an editable table, and the marker chip are all present", async () => {
    await openDocInEditMode("mount1", FIXTURE_CONTENT, [createdMarker]);

    const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
    expect(pmRoot).not.toBeNull();
    expect(pmRoot.textContent ?? "").toContain("Edit Mode Fixture");
    expect(pmRoot.textContent ?? "").toContain("List item one");

    // #1172 Unit 4: the table is a real table whose cells take a caret.
    expect(pmRoot.querySelector('.pm-island[data-kind="Table"]')).toBeNull();
    expect(pmRoot.querySelector("table[data-dm-table] td")).not.toBeNull();

    const chip = pmRoot.querySelector(".dm-marker-chip");
    expect(chip).not.toBeNull();
    expect(chip!.getAttribute("data-marker-id")).toBe(MARKER_ID);
  });
});

describe("#496: image upload eligibility follows workspace-wide edit authority", () => {
  it("shows Image for a workspace-wide editor", async () => {
    await openDocInEditMode("image-workspace", FIXTURE_CONTENT, [], undefined, {
      capability: "edit",
      imageUploadAllowed: true,
    });
    expect(screen.getByRole("button", { name: "Insert image" })).toBeTruthy();
  });

  it("keeps document-only editing and text events while image controls/interception stay absent", async () => {
    await openDocInEditMode("image-document", FIXTURE_CONTENT, [], undefined, {
      capability: "edit",
    });
    expect(screen.queryByRole("button", { name: "Insert image" })).toBeNull();

    const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
    const editor = getPmEditor();
    editor.commands.insertContent(" ordinary edit");
    expect(editor.getText()).toContain("ordinary edit");

    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "blocked.png", {
      type: "image/png",
    });
    const imagePaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(imagePaste, "clipboardData", {
      value: {
        files: [image],
        items: [{ kind: "file", type: "image/png", getAsFile: () => image }],
        types: ["Files"],
        getData: () => "",
      },
    });
    expect(pmRoot.dispatchEvent(imagePaste)).toBe(true);
    expect(imagePaste.defaultPrevented).toBe(false);

    const textDrop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(textDrop, "dataTransfer", {
      value: { files: [], items: [], types: ["text/plain"], getData: () => "plain text" },
    });
    expect(pmRoot.dispatchEvent(textDrop)).toBe(true);
    expect(textDrop.defaultPrevented).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #1481: an image upload still running when the reader switches documents
// reports on the document it was started from, or not at all — never over the
// document the reader switched to, where its relative link would be wrong.
// ---------------------------------------------------------------------------

/** A settable image PUT: every upload waits until the test answers it. */
function deferredImagePuts(): {
  handler: () => Promise<Response>;
  count: () => number;
  answer: (i: number, response: Response) => void;
} {
  const pending: Array<(r: Response) => void> = [];
  return {
    handler: () => new Promise<Response>((resolve) => pending.push(resolve)),
    count: () => pending.length,
    answer: (i, response) => {
      const resolve = pending[i];
      if (!resolve) throw new Error(`no image PUT #${i}`);
      resolve(response);
    },
  };
}

function imageFile(name: string): File {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });
}

function pasteImages(target: HTMLElement, files: File[]): void {
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", {
    value: {
      files: Object.assign([...files], { item: (i: number) => files[i] ?? null }),
      items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
      types: ["Files"],
      getData: () => "",
    },
  });
  act(() => {
    target.dispatchEvent(paste);
  });
}

/** Two documents, `a.md` and `b.md`, both upload-capable; open `a.md` in Edit. */
async function openTwoDocsInEditMode(tag: string, puts: ReturnType<typeof deferredImagePuts>) {
  const ws = makeWs(tag);
  const docRoute = (path: string, content: string): RequestHandler[] => [
    http.get(`*/v1/workspaces/${ws.ws}/docs/${path}`, () => {
      const response = docReadResponse({ content, markers: [], versionId: "V0", capability: "edit" });
      response.headers.set("x-dm-image-upload-allowed", "1");
      return response;
    }),
    http.put(`*/v1/workspaces/${ws.ws}/docs/${path}`, () => docSaveResponse("V1")),
  ];
  const routes: RequestHandler[] = [
    // The image PUTs land under `images/`, next to the documents.
    http.put(`*/v1/workspaces/${ws.ws}/docs/images/:name`, puts.handler),
    ...docRoute("a.md", "# Doc A\n\nAlpha text.\n"),
    ...docRoute("b.md", "# Doc B\n\nBeta text.\n"),
    ...baseRoutes(ws, ["a.md", "b.md"]),
  ];
  await renderAndSettle(storeWith(mswFetch(...routes)));
  await pickWorkspace(ws);
  await openDocument("a.md");
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Insert image" })).toBeTruthy());
}

async function switchToDocB(): Promise<void> {
  await openDocument("b.md");
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")?.textContent ?? "").toContain("Beta text.");
  });
  // Put doc B in Editing too, so the upload status line would be on screen.
  if (screen.queryByRole("button", { name: "Insert image" }) === null) {
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  }
  await waitFor(() => expect(screen.getByRole("button", { name: "Insert image" })).toBeTruthy());
}

/** The image upload status line's progress text, or null when none shows. */
function uploadProgress(): string | null {
  return document.querySelector("[data-dm-image-upload-status] [role='status']")?.textContent ?? null;
}

/** Let any late upload settle and report. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("#1481: an upload running across a document switch never reports on the new document", () => {
  it("an upload that lands after the switch shows no message over the new document", async () => {
    const puts = deferredImagePuts();
    await openTwoDocsInEditMode("upl-switch1", puts);
    pasteImages(document.querySelector(".ProseMirror") as HTMLElement, [imageFile("one.png")]);
    await waitFor(() => expect(puts.count()).toBe(1));
    expect(uploadProgress()).toBe("Uploading image…");

    await switchToDocB();
    puts.answer(0, docSaveResponse("V-img"));
    await settle();
    // The issue's repro: "Saved the image as images/one.png … Add
    // ![one](images/one.png)" painted over b.md. Its progress is covered below.
    expect(document.querySelector("[data-dm-image-upload-error]")).toBeNull();
    expect(screen.queryByText(/Saved the image as/)).toBeNull();
    expect(document.querySelector(".ProseMirror")?.textContent ?? "").not.toContain("one");
  });

  it("the rest of a multi-image paste uploads next to the old document and reports nothing on the new one", async () => {
    const puts = deferredImagePuts();
    await openTwoDocsInEditMode("upl-switch2", puts);
    pasteImages(document.querySelector(".ProseMirror") as HTMLElement, [imageFile("one.png"), imageFile("two.png")]);
    await waitFor(() => expect(puts.count()).toBe(1));

    await switchToDocB();
    puts.answer(0, docSaveResponse("V-img1"));
    // The second file still goes up — next to a.md, where it was pasted.
    await waitFor(() => expect(puts.count()).toBe(2));
    await settle();
    expect(uploadProgress()).toBeNull();
    puts.answer(1, docSaveResponse("V-img2"));
    await settle();
    expect(document.querySelector("[data-dm-image-upload-error]")).toBeNull();
    expect(screen.queryByText(/Saved the image as/)).toBeNull();
  });

  it("an upload that fails after the switch does not report its failure over the new document", async () => {
    const puts = deferredImagePuts();
    await openTwoDocsInEditMode("upl-switch3", puts);
    pasteImages(document.querySelector(".ProseMirror") as HTMLElement, [imageFile("one.png")]);
    await waitFor(() => expect(puts.count()).toBe(1));

    await switchToDocB();
    puts.answer(0, new Response("not json", { status: 500 }));
    await settle();
    expect(document.querySelector("[data-dm-image-upload-error]")).toBeNull();
    expect(screen.queryByText(/Couldn’t upload/)).toBeNull();
  });

  it("from the Code view too: a late upload reports nothing over the new document", async () => {
    const puts = deferredImagePuts();
    await openTwoDocsInEditMode("upl-switch6", puts);
    clickViewSource();
    await waitFor(() => expect(getCmView(document).state.readOnly).toBe(false));
    pasteImages(getCmView(document).contentDOM, [imageFile("one.png"), imageFile("two.png")]);
    await waitFor(() => expect(puts.count()).toBe(1));
    expect(uploadProgress()).toBe("Uploading image…");

    await switchToDocB();
    expect(uploadProgress()).toBeNull();
    puts.answer(0, docSaveResponse("V-img1"));
    await waitFor(() => expect(puts.count()).toBe(2));
    puts.answer(1, new Response("not json", { status: 500 }));
    await settle();
    expect(document.querySelector("[data-dm-image-upload-error]")).toBeNull();
    expect(uploadProgress()).toBeNull();
  });

  it("an upload that fails on the document it was started from still reports there", async () => {
    const puts = deferredImagePuts();
    await openTwoDocsInEditMode("upl-switch4", puts);
    pasteImages(document.querySelector(".ProseMirror") as HTMLElement, [imageFile("one.png")]);
    await waitFor(() => expect(puts.count()).toBe(1));

    puts.answer(0, new Response("not json", { status: 500 }));
    const alert = await waitFor(() => {
      const el = document.querySelector("[data-dm-image-upload-error]");
      if (el === null) throw new Error("no upload error yet");
      return el;
    });
    expect(alert.textContent).toContain("Couldn’t upload “one.png”");
  });

  it("an upload started on the new document still clears and reports on it while an old one finishes", async () => {
    const puts = deferredImagePuts();
    await openTwoDocsInEditMode("upl-switch5", puts);
    pasteImages(document.querySelector(".ProseMirror") as HTMLElement, [imageFile("one.png"), imageFile("two.png")]);
    await waitFor(() => expect(puts.count()).toBe(1));

    await switchToDocB();
    pasteImages(document.querySelector(".ProseMirror") as HTMLElement, [imageFile("bee.png")]);
    await waitFor(() => expect(puts.count()).toBe(2));
    expect(uploadProgress()).toBe("Uploading image…");
    // b.md's upload fails and says so on b.md.
    puts.answer(1, new Response("not json", { status: 500 }));
    await waitFor(() => {
      expect(document.querySelector("[data-dm-image-upload-error]")?.textContent ?? "").toContain("“bee.png”");
    });
    // a.md's remaining file starting must not wipe b.md's message.
    puts.answer(0, docSaveResponse("V-img1"));
    await waitFor(() => expect(puts.count()).toBe(3));
    await settle();
    expect(document.querySelector("[data-dm-image-upload-error]")?.textContent ?? "").toContain("“bee.png”");
    expect(uploadProgress()).toBeNull();
    puts.answer(2, docSaveResponse("V-img2"));
    await settle();
    expect(document.querySelector("[data-dm-image-upload-error]")?.textContent ?? "").toContain("“bee.png”");
    expect(screen.queryByText(/Saved the image as/)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. Cross-block edit: a transaction spanning two ordinary prose paragraphs
//    merges them, and leaves the island + chip elsewhere untouched.
// ---------------------------------------------------------------------------

describe("STORY-007: cross-block prose edit leaves other blocks untouched", () => {
  it("a transaction spanning paragraphs B/C merges them; the table and marker chip elsewhere survive", async () => {
    await openDocInEditMode("cross1", FIXTURE_CONTENT, [createdMarker]);

    const editor = getPmEditor(document);
    const from = findPmPos(editor.state.doc, "alpha.");
    const to = findPmPos(editor.state.doc, "beta.");

    act(() => {
      editor.commands.insertContentAt({ from, to }, "MERGED ");
    });

    const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
    expect(pmRoot.textContent ?? "").toContain("First plain paragraph MERGED beta.");
    expect(pmRoot.textContent ?? "").not.toContain("alpha.");

    // The table elsewhere in the doc is unaffected.
    expect(pmRoot.querySelectorAll("table[data-dm-table]").length).toBe(1);
    // The marker chip (in an entirely different paragraph) is unaffected.
    const chips = pmRoot.querySelectorAll(".dm-marker-chip");
    expect(chips.length).toBe(1);
    expect(chips[0]!.getAttribute("data-marker-id")).toBe(MARKER_ID);
  });
});

// ---------------------------------------------------------------------------
// 3. Edit -> Code preservation: switching to code view flushes the PM edit
//    into the CM6 buffer.
// ---------------------------------------------------------------------------

// #1461 U5.3 (spec D6): Code entry saves first, then mounts on the saved bytes.
describe("STORY-007: edit->code flush preserves PM edits in the CM6 buffer", () => {
  it("a PM insertion survives the flush into CM6 when switching to code view", async () => {
    await openDocInEditMode("flush1", FIXTURE_CONTENT, [createdMarker]);

    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "alpha.");
    act(() => {
      editor.commands.insertContentAt(pos, "FLUSHEDTEXTMARKER ");
    });

    clickViewSource();
    await waitFor(() => expect(getCmView(document).state.readOnly).toBe(false));

    expect(getCmView(document).state.doc.toString()).toContain("FLUSHEDTEXTMARKER");
    // The live PM editor unmounted once code view took over.
    expect(document.querySelector(".ProseMirror")).toBeNull();
  });

  // Regression: prepending a brand-new top-level block flushes with a
  // normalizing "\n\n" boundary against the original first block, not a
  // byte-for-byte glue (the original bug — see pm-serialize.ts's separator
  // rule — reused the doc's leading gap, which is "" when the source begins
  // immediately with a block, destroying the boundary between them).
  it("prepending a new first block survives the flush into CM6, separated from the original content by a blank line", async () => {
    const SOURCE = "# Doc\n\nHello world.\n";
    await openDocInEditMode("flushprepend1", SOURCE);

    const editor = getPmEditor(document);
    act(() => {
      editor.commands.insertContentAt(0, {
        type: "paragraph",
        content: [{ type: "text", text: "PREPENDED" }],
      });
    });

    clickViewSource();
    await waitFor(() => expect(getCmView(document).state.readOnly).toBe(false));

    expect(getCmView(document).state.doc.toString()).toBe(`PREPENDED\n\n${SOURCE}`);
  });
});

// ---------------------------------------------------------------------------
// 4. Rapid toggle: edit -> view -> edit leaves exactly one PM root mounted.
// ---------------------------------------------------------------------------

describe("STORY-007: rapid mode toggling never double-mounts PmEditor", () => {
  it("edit -> view -> edit in quick succession leaves exactly one ProseMirror root", async () => {
    await openDocInEditMode("rapid1", "# Doc\n\nHello world.\n");

    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    await waitFor(() => {
      expect(document.querySelectorAll(".ProseMirror").length).toBe(1);
    });
    // Give any stray async mount a chance to surface before the final count.
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelectorAll(".ProseMirror").length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 5. Locked: readOnly renders a non-editable PM view.
//
// Simulating markerAdopt.editingLocked at the full-App level requires an
// in-flight (never-resolving) marker-op POST, which is disproportionate for
// what this test wants to prove (that PmEditor's readOnly prop, which
// document-view.tsx wires to `markerAdopt.editingLocked || !canModify`,
// actually locks the DOM-level view). Asserting the PmEditor `readOnly` prop
// contract directly — the honest fallback the task spec allows — instead.
// ---------------------------------------------------------------------------

describe("STORY-007: locked editing surface", () => {
  it("readOnly renders a non-editable PM view (contenteditable=false)", async () => {
    const ref = createRef<PmEditorHandle>();
    const { container } = await act(async () =>
      render(<PmEditor ref={ref} source={"Some locked text."} readOnly />)
    );

    const host = container.querySelector(".ProseMirror");
    expect(host).not.toBeNull();
    expect(host!.getAttribute("contenteditable")).toBe("false");
    expect(ref.current?.editor?.isEditable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. STORY-009: the ProseToolbar mounts alongside PmEditor in edit mode only.
// ---------------------------------------------------------------------------

describe("STORY-009: ProseToolbar renders in edit mode, absent in other modes", () => {
  it("toolbar is present with PmEditor in Editing, and gone in Viewing/Code view", async () => {
    await openDocInEditMode("toolbar1", "# Doc\n\nHello world.\n");

    expect(screen.getByRole("toolbar", { name: "Formatting" })).not.toBeNull();

    // #1460 U4: Read keeps the one PM surface, read-only — no toolbar.
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.getAttribute("contenteditable")).toBe("false");
    });
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();

    clickViewSource();
    await waitFor(() => {
      expect(getCmView(document).state.readOnly).toBe(false);
    });
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(screen.getByRole("toolbar", { name: "Formatting" })).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Defensive contract: a PM->markdown serialize failure must never propagate
// as an uncaught exception, silently diverge the CM6 buffer from what's on
// screen, or leave the user stuck with no explanation. serializeDocument is
// mocked (top of file) to throw a PmSerializeError whenever the live PM doc
// contains the magic string "TRIGGER_SERIALIZE_FAILURE" — this is otherwise
// unreachable via ordinary input (see PmSerializeError's doc comment), so the
// mock is what exercises this path at all.
// ---------------------------------------------------------------------------

describe("Defensive: PmEditor serialize failure surfaces a banner instead of silently diverging", () => {
  it("a save that hits a serialize failure shows the banner, saves nothing, and telemeters the failure", async () => {
    const { telemetry, events } = recordingTelemetry();
    await openDocInEditMode("serialize-fail1", "# Doc\n\nHello world.\n", [], telemetry);

    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "world.");
    act(() => {
      editor.commands.insertContentAt(pos, "TRIGGER_SERIALIZE_FAILURE ");
    });
    // #1461 U5.3: the keystroke itself serializes nothing — no banner yet.
    expect(document.querySelector("[data-dm-pm-serialize-failed]")).toBeNull();
    pressSave();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull();
    });
    expect(screen.getByRole("alert")).toBe(document.querySelector("[data-dm-pm-serialize-failed]"));

    // #1461 U5.5: ProseMirror is the only model here — no CodeMirror view
    // exists that the failing bytes could have reached.
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();

    // No uncaught exception reached React (the app is still interactive —
    // the live PM editor is still mounted, not torn down by an error boundary).
    expect(document.querySelector(".ProseMirror")).not.toBeNull();

    expect(events.some((e) => e.event === "web.edit.serialize_error")).toBe(true);
    const evt = events.find((e) => e.event === "web.edit.serialize_error");
    expect(evt?.tags).toMatchObject({ kind: "node", typeName: "triggerNode" });
  });

  it("switching mode while a serialize failure is live keeps the document in edit mode, with the banner shown and no content adopted", async () => {
    await openDocInEditMode("serialize-fail2", "# Doc\n\nHello world.\n");

    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "world.");
    act(() => {
      editor.commands.insertContentAt(pos, "TRIGGER_SERIALIZE_FAILURE ");
    });

    // #1461 U5.3: leaving Edit serializes first — that is what finds the
    // failure, and it refuses the switch.
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(() => {
      expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull();
    });

    // No silent mode flip: still in edit mode, PM editor still mounted, the
    // Editing button still shows pressed, Viewing does not.
    expect(document.querySelector('[data-dm-mode-indicator]')?.getAttribute("data-dm-mode-indicator")).toBe(
      "edit"
    );
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Edit" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Read" }).getAttribute("aria-pressed")).toBe("false");

    // The banner is still up — the attempted mode switch didn't clear it.
    expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull();

    // The refused switch mounted no Code view (#1461 U5.5: none exists
    // outside Code), so nothing took the failing bytes.
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();
  });

  it("mode buttons that switchMode would no-op on are disabled with an explanatory title while a serialize failure is live", async () => {
    await openDocInEditMode("serialize-fail3", "# Doc\n\nHello world.\n");

    const viewingButton = screen.getByRole("button", { name: "Read" });
    const suggestingButton = screen.getByRole("button", { name: "Suggest" });

    // Before any failure, these buttons are fully live: no disabled/title.
    expect(viewingButton.hasAttribute("disabled")).toBe(false);
    expect(suggestingButton.hasAttribute("disabled")).toBe(false);
    expect(viewingButton.getAttribute("title")).toBeNull();

    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "world.");
    act(() => {
      editor.commands.insertContentAt(pos, "TRIGGER_SERIALIZE_FAILURE ");
    });
    pressSave();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull();
    });

    for (const button of [viewingButton, suggestingButton]) {
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.hasAttribute("disabled")).toBe(true);
      expect(button.getAttribute("title")).toMatch(/last edit couldn't be saved/);
    }

    // #1461 U5.3 (S04): an edit that removes what failed clears the failure
    // at once — the next serialize succeeds — so the controls come back
    // without waiting for an autosave.
    const failing = findPmPos(editor.state.doc, "TRIGGER_SERIALIZE_FAILURE ");
    act(() => {
      editor.commands.deleteRange({ from: failing, to: failing + "TRIGGER_SERIALIZE_FAILURE ".length });
    });
    await waitFor(() => {
      expect(document.querySelector("[data-dm-pm-serialize-failed]")).toBeNull();
    });
    for (const button of [viewingButton, suggestingButton]) {
      expect(button.hasAttribute("disabled")).toBe(false);
    }
  });

  // Epic #406: the source view left the mode control for the overflow menu, so
  // the SAME failure has to reach it there — a row that still switches while
  // the serialized markdown could not be captured would discard the edit the
  // banner is standing over. Same condition, same explanation, new home.
  it("the overflow's View markdown source row is disabled with the same reason while a serialize failure is live", async () => {
    await openDocInEditMode("serialize-fail4", "# Doc\n\nHello world.\n");

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const liveRow = screen.getByRole("menuitem", { name: "View markdown source" });
    expect(liveRow.hasAttribute("disabled")).toBe(false);
    // Close it again: an open menu is dismissed by the mode/modal rules, not
    // by a PM edit, so leaving it up would just obscure the banner.
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));

    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "world.");
    act(() => {
      editor.commands.insertContentAt(pos, "TRIGGER_SERIALIZE_FAILURE ");
    });
    pressSave();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const blockedRow = screen.getByRole("menuitem", { name: "View markdown source" });
    expect(blockedRow.getAttribute("aria-disabled")).toBe("true");
    expect(blockedRow.hasAttribute("disabled")).toBe(true);
    expect(blockedRow.getAttribute("title")).toMatch(/last edit couldn't be saved/);
  });
});
