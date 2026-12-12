// @vitest-environment jsdom
//
// #1461 U5.3 (spec D6): no mode switch discards an unsaved byte.
//
// ProseMirror is the model in Read, Suggest and Edit; the hidden CodeMirror
// buffer is no longer fed from it. So a switch INTO Code saves first and mounts
// Code on the saved bytes, a switch OUT of Code saves the buffer first and
// mounts ProseMirror on the saved bytes, and a switch between the PM modes
// (one mounted editor) changes nothing the document stands for. A save that
// does not land — a 412, a network failure, a suggestion whose POST fails, a
// serialization that fails — refuses the switch and keeps the mode, the
// content and the banner that says why.
//
// The matrix: from × to × {clean, dirty} × {ok, 412, fail} (clean rows run
// once, with no PUT expected), plus explicit rows with the save still in
// flight: one crossing Code through Read, one entering Suggest (#1461 U5:
// entering Suggest over unsaved bytes saves first, like the Code boundary).

import { vi } from "vitest";

// A conditional serialize failure, scoped to a trigger string (the same
// pattern as document-view-edit-mode.test.tsx): every other row exercises the
// real serializer.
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
        throw new PmSerializeError("node", "triggerNode", "simulated serialize failure for test");
      }
      return original.serializeDocument(parse, currentDoc);
    },
  };
});

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { scanPendingRegions } from "../src/editor/pm/pm-suggest-regions";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  docSaveResponse,
  markerAddResponse,
  staleResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView, tryGetCmView } from "./cm-test-utils";
import { getDocString, getPmEditor, pmTypeText } from "./pm-test-utils";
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

type Mode = "view" | "suggest" | "edit" | "code";
type SaveOutcome = "ok" | "412" | "fail";

const MODES: readonly Mode[] = ["view", "suggest", "edit", "code"];
const SEGMENT: Record<Mode, string> = { view: "Read", suggest: "Suggest", edit: "Edit", code: "Source" };
const DOC_PATH = "doc.md";
const ORIGINAL = "# Matrix\n\nFirst paragraph alpha.\n\nSecond paragraph beta.\n";
/** What the host holds once a pending suggestion's POST lands. */
const ADOPTED = "# Matrix\n\nFirst paragraph alpha.\n\nSecond paragraph beta.\n\nAdopted.\n";
const STALE_TEXT = "This document changed since you loaded it";
const UNREACHABLE_TEXT = "Can't reach DraftMesh right now.";

let wsCounter = 0;

interface Host {
  /** Every PUT attempted (including the ones answered 412 or rejected). */
  putAttempts: () => number;
  /** The `content` of every PUT the host accepted (200). */
  savedBodies: () => string[];
  markerPosts: () => number;
  /** Hold the next PUT until `release()` (the explicit in-flight rows). */
  holdNextPut: () => { release: () => void };
}

/** Open a single-document workspace in a full App, the PUT and the markers
 *  POST both answering `outcome`. */
