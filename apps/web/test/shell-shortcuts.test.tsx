// @vitest-environment jsdom
//
// The shell's keyboard door (epic #406), at two levels:
//
//  - `dispatchShellShortcut` directly, for the DOCUMENT's registered verbs.
//    The seam under test there is SELECTION — which registered command a chord
//    picks, and when none of them may run — not key parsing, which
//    document-commands.test.ts owns.
//  - <App>, for the two shortcuts the SHELL owns outright (⌘N, ⌘⇧O), for the
//    rule that another modal takes the keyboard away from all of them, and
//    (since DocumentView's header now really does publish through
//    `onRegisterCommands`) for a registered document verb driven end to end.
//    Those are only meaningful against the real dialog tree.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore } from "../src/connection/connection-store";
import { dispatchShellShortcut, SHELL_SHORTCUTS } from "../src/ui/shell-shortcuts";
import type { DocumentCommandRegistration } from "../src/ui/document-commands";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docReadResponse,
  docsPageResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

const WS = "01WSSHORTCUT000000000000K";

// ---------------------------------------------------------------------------
// The dispatch itself
// ---------------------------------------------------------------------------

function chord(over: Partial<{ key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }>): {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
} {
  return { key: "a", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...over };
}

function registration(commands: DocumentCommandRegistration["commands"]): DocumentCommandRegistration {
  return { ws: WS, path: "requirements/personas.md", title: "Personas", commands };
}