async function openDoc(outcome: SaveOutcome, content: string = ORIGINAL): Promise<Host> {
  wsCounter += 1;
  const ws = wsSummary({
    ws: `01WSMATRIX${String(wsCounter).padStart(16, "0")}`,
    path: `/Users/matrix/m${wsCounter}`,
  });
  const disk = { content, versionId: "V0" };
  let putAttempts = 0;
  let versionSeq = 0;
  const savedBodies: string[] = [];
  let markerPosts = 0;
  let hold: Promise<void> | null = null;
  const base = mswFetch(
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () =>
      docsPageResponse([{ path: DOC_PATH, byteSize: 1024, modifiedAt: "2026-07-05T10:00:00.000Z" }], null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse())
  );
  const docUrl = `/v1/workspaces/${ws.ws}/docs/${DOC_PATH}`;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : null;
    const method = (req?.method ?? init?.method ?? "GET").toUpperCase();
    const url = new URL(req ? req.url : String(input));
    if (url.pathname === docUrl && method === "GET") {
      return docReadResponse({ content: disk.content, markers: [], versionId: disk.versionId });
    }
    if (url.pathname === docUrl && method === "PUT") {
      putAttempts += 1;
      const raw = req ? await req.clone().text() : (init?.body as string);
      const body = JSON.parse(raw) as { content: string; baseVersionId?: string };
      if (hold !== null) {
        const gate = hold;
        hold = null;
        await gate;
      }
      if (outcome === "412") return staleResponse();
      if (outcome === "fail") throw new TypeError("Failed to fetch");
      // Like the real host: a save against a base that is not the tip is a
      // 412, so a switch that saved against a stale base would be refused.
      if (body.baseVersionId !== disk.versionId) return staleResponse();
      versionSeq += 1;
      disk.content = body.content;
      disk.versionId = `V${versionSeq}`;
      savedBodies.push(body.content);
      return docSaveResponse(disk.versionId);
    }
    if (url.pathname === `${docUrl}/markers` && method === "POST") {
      markerPosts += 1;
      const raw = req ? await req.clone().text() : (init?.body as string);
      const body = JSON.parse(raw) as { baseVersionId?: string };
      if (outcome === "412") return staleResponse();
      if (outcome === "fail") throw new TypeError("Failed to fetch");
      if (body.baseVersionId !== undefined && body.baseVersionId !== disk.versionId) return staleResponse();
      disk.content = ADOPTED;
      disk.versionId = "V-S1";
      return markerAddResponse(
        {
          type: "suggestion",
          id: "s-matrix-1",
          author: "you",
          status: "open",
          replies: [],
          anchor: "alpha.",
          spliceByteOffset: ORIGINAL.indexOf("alpha."),
          payload: { op: "insert", replacement: "ZZ" },
        },
        "V-S1"
      );
    }
    return base(input, init);
  }) as typeof fetch;

  const store: ConnectionStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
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
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(DOC_PATH));
    if (!leaf) throw new Error("no doc leaf");
    fireEvent.click(leaf);
  });
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
  return {
    putAttempts: () => putAttempts,
    savedBodies: () => savedBodies,
    markerPosts: () => markerPosts,
    holdNextPut: () => {
      let release: () => void = () => {};
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { release };
    },
  };
}

function modeIndicator(): string | null {
  return document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator") ?? null;
}

/** Ask for `mode` through the header: the segment, or — for Code from a PM
 *  mode, where the Source segment is not drawn — the overflow's "View markdown
 *  source". Does not wait: a D6 switch settles asynchronously. */
function requestMode(mode: Mode): void {
  const group = screen.getByRole("group", { name: "Document mode" });
  const segment = within(group).queryByRole("button", { name: SEGMENT[mode] });
  if (segment !== null) {
    fireEvent.click(segment);
    return;
  }
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "View markdown source" }));
}

async function enterMode(mode: Mode): Promise<void> {
  if (mode === "view") return;
  requestMode(mode);
  await waitFor(() => expect(modeIndicator()).toBe(mode));
  if (mode === "code") await waitFor(() => expect(tryGetCmView()).not.toBeNull());
  if (mode === "edit") await waitFor(() => expect(getPmEditor().isEditable).toBe(true));
  if (mode === "suggest") await waitFor(() => expect(getPmEditor().isEditable).toBe(true));
}

/** Let fetches, store transitions and effects settle (real timers). */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

function pendingRegionCount(): number {
  return scanPendingRegions(getPmEditor().state.doc).length;
}

function bannerShown(text: string): boolean {
  return (document.body.textContent ?? "").includes(text);
}

/**
 * Make the document dirty in `from`, the way a person would get there, and
 * return the bytes the person's document now stands for (the "unsaved bytes").
 * Suggest's dirt is a pending region: proposals, not bytes — the document
 * still stands for ORIGINAL.
 */
async function makeDirty(from: Mode, host: Host): Promise<string> {
  if (from === "edit") {
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "alpha." } });
    return getDocString();
  }
  if (from === "view" ) {
    // An Edit stretch, then Read: a PM → PM switch, which starts a save of it
    // (answered per the row's outcome) without waiting on it.
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "alpha." } });
    const unsaved = getDocString();
    requestMode("view");
    expect(modeIndicator()).toBe("view");
    await waitFor(() => expect(host.putAttempts()).toBe(1));
    await settle();
    return unsaved;
  }
  if (from === "suggest") {
    await enterMode("suggest");
    pmTypeText("ZZ", { at: { after: "alpha." } });
    expect(pendingRegionCount()).toBeGreaterThan(0);
    return ORIGINAL;
  }
  await enterMode("code");
  const view = getCmView();
  act(() => {
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\nCoded line.\n" } });
  });
  return view.state.doc.toString();
}

afterEach(() => {
  cleanup();
});

const crossesCode = (from: Mode, to: Mode): boolean => (from === "code") !== (to === "code");

const PAIRS: Array<[Mode, Mode]> = MODES.flatMap((from) =>
  MODES.filter((to) => to !== from).map((to): [Mode, Mode] => [from, to])
);

const cmHost = (): Element | null => document.querySelector('[data-testid="cm-host"]');
const pmHost = (): Element | null => document.querySelector('[data-testid="pm-host"]');

describe("#1461 U5.5: one model — CodeMirror is mounted only in Code", () => {
  it.each(["view", "suggest", "edit"] as const)("%s mounts ProseMirror and no CodeMirror view", async (mode) => {
    await openDoc("ok");
    await enterMode(mode);
    expect(pmHost()).not.toBeNull();
    expect(cmHost()).toBeNull();
    expect(tryGetCmView()).toBeNull();
  });

  it("Code mounts CodeMirror on the saved bytes, and leaving it unmounts it again", async () => {
    const host = await openDoc("ok");
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "alpha." } });
    const unsaved = getDocString();
    expect(cmHost()).toBeNull();

    requestMode("code");
    await waitFor(() => expect(modeIndicator()).toBe("code"));
    await waitFor(() => expect(tryGetCmView()).not.toBeNull());
    expect(pmHost()).toBeNull();
    const saved = host.savedBodies();
    expect(saved[saved.length - 1]).toBe(unsaved);
    expect(getCmView().state.doc.toString()).toBe(unsaved);

    requestMode("view");
    await waitFor(() => expect(modeIndicator()).toBe("view"));
    await waitFor(() => expect(pmHost()).not.toBeNull());
    expect(cmHost()).toBeNull();
    expect(getDocString()).toBe(unsaved);
  });
});

describe("#1461 U5.3 D6: a clean switch is immediate and saves nothing", () => {
  it.each(PAIRS)("%s → %s", async (from, to) => {
    const host = await openDoc("ok");
    await enterMode(from);
    requestMode(to);
    await waitFor(() => expect(modeIndicator()).toBe(to));
    if (to === "code") await waitFor(() => expect(tryGetCmView()).not.toBeNull());
    else await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    await settle();
    expect(host.putAttempts()).toBe(0);
    expect(getDocString()).toBe(ORIGINAL);
  });
});

const DIRTY_ROWS: Array<[Mode, Mode, SaveOutcome]> = PAIRS.flatMap(([from, to]) =>
  (["ok", "412", "fail"] as const).map((save): [Mode, Mode, SaveOutcome] => [from, to, save])
);