describe("dispatchShellShortcut", () => {
  it("runs the registered view-source command on Mod+Shift+M", () => {
    const viewSource = vi.fn();
    const modeView = vi.fn();
    const reg = registration([
      { id: "mode-view", label: "Reading", shortcut: "Mod+1", run: modeView },
      { id: "view-source", label: "View markdown source", shortcut: "Mod+Shift+M", run: viewSource },
    ]);

    const ran = dispatchShellShortcut(
      chord({ key: "M", metaKey: true, shiftKey: true }),
      { registration: reg, handlers: {}, blocked: false },
      true
    );

    expect(ran).toBe(true);
    expect(viewSource).toHaveBeenCalledTimes(1);
    expect(modeView).not.toHaveBeenCalled();
  });

  it("runs mode-view on Mod+1 and does not confuse it with Mod+Shift+1", () => {
    const modeView = vi.fn();
    const reg = registration([{ id: "mode-view", label: "Reading", shortcut: "Mod+1", run: modeView }]);

    expect(
      dispatchShellShortcut(chord({ key: "1", metaKey: true }), { registration: reg, handlers: {}, blocked: false }, true)
    ).toBe(true);
    expect(modeView).toHaveBeenCalledTimes(1);

    expect(
      dispatchShellShortcut(
        chord({ key: "1", metaKey: true, shiftKey: true }),
        { registration: reg, handlers: {}, blocked: false },
        true
      )
    ).toBe(false);
    expect(modeView).toHaveBeenCalledTimes(1);
  });

  it("runs nothing when no document has registered — the chord is simply not ours", () => {
    const newDocument = vi.fn();
    const ran = dispatchShellShortcut(
      chord({ key: "M", metaKey: true, shiftKey: true }),
      { registration: null, handlers: { newDocument }, blocked: false },
      true
    );
    expect(ran).toBe(false);
    expect(newDocument).not.toHaveBeenCalled();
  });

  it("skips a registered command that carries no key", () => {
    const run = vi.fn();
    const reg = registration([{ id: "export-pdf", label: "Export as PDF", run }]);
    expect(
      dispatchShellShortcut(chord({ key: "p", metaKey: true }), { registration: reg, handlers: {}, blocked: false }, true)
    ).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("runs the shell's own two", () => {
    const newDocument = vi.fn();
    const switchWorkspace = vi.fn();
    const ctx = { registration: null, handlers: { newDocument, switchWorkspace }, blocked: false };

    expect(dispatchShellShortcut(chord({ key: "n", metaKey: true }), ctx, true)).toBe(true);
    expect(newDocument).toHaveBeenCalledTimes(1);

    expect(dispatchShellShortcut(chord({ key: "O", metaKey: true, shiftKey: true }), ctx, true)).toBe(true);
    expect(switchWorkspace).toHaveBeenCalledTimes(1);
  });

  it("leaves a key alone when the shell has no handler for it", () => {
    // No workspace to create a document in: ⌘N keeps the browser's own
    // meaning rather than being swallowed by a no-op.
    expect(
      dispatchShellShortcut(chord({ key: "n", metaKey: true }), { registration: null, handlers: {}, blocked: false }, true)
    ).toBe(false);
  });

  it("suppresses everything while another modal owns the keyboard", () => {
    const run = vi.fn();
    const newDocument = vi.fn();
    const reg = registration([{ id: "view-source", label: "View markdown source", shortcut: "Mod+Shift+M", run }]);
    const blocked = { registration: reg, handlers: { newDocument }, blocked: true };

    expect(dispatchShellShortcut(chord({ key: "M", metaKey: true, shiftKey: true }), blocked, true)).toBe(false);
    expect(dispatchShellShortcut(chord({ key: "n", metaKey: true }), blocked, true)).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(newDocument).not.toHaveBeenCalled();
  });

  it("never answers to plain typing", () => {
    const newDocument = vi.fn();
    const run = vi.fn();
    const reg = registration([{ id: "mode-view", label: "Reading", shortcut: "Mod+1", run }]);
    const ctx = { registration: reg, handlers: { newDocument }, blocked: false };

    for (const key of ["n", "1", "M", "o"]) {
      expect(dispatchShellShortcut(chord({ key }), ctx, true)).toBe(false);
    }
    expect(run).not.toHaveBeenCalled();
    expect(newDocument).not.toHaveBeenCalled();
  });

  it("means Ctrl, not ⌘, off a Mac", () => {
    const newDocument = vi.fn();
    const ctx = { registration: null, handlers: { newDocument }, blocked: false };
    expect(dispatchShellShortcut(chord({ key: "n", metaKey: true }), ctx, false)).toBe(false);
    expect(dispatchShellShortcut(chord({ key: "n", ctrlKey: true }), ctx, false)).toBe(true);
    expect(newDocument).toHaveBeenCalledTimes(1);
  });

  it("declares the two shell keys in the shared Mod+ notation", () => {
    expect(SHELL_SHORTCUTS["new-document"]).toBe("Mod+N");
    expect(SHELL_SHORTCUTS["switch-workspace"]).toBe("Mod+Shift+O");
  });

  // Issue #883 Part B / AC 11: the trail keys.
  it("declares the trail keys as Alt+Arrow", () => {
    expect(SHELL_SHORTCUTS["nav-back"]).toBe("Alt+ArrowLeft");
    expect(SHELL_SHORTCUTS["nav-forward"]).toBe("Alt+ArrowRight");
  });

  it("runs navBack on Alt+ArrowLeft and navForward on Alt+ArrowRight", () => {
    const navBack = vi.fn();
    const navForward = vi.fn();
    const ctx = { registration: null, handlers: { navBack, navForward }, blocked: false, editableFocused: false };
    expect(dispatchShellShortcut(chord({ key: "ArrowLeft", altKey: true }), ctx, true)).toBe(true);
    expect(navBack).toHaveBeenCalledTimes(1);
    expect(navForward).not.toHaveBeenCalled();
    expect(dispatchShellShortcut(chord({ key: "ArrowRight", altKey: true }), ctx, false)).toBe(true);
    expect(navForward).toHaveBeenCalledTimes(1);
  });

  it("leaves Alt+Arrow to the browser when no handler is present (stack cannot move)", () => {
    const ctx = { registration: null, handlers: {}, blocked: false, editableFocused: false };
    expect(dispatchShellShortcut(chord({ key: "ArrowLeft", altKey: true }), ctx, true)).toBe(false);
    expect(dispatchShellShortcut(chord({ key: "ArrowRight", altKey: true }), ctx, true)).toBe(false);
  });

  it("leaves Alt+Arrow to a focused editable (word movement)", () => {
    const navBack = vi.fn();
    const ctx = { registration: null, handlers: { navBack }, blocked: false, editableFocused: true };
    expect(dispatchShellShortcut(chord({ key: "ArrowLeft", altKey: true }), ctx, true)).toBe(false);
    expect(navBack).not.toHaveBeenCalled();
  });

  it("does not take a bare Arrow, an Alt+Shift+Arrow, a Mod+Alt+Arrow, or a blocked shell", () => {
    const navBack = vi.fn();
    const ctx = { registration: null, handlers: { navBack }, blocked: false };
    expect(dispatchShellShortcut(chord({ key: "ArrowLeft" }), ctx, true)).toBe(false);
    expect(dispatchShellShortcut(chord({ key: "ArrowLeft", altKey: true, shiftKey: true }), ctx, true)).toBe(false);
    expect(dispatchShellShortcut(chord({ key: "ArrowLeft", altKey: true, metaKey: true }), ctx, true)).toBe(false);
    expect(
      dispatchShellShortcut(chord({ key: "ArrowLeft", altKey: true }), { ...ctx, blocked: true }, true)
    ).toBe(false);
    expect(navBack).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The shell's own two, against the real dialog tree
//
// The chords below press CTRL, not ⌘: `Mod` resolves through
// document-commands.ts's platform sniff, and jsdom's navigator reports neither
// a Mac platform nor a Mac user agent — so in here `Mod` IS Ctrl, exactly as
// it is in a browser on Windows or Linux. Pressing ⌘ instead would assert
// nothing (and pass for the wrong reason if the sniff ever flipped).
// ---------------------------------------------------------------------------

const DOC_PATH = "requirements/personas.md";
const DOC_CONTENT = "# Personas\n\nMaya reads on the train.\n";

function routes(): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${WS}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: DOC_CONTENT, versionId: "V1" })
    ),
    http.get(`*/v1/workspaces/${WS}/docs`, () =>
      docsPageResponse([{ path: DOC_PATH, byteSize: 10 }], null)
    ),
    // The palette's "Waiting on you" sweep — declared so it answers an empty
    // list rather than falling into the workspace listing's handler.
    http.get(`*/v1/workspaces/${WS}/markers`, ({ request }) =>
      new URL(request.url).searchParams.get("status") === "open"
        ? new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        : undefined
    ),
    http.get(
      `*/v1/workspaces/${WS}/state`,
      () =>
        new Response(JSON.stringify({ state: "local_only", syncEnabled: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    ),
    http.get("*/v1/workspaces", () =>
      workspacesResponse([wsSummary({ ws: WS, path: "/Users/maya/hdr" })])
    ),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

/** Boot with WS already selected — `?openWs=` is the shell's own auto-open.
 *  With `doc`, the document opens too, which is what publishes the header's
 *  registered commands (⌘⇧M and friends) to the shell. */
async function renderShell(doc?: string): Promise<void> {
  window.history.pushState(
    null,
    "",
    doc === undefined ? `/?openWs=${WS}` : `/?openWs=${WS}&doc=${encodeURIComponent(doc)}`
  );
  const store = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: mswFetch(...routes()),
  });
  render(<App store={store} discovery={stubProvider({ port: 4545, token: TOKEN })} />);
  await act(async () => {
    await store.connect();
  });
}

afterEach(() => {
  cleanup();
  window.history.pushState(null, "", "/");
});

describe("shell keyboard shortcuts", () => {
  it("opens the New-document dialog on Mod+N", async () => {
    await renderShell();
    expect(screen.queryByTestId("new-document-dialog")).toBeNull();

    await act(async () => {
      fireEvent.keyDown(document, { key: "n", ctrlKey: true });
    });

    expect(await screen.findByTestId("new-document-dialog")).toBeTruthy();
  });

  it("opens the workspace picker on Mod+Shift+O", async () => {
    await renderShell();

    await act(async () => {
      fireEvent.keyDown(document, { key: "O", ctrlKey: true, shiftKey: true });
    });

    expect(await screen.findByRole("dialog", { name: /workspace/i })).toBeTruthy();
    expect(screen.getByTestId("header-workspace-trigger").getAttribute("aria-expanded")).toBe("true");
  });

  it("closes the workspace picker on Escape after a non-control click and restores its trigger (#684)", async () => {
    await renderShell();
    const opener = await screen.findByTestId("header-workspace-trigger");
    opener.focus();
    fireEvent.click(opener);

    const dialog = await screen.findByRole("dialog", { name: "Switch workspace" });
    await waitFor(() => {
      expect(document.activeElement).toBe(
        within(dialog).getByRole("textbox", { name: "Find a workspace" })
      );
    });

    // Any section heading is a non-control target. Opening the workspace
    // records it as recently opened, so its one workspace is listed under
    // "Recent" wherever storage works (#1045), not under "All workspaces · 1".
    const heading = within(dialog).getAllByText(/^(Recent|All workspaces · \d+)$/)[0]!;
    fireEvent.mouseDown(heading);
    fireEvent.click(heading);
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    // Shift+Tab off the dialog itself wraps to its LAST control. On the
    // hosted switcher in this harness (no create door for a signed-out
    // session) that is the one workspace row.
    expect(document.activeElement).toBe(within(dialog).getByTitle("/Users/maya/hdr"));

    // Chromium put focus on <body> for the reported click. Exercise that
    // state directly too, so Escape is owned by the open popover rather than
    // depending on a focused descendant to bubble the key event.
    dialog.focus();
    dialog.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Switch workspace" })).toBeNull();
      expect(document.activeElement).toBe(opener);
    });
  });

  it("fires nothing while another aria-modal dialog is open", async () => {
    await renderShell();
    await act(async () => {
      fireEvent.keyDown(document, { key: "O", ctrlKey: true, shiftKey: true });
    });
    expect(await screen.findByRole("dialog", { name: /workspace/i })).toBeTruthy();

    // The picker owns the keyboard now: ⌘N must not open a second dialog
    // behind it.
    await act(async () => {
      fireEvent.keyDown(document, { key: "n", ctrlKey: true });
    });

    expect(screen.queryByTestId("new-document-dialog")).toBeNull();
  });

  /**
   * The case that proves the `:not([data-dm-command-palette])` clause is
   * load-bearing. The palette is itself an aria-modal dialog, so a blocking
   * rule that counted it would kill every shortcut the moment ⌘K was pressed
   * — and the picker-open case above would still pass, because the picker
   * blocks either way.
   */
  it("keeps firing while the PALETTE is open — it is not 'another modal'", async () => {
    await renderShell();
    await act(async () => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
    });
    expect(await screen.findByRole("dialog", { name: "Search this workspace" })).toBeTruthy();

    await act(async () => {
      fireEvent.keyDown(document, { key: "O", ctrlKey: true, shiftKey: true });
    });

    // #406 Phase 2: the picker is the "Switch workspace" switcher now — the
    // invariant is that ⌘⇧O still reaches it with the palette open.
    expect(await screen.findByRole("dialog", { name: "Switch workspace" })).toBeTruthy();
  });

  it("still lets Cmd-K through — the palette is not 'another modal'", async () => {
    await renderShell();
    await act(async () => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
    });
    const palette = await screen.findByRole("dialog", { name: "Search this workspace" });
    expect(palette.getAttribute("data-dm-command-palette")).not.toBeNull();
  });
});