describe("#1461 U5.3 D6: a dirty switch never discards an unsaved byte", () => {
  it.each(DIRTY_ROWS)("%s → %s, save %s", async (from, to, save) => {
    const host = await openDoc(save);
    const unsaved = await makeDirty(from, host);

    requestMode(to);

    if (from === "suggest") {
      if (to !== "code") {
        // Between the PM modes: always switches. Leaving Suggest posts the
        // pending region as a suggestion and strips its marks — the
        // proposal is never typed into the document's bytes.
        expect(modeIndicator()).toBe(to);
        expect(getDocString()).not.toContain("ZZ");
        await settle();
        expect(host.putAttempts()).toBe(0);
        return;
      }
      await waitFor(() => expect(host.markerPosts()).toBeGreaterThan(0));
      if (save === "ok") {
        // The suggestion landed (its canonical bytes adopted), and Code
        // mounts on those saved bytes.
        await waitFor(() => expect(modeIndicator()).toBe("code"));
        await waitFor(() => expect(getDocString()).toBe(ADOPTED));
        // The switch may re-save what it just adopted (the read store can
        // land before the saved bytes advance); whatever it saves is exactly
        // those bytes, against their version.
        expect(host.savedBodies().every((body) => body === ADOPTED)).toBe(true);
        return;
      }
      // A pending suggestion whose POST failed keeps Suggest, with the marks.
      await settle();
      await settle();
      expect(modeIndicator()).toBe("suggest");
      expect(pendingRegionCount()).toBeGreaterThan(0);
      expect(getDocString()).toBe(ORIGINAL);
      return;
    }

    if (to === "suggest") {
      // #1461 U5: Suggest posts its proposals as marker ops on the host's
      // bytes, so entering it over unsaved bytes (an Edit stretch, or a Read
      // left over one whose save failed) saves first, like the Code boundary.
      // A save that lands switches on the saved bytes; one that does not
      // refuses — same mode, same bytes, the banner, nothing posted. (From
      // Read with the save "ok" the stretch is already saved: a clean switch.)
      if (save === "ok") {
        await waitFor(() => expect(modeIndicator()).toBe("suggest"));
        const saved = host.savedBodies();
        expect(saved[saved.length - 1]).toBe(unsaved);
        expect(getDocString()).toBe(unsaved);
        return;
      }
      await waitFor(() => expect(bannerShown(save === "412" ? STALE_TEXT : UNREACHABLE_TEXT)).toBe(true));
      await settle();
      expect(modeIndicator()).toBe(from);
      expect(getDocString()).toBe(unsaved);
      expect(host.savedBodies()).toHaveLength(0);
      expect(host.markerPosts()).toBe(0);
      return;
    }

    if (!crossesCode(from, to)) {
      // Between the PM modes otherwise: always switches, and the document
      // still stands for the unsaved bytes.
      expect(modeIndicator()).toBe(to);
      expect(getDocString()).toBe(unsaved);
      return;
    }

    if (save === "ok") {
      await waitFor(() => expect(modeIndicator()).toBe(to));
      if (to === "code") await waitFor(() => expect(tryGetCmView()).not.toBeNull());
      else await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
      // The save carried the person's bytes, and the new surface stands on
      // exactly those saved bytes.
      const saved = host.savedBodies();
      expect(saved[saved.length - 1]).toBe(unsaved);
      expect(getDocString()).toBe(unsaved);
      return;
    }

    // 412 or a network failure: refused. Same mode, same bytes, and the
    // banner that says why.
    await waitFor(() => expect(bannerShown(save === "412" ? STALE_TEXT : UNREACHABLE_TEXT)).toBe(true));
    await settle();
    expect(modeIndicator()).toBe(from);
    expect(getDocString()).toBe(unsaved);
    expect(host.savedBodies()).toHaveLength(0);
  });
});

describe("#1461 U5.3 D6: refusals that are not a save", () => {
  it("a serialize failure refuses Edit → Code with the banner, saving nothing", async () => {
    const host = await openDoc("ok");
    await enterMode("edit");
    pmTypeText(" TRIGGER_SERIALIZE_FAILURE", { at: { after: "alpha." } });
    requestMode("code");
    await waitFor(() => expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull());
    await settle();
    expect(modeIndicator()).toBe("edit");
    expect(getPmEditor().state.doc.textContent).toContain("TRIGGER_SERIALIZE_FAILURE");
    expect(host.putAttempts()).toBe(0);
  });
});

describe("#1461 U5.3 D6: crossing Code through a second PM mode, the save in flight", () => {
  it.each([["view"]] as Array<[Mode]>)(
    "Edit dirty → %s → Code: the bytes reach the PUT and the Code view",
    async (via) => {
      const host = await openDoc("ok");
      await enterMode("edit");
      pmTypeText(" EDITED", { at: { after: "alpha." } });
      const unsaved = getDocString();

      // The PM → PM switch starts the save; the host holds it.
      const held = host.holdNextPut();
      requestMode(via);
      expect(modeIndicator()).toBe(via);
      await waitFor(() => expect(host.putAttempts()).toBe(1));

      // Code waits on that save: still in `via`, the mode controls locked.
      requestMode("code");
      await settle();
      expect(modeIndicator()).toBe(via);
      expect(screen.getByRole("button", { name: "Edit" }).hasAttribute("disabled")).toBe(true);

      await act(async () => {
        held.release();
      });
      await waitFor(() => expect(modeIndicator()).toBe("code"));
      await waitFor(() => expect(tryGetCmView()).not.toBeNull());
      expect(getCmView().state.doc.toString()).toBe(unsaved);
      const saved = host.savedBodies();
      expect(saved[saved.length - 1]).toBe(unsaved);
      expect(screen.getByRole("button", { name: "Edit" }).hasAttribute("disabled")).toBe(false);
    }
  );
});

describe("#1461 U5: entering Suggest waits on the save in flight", () => {
  it("Edit dirty → Suggest (PUT held): stays in Edit, locked; the save lands, then Suggest on the saved bytes, and Code saves nothing more", async () => {
    const host = await openDoc("ok");
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "alpha." } });
    const unsaved = getDocString();

    const held = host.holdNextPut();
    requestMode("suggest");
    await settle();
    expect(modeIndicator()).toBe("edit");
    expect(screen.getByRole("button", { name: "Read" }).hasAttribute("disabled")).toBe(true);

    await act(async () => {
      held.release();
    });
    await waitFor(() => expect(modeIndicator()).toBe("suggest"));
    expect(host.savedBodies()).toEqual([unsaved]);
    expect(getDocString()).toBe(unsaved);
    expect(screen.getByRole("button", { name: "Read" }).hasAttribute("disabled")).toBe(false);

    requestMode("code");
    await waitFor(() => expect(modeIndicator()).toBe("code"));
    await waitFor(() => expect(tryGetCmView()).not.toBeNull());
    expect(getCmView().state.doc.toString()).toBe(unsaved);
    expect(host.putAttempts()).toBe(1);
  });
});

describe("#1479: a switch over the save in flight waits on it, and PUTs nothing more", () => {
  // The in-flight save already carries the bytes the switch needs saved, so
  // the switch reuses it: one PUT, one version — never a second identical PUT.
  it.each([["code"], ["suggest"]] as Array<[Mode]>)(
    "Edit dirty → Read (PUT held) → %s: one PUT of the person's bytes",
    async (to) => {
      const host = await openDoc("ok");
      await enterMode("edit");
      pmTypeText(" EDITED", { at: { after: "alpha." } });
      const unsaved = getDocString();

      const held = host.holdNextPut();
      requestMode("view");
      expect(modeIndicator()).toBe("view");
      await waitFor(() => expect(host.putAttempts()).toBe(1));

      requestMode(to);
      await settle();
      expect(modeIndicator()).toBe("view");

      await act(async () => {
        held.release();
      });
      await waitFor(() => expect(modeIndicator()).toBe(to));
      await settle();
      expect(host.putAttempts()).toBe(1);
      expect(host.savedBodies()).toEqual([unsaved]);
      expect(getDocString()).toBe(unsaved);
    }
  );

  it("Edit dirty, Cmd-S (PUT held) → Code: one PUT, and Code mounts on those bytes", async () => {
    const host = await openDoc("ok");
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "alpha." } });
    const unsaved = getDocString();

    const held = host.holdNextPut();
    fireEvent.keyDown(document, { key: "s", metaKey: true });
    await waitFor(() => expect(host.putAttempts()).toBe(1));

    requestMode("code");
    await settle();
    expect(modeIndicator()).toBe("edit");

    await act(async () => {
      held.release();
    });
    await waitFor(() => expect(modeIndicator()).toBe("code"));
    await waitFor(() => expect(tryGetCmView()).not.toBeNull());
    await settle();
    expect(host.putAttempts()).toBe(1);
    expect(host.savedBodies()).toEqual([unsaved]);
    expect(getCmView().state.doc.toString()).toBe(unsaved);
  });
});

describe("#1461 U5.3 D6 (S40): an island's Edit in code view saves first, then places the caret", () => {
  it("Edit dirty → the island's button → Code on the saved bytes, the caret at the island", async () => {
    const island = '<div class="matrix">raw html block</div>\n';
    const host = await openDoc("ok", `${ORIGINAL}\n${island}`);
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "alpha." } });
    const unsaved = getDocString();

    const button = document.querySelector<HTMLButtonElement>(".pm-island button");
    expect(button?.textContent).toBe("Edit in code view");
    act(() => {
      fireEvent.click(button!);
    });

    await waitFor(() => expect(modeIndicator()).toBe("code"));
    await waitFor(() => expect(tryGetCmView()).not.toBeNull());
    const saved = host.savedBodies();
    expect(saved[saved.length - 1]).toBe(unsaved);
    const view = getCmView();
    expect(view.state.doc.toString()).toBe(unsaved);
    await waitFor(() => expect(getCmView().state.selection.main.head).toBe(unsaved.indexOf("<div")));
  });
});

// #1486: a switch across the Code boundary saves first, and once that save has
// landed the header's save-status word settles to "Saved" — never a lingering
// "Edited" over bytes the host already holds. The case that reproduced it: a
// document whose last block is a list or a quote. ProseMirror mounts on the
// saved bytes, and the first transaction after the mount (the focused-anchor
// sync, or the person's first click) gets TrailingNode's empty paragraph
// appended — a normalization, not an edit, that used to fire `onEdited` and
// leave the surface dirty until the next autosave (a minute after a save)
// found nothing to save. One PUT per switch: #1479's duplicate is not it.
describe("#1486: after a Code-boundary switch's save lands, the header reads Saved", () => {
  const LIST_TAIL = "# Tail\n\nIntro paragraph.\n\n- one\n- two\n";
  const QUOTE_TAIL = "# Tail\n\nIntro paragraph.\n\n> quoted line\n";
  const saveWords = (): string[] =>
    screen.getAllByRole("status").map((s) => s.textContent ?? "").filter((t) => /^(Edited|Saved|Saving…)$/.test(t));

  /** The person's first click in the editor: a selection-only transaction. */
  function clickIntoEditor(): void {
    act(() => {
      getPmEditor().commands.setTextSelection(2);
    });
  }

  function codeEdit(insert: string): string {
    const view = getCmView();
    act(() => {
      view.dispatch({ changes: { from: 0, insert } });
    });
    return view.state.doc.toString();
  }

  async function backToEdit(): Promise<void> {
    requestMode("edit");
    await waitFor(() => expect(modeIndicator()).toBe("edit"));
    await waitFor(() => expect(getPmEditor().isEditable).toBe(true));
    await settle();
  }

  it("dirty Edit → Code: the save lands and the header settles to Saved", async () => {
    const host = await openDoc("ok", LIST_TAIL);
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "Intro paragraph." } });
    const unsaved = getDocString();
    requestMode("code");
    await waitFor(() => expect(modeIndicator()).toBe("code"));
    await waitFor(() => expect(tryGetCmView()).not.toBeNull());
    await settle();
    expect(host.savedBodies()).toEqual([unsaved]);
    expect(saveWords()).toEqual(["Saved"]);
  });

  it.each([
    ["a list", LIST_TAIL],
    ["a quote", QUOTE_TAIL],
  ])("dirty Code → Edit on a document ending in %s: Saved after the switch and after a first click", async (_tail, content) => {
    const host = await openDoc("ok", content);
    await enterMode("code");
    const unsaved = codeEdit("Top line.\n\n");
    await backToEdit();
    expect(host.savedBodies()).toEqual([unsaved]);
    expect(getDocString()).toBe(unsaved);
    expect(saveWords()).toEqual(["Saved"]);
    clickIntoEditor();
    await settle();
    expect(saveWords()).toEqual(["Saved"]);
    expect(host.putAttempts()).toBe(1);
    // A real keystroke still marks the surface dirty.
    pmTypeText("!", { at: { after: "Top line." } });
    expect(saveWords()).toEqual(["Edited"]);
  });

  it("Edit, type → Code, change a line → Edit (the reported round trip): every save lands and the header reads Saved", async () => {
    const host = await openDoc("ok", LIST_TAIL);
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "Intro paragraph." } });
    requestMode("code");
    await waitFor(() => expect(modeIndicator()).toBe("code"));
    await waitFor(() => expect(tryGetCmView()).not.toBeNull());
    await settle();
    const unsaved = codeEdit("Coded line.\n\n");
    await backToEdit();
    expect(host.savedBodies()).toHaveLength(2);
    expect(host.savedBodies()[1]).toBe(unsaved);
    expect(getDocString()).toBe(unsaved);
    expect(saveWords()).toEqual(["Saved"]);
    clickIntoEditor();
    await settle();
    expect(saveWords()).toEqual(["Saved"]);
    expect(host.putAttempts()).toBe(2);
  });
});
