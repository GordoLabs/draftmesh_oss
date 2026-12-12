// @vitest-environment jsdom
//
// The "New document" dialog (storage#90, spec §2/§4). Rendered directly with a
// stub DocCreator — placement and gating are T4's surface, not this one's.
//
// Covered:
//   1. Live path preview composed from name + folder + format, and the
//      no-double-suffix rule when the user types an extension themselves.
//   2. The seed handed to createDoc, per format — including the case where the
//      typed extension wins over the chosen format (a .json seed, not a
//      heading).
//   3. Failure rendering: the client's own name-taken wording plus its Open-it
//      action, versus an envelope message VERBATIM.
//   4. Focus management: opens on the name field, Esc dismisses, focus restored.
//   5. Typed input survives a failed attempt.
//   6. The live collision warning (#99): fires while typing, before Create,
//      identically for a dropdown-picked and a typed folder; clears the moment
//      the composed path aims at a free path; the server backstop still warns
//      for paths the drained list doesn't know.
//   7. The ONE folder combobox (epic #406 Phase 3): prefix filtering, picking,
//      creating a folder that isn't there yet, the arrow keys, and Escape's
//      two jobs (close the list, then dismiss the dialog).
//   8. Format: Markdown preselected with what it buys, the other four behind
//      "Other format…" — inline for a dashboard/prototype workspace, and HTML
//      preselected for a dashboard.
//   9. The footer's Help deep link.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HELP_OPEN_EVENT } from "../src/ui/help-link";
import { NewDocumentDialog } from "../src/ui/new-document-dialog";
import type { CreateDocOutcome, DocCreator } from "../src/workspaces/doc-create";

const WS = "01NEWDOC0000000000000000";

// No jest-dom matchers are installed in this repo — plain DOM checks only.
function isDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement).disabled === true;
}

/** A DocCreator that records its calls and answers with a queued outcome. */
function stubCreator(outcome: CreateDocOutcome | (() => Promise<CreateDocOutcome>)): DocCreator & {
  calls: Array<{ ws: string; path: string; content: string; knownExisting: boolean | undefined }>;
} {
  const calls: Array<{
    ws: string;
    path: string;
    content: string;
    knownExisting: boolean | undefined;
  }> = [];
  return {
    calls,
    createDoc: async (ws, path, content, opts) => {
      calls.push({ ws, path, content, knownExisting: opts?.knownExisting });
      return typeof outcome === "function" ? await outcome() : outcome;
    },
  };
}

function renderDialog(
  creator: DocCreator,
  overrides: Partial<ComponentProps<typeof NewDocumentDialog>> = {}
): {
  created: ReturnType<typeof vi.fn>;
  openExisting: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  const created = vi.fn();
  const openExisting = vi.fn();
  const close = vi.fn();
  render(
    <NewDocumentDialog
      ws={WS}
      creator={creator}
      folders={["specs", "product"]}
      existingPaths={new Set<string>()}
      onCreated={created}
      onOpenExisting={openExisting}
      onClose={close}
      {...overrides}
    />
  );
  return { created, openExisting, close };
}

function typeName(value: string): void {
  fireEvent.change(screen.getByTestId("new-document-name"), { target: { value } });
}

function folderInput(): HTMLInputElement {
  return screen.getByTestId("new-document-folder") as HTMLInputElement;
}

/** Type into the folder combobox the way a user does — which opens the list. */
function typeFolder(value: string): void {
  fireEvent.change(folderInput(), { target: { value } });
}

/**
 * Pick a format. Markdown is the only one on screen until "Other format…" is
 * disclosed (epic #406 Phase 3), so every non-markdown choice opens it first —
 * except in a workspace kind that already renders the four inline.
 */
function chooseFormat(format: "markdown" | "html" | "json" | "css" | "javascript"): void {
  if (screen.queryByTestId(`new-document-type-${format}`) === null) {
    fireEvent.click(screen.getByTestId("new-document-other-format"));
  }
  fireEvent.click(screen.getByTestId(`new-document-type-${format}`));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1: path preview
// ---------------------------------------------------------------------------

describe("new-document-dialog — path preview", () => {
  it("composes the preview from the name, the folder and the chosen type", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      defaultFolder: "product",
    });
    typeName("Q3 onboarding PRD");
    expect(screen.getByTestId("new-document-path-preview").textContent).toBe(
      "Will be created as product/Q3 onboarding PRD.md"
    );

    chooseFormat("json");
    expect(screen.getByTestId("new-document-path-preview").textContent).toBe(
      "Will be created as product/Q3 onboarding PRD.json"
    );
  });

  it("previews at the workspace root when no folder is chosen", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }));
    typeName("notes");
    expect(screen.getByTestId("new-document-path-preview").textContent).toBe(
      "Will be created as notes.md"
    );
  });

  it("does not double-append an extension the user already typed", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }));
    typeName("notes.md");
    expect(screen.getByTestId("new-document-path-preview").textContent).toBe(
      "Will be created as notes.md"
    );
  });

  it("refuses a path that escapes the workspace and blocks submit", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }));
    typeName("../escape");
    expect(screen.getByTestId("new-document-error").textContent).toContain("can’t be used");
    expect(isDisabled(screen.getByTestId("new-document-submit"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2: the three seeds
// ---------------------------------------------------------------------------

describe("new-document-dialog — seed content", () => {
  it("seeds markdown with an H1 matching the typed name", async () => {
    const creator = stubCreator({ kind: "created", path: "notes.md", versionId: "v1" });
    const { created } = renderDialog(creator);
    typeName("Release notes");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    expect(creator.calls).toEqual([
      { ws: WS, path: "Release notes.md", content: "# Release notes\n", knownExisting: false },
    ]);
    expect(created).toHaveBeenCalledWith({
      ws: WS,
      path: "notes.md",
      versionId: "v1",
      format: "markdown",
    });
  });

  it("seeds JSON with a valid empty object", async () => {
    const creator = stubCreator({ kind: "created", path: "config.json", versionId: "v1" });
    renderDialog(creator);
    typeName("config");
    chooseFormat("json");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    expect(creator.calls[0]).toEqual({
      ws: WS,
      path: "config.json",
      content: "{}\n",
      knownExisting: false,
    });
  });

  it("seeds HTML with a skeleton carrying the name", async () => {
    const creator = stubCreator({ kind: "created", path: "page.html", versionId: "v1" });
    const { created } = renderDialog(creator);
    typeName("Landing");
    chooseFormat("html");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    const content = creator.calls[0]!.content;
    expect(content).toContain("<title>Landing</title>");
    expect(content).toContain("<h1>Landing</h1>");
    expect(created.mock.calls[0]![0].format).toBe("html");
  });

  it("seeds from the composed format, not the chosen type", async () => {
    // `data.json` typed under type Markdown is a JSON document — a heading seed
    // would be invalid JSON and unsaveable from Code mode.
    const creator = stubCreator({ kind: "created", path: "data.json", versionId: "v1" });
    const { created } = renderDialog(creator);
    typeName("data.json");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    expect(creator.calls[0]!.content).toBe("{}\n");
    expect(created.mock.calls[0]![0].format).toBe("json");
  });

  it("shows Creating… and blocks a second submit while the create is in flight", async () => {
    let release: (() => void) | null = null;
    const creator = stubCreator(
      () =>
        new Promise<CreateDocOutcome>((resolve) => {
          release = () => resolve({ kind: "created", path: "a.md", versionId: "v1" });
        })
    );
    renderDialog(creator);
    typeName("a");
    fireEvent.click(screen.getByTestId("new-document-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("new-document-submit").textContent).toBe("Creating…");
    });
    expect(isDisabled(screen.getByTestId("new-document-submit"))).toBe(true);
    fireEvent.click(screen.getByTestId("new-document-submit"));
    expect(creator.calls).toHaveLength(1);
    await act(async () => {
      release!();
    });
  });
});

// ---------------------------------------------------------------------------
// 3: failures
// ---------------------------------------------------------------------------

describe("new-document-dialog — failures", () => {
  it("words a name collision itself and offers to open what is there", async () => {
    const creator = stubCreator({ kind: "name-taken", path: "specs/plan.md" });
    const { openExisting } = renderDialog(creator, { defaultFolder: "specs" });
    typeName("plan");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    const alert = screen.getByTestId("new-document-error");
    expect(alert.textContent).toContain("A document named plan.md already exists in specs.");
    // Never the generic stale-save recovery guidance.
    expect(alert.textContent).not.toContain("re-read");
    fireEvent.click(screen.getByTestId("new-document-open-existing"));
    expect(openExisting).toHaveBeenCalledWith("specs/plan.md");
  });

  it("renders an envelope message verbatim with no open-it action", async () => {
    const creator = stubCreator({
      kind: "failed",
      failure: {
        kind: "envelope",
        envelope: {
          code: "bad_request",
          action: "fix_request",
          message: "That document path isn’t allowed.",
          retryable: false,
        },
      },
    });
    renderDialog(creator);
    typeName("notes");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    expect(screen.getByTestId("new-document-error").textContent).toBe(
      "That document path isn’t allowed."
    );
    expect(screen.queryByTestId("new-document-open-existing")).toBeNull();
  });

  it("keeps the typed name, folder and type across a failed attempt", async () => {
    const creator = stubCreator({ kind: "failed", failure: { kind: "unreachable" } });
    renderDialog(creator);
    typeName("draft");
    fireEvent.change(screen.getByTestId("new-document-folder"), { target: { value: "specs" } });
    chooseFormat("json");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    expect(screen.getByTestId("new-document-error").textContent).toContain("Can’t reach DraftMesh");
    expect((screen.getByTestId("new-document-name") as HTMLInputElement).value).toBe("draft");
    expect((screen.getByTestId("new-document-folder") as HTMLInputElement).value).toBe("specs");
    expect((screen.getByTestId("new-document-type-json") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId("new-document-path-preview").textContent).toBe(
      "Will be created as specs/draft.json"
    );
    // The failed attempt is retryable — submit is live again.
    expect(isDisabled(screen.getByTestId("new-document-submit"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4: focus + dismissal
// ---------------------------------------------------------------------------

describe("new-document-dialog — focus", () => {
  it("opens focused on the name field", async () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId("new-document-name"));
    });
  });

  it("restores focus to the opener when it unmounts", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId("new-document-name"));
    });
    cleanup();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("dismisses on Escape without creating anything", () => {
    const creator = stubCreator({ kind: "created", path: "x", versionId: "v" });
    const { close } = renderDialog(creator);
    fireEvent.keyDown(screen.getByTestId("new-document-dialog"), { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(1);
    expect(creator.calls).toHaveLength(0);
  });

  // The dialog stays open after a failure, so focus has to come back INSIDE
  // it. `pending` disables the name field for the duration of the call, which
  // blurs it (and makes a same-tick `select()` a no-op) — so this is the
  // assertion that the restore waits for the render that re-enables it.
  // Escape is the behavior that actually breaks when it doesn't: the handler
  // is bound to the dialog div, so a keydown on <body> never reaches it.
  for (const [label, outcome] of [
    ["a name collision", { kind: "name-taken", path: "plan.md" }],
    ["an envelope failure", { kind: "failed", failure: { kind: "unreachable" } }],
  ] as ReadonlyArray<[string, CreateDocOutcome]>) {
    it(`selects the name again after ${label}, so Escape still dismisses`, async () => {
      const { close } = renderDialog(stubCreator(outcome));
      typeName("plan");
      const submit = screen.getByTestId("new-document-submit");
      // A real activation focuses the button first — which is what the
      // disabled-while-pending blur then takes away.
      submit.focus();
      await act(async () => {
        fireEvent.click(submit);
      });

      const nameField = screen.getByTestId("new-document-name") as HTMLInputElement;
      await waitFor(() => {
        expect(document.activeElement).toBe(nameField);
      });
      // Selected, not merely focused — retyping replaces the rejected name.
      expect(nameField.selectionStart).toBe(0);
      expect(nameField.selectionEnd).toBe("plan".length);

      fireEvent.keyDown(document.activeElement as HTMLElement, {
        key: "Escape",
        bubbles: true,
      });
      expect(close).toHaveBeenCalledTimes(1);
    });
  }

  it("leaves focus alone on success — the caller navigates away", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    renderDialog(stubCreator({ kind: "created", path: "notes.md", versionId: "v1" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId("new-document-name"));
    });
    typeName("notes");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    // The opener-restore is the contract for a dismissal. On the success path
    // the shell is opening the new document — and for the empty-state call to
    // action the opener is about to be unmounted by the tree refresh, so
    // restoring to it would drop focus on <body>.
    cleanup();
    expect(document.activeElement).not.toBe(opener);
    opener.remove();
  });
});

// ---------------------------------------------------------------------------
// 5: the alert never contradicts the preview
// ---------------------------------------------------------------------------

describe("new-document-dialog — alert freshness", () => {
  it("drops the collision alert once the name aims somewhere else", async () => {
    const creator = stubCreator({ kind: "name-taken", path: "plan.md" });
    renderDialog(creator);
    typeName("plan");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    expect(screen.getByTestId("new-document-error").textContent).toContain(
      "A document named plan.md already exists"
    );

    typeName("plan v2");
    // Neither the message nor its Open-it action (which still pointed at the
    // OLD path) survives a change of destination.
    expect(screen.queryByTestId("new-document-error")).toBeNull();
    expect(screen.queryByTestId("new-document-open-existing")).toBeNull();
  });

  it("names the rejected part of the path instead of reciting the rules", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }));
    typeName("../escape");
    const text = screen.getByTestId("new-document-error").textContent ?? "";
    expect(text).toContain("“..”");
    // A user naming a document has no reason to be told about repository
    // internals they never typed.
    expect(text).not.toContain(".git");
  });
});

// ---------------------------------------------------------------------------
// 6: the live collision warning (#99)
// ---------------------------------------------------------------------------

describe("new-document-dialog — live collision warning", () => {
  const COLLIDING = new Set(["specs/plan.md"]);

  it("warns while typing when the folder was picked from the dropdown", () => {
    const creator = stubCreator({ kind: "created", path: "x", versionId: "v" });
    const { openExisting } = renderDialog(creator, { existingPaths: COLLIDING });
    typeName("plan");
    // The combobox row, not a separate quick-pick control: picking and typing
    // are one value now, and both must warn identically.
    fireEvent.focus(folderInput());
    fireEvent.click(screen.getByTestId("new-document-folder-option-specs"));
    expect(folderInput().value).toBe("specs");

    expect(screen.getByTestId("new-document-error").textContent).toContain(
      "A document named plan.md already exists in specs."
    );
    // The warning arrived with zero server calls — and it is advisory: the
    // drained list can be stale, so Create stays live and the server's
    // base_required refusal remains the authority.
    expect(creator.calls).toHaveLength(0);
    expect(isDisabled(screen.getByTestId("new-document-submit"))).toBe(false);
    // Open-it is reachable pre-Create.
    fireEvent.click(screen.getByTestId("new-document-open-existing"));
    expect(openExisting).toHaveBeenCalledWith("specs/plan.md");
  });

  it("warns at the same moment when the folder was typed instead", () => {
    const creator = stubCreator({ kind: "created", path: "x", versionId: "v" });
    const { openExisting } = renderDialog(creator, { existingPaths: COLLIDING });
    typeName("plan");
    fireEvent.change(screen.getByTestId("new-document-folder"), { target: { value: "specs" } });

    expect(screen.getByTestId("new-document-error").textContent).toContain(
      "A document named plan.md already exists in specs."
    );
    expect(creator.calls).toHaveLength(0);
    expect(isDisabled(screen.getByTestId("new-document-submit"))).toBe(false);
    fireEvent.click(screen.getByTestId("new-document-open-existing"));
    expect(openExisting).toHaveBeenCalledWith("specs/plan.md");
  });

  it("clears the moment the name, folder or type aims at a free path", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      existingPaths: COLLIDING,
      defaultFolder: "specs",
    });
    typeName("plan");
    expect(screen.getByTestId("new-document-error").textContent).toContain("already exists");

    // A different name frees the path.
    typeName("plan v2");
    expect(screen.queryByTestId("new-document-error")).toBeNull();
    expect(screen.queryByTestId("new-document-open-existing")).toBeNull();

    // Back to the collision, then a different folder frees it too.
    typeName("plan");
    expect(screen.getByTestId("new-document-error").textContent).toContain("already exists");
    fireEvent.change(screen.getByTestId("new-document-folder"), { target: { value: "product" } });
    expect(screen.queryByTestId("new-document-error")).toBeNull();

    // And a different type: specs/plan.json is not specs/plan.md.
    fireEvent.change(screen.getByTestId("new-document-folder"), { target: { value: "specs" } });
    expect(screen.getByTestId("new-document-error").textContent).toContain("already exists");
    chooseFormat("json");
    expect(screen.queryByTestId("new-document-error")).toBeNull();
  });

  it("reports a failed attempt instead of letting the advisory cover it", async () => {
    // The advisory is pre-attempt information; a Create that went nowhere is
    // the attempt's outcome and must not be shrugged off behind it. Only the
    // advisory yields — a server-confirmed collision IS an outcome.
    const creator = stubCreator({ kind: "failed", failure: { kind: "unreachable" } });
    renderDialog(creator, { existingPaths: COLLIDING, defaultFolder: "specs" });
    typeName("plan");
    expect(screen.getByTestId("new-document-error").textContent).toContain("already exists");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    expect(screen.getByTestId("new-document-error").textContent).toBe(
      "Can’t reach DraftMesh right now."
    );
    expect(screen.queryByTestId("new-document-open-existing")).toBeNull();
  });

  it("tells the creator when the target was known to be occupied", async () => {
    // The creator suppresses its retry heal for a path the drained list
    // already knew was occupied — the flag is how it learns that (#99).
    const creator = stubCreator({ kind: "name-taken", path: "specs/plan.md" });
    renderDialog(creator, { existingPaths: COLLIDING, defaultFolder: "specs" });
    typeName("plan");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    expect(creator.calls).toEqual([
      { ws: WS, path: "specs/plan.md", content: "# plan\n", knownExisting: true },
    ]);

    typeName("plan v2");
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    expect(creator.calls[1]?.knownExisting).toBe(false);
  });

  it("still warns post-Create for a collision the drained list did not know", async () => {
    // Stale list (empty set), occupied path on the server: the base_required
    // backstop must produce the identical message and Open-it.
    const creator = stubCreator({ kind: "name-taken", path: "specs/plan.md" });
    const { openExisting } = renderDialog(creator, { defaultFolder: "specs" });
    typeName("plan");
    expect(screen.queryByTestId("new-document-error")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-document-submit"));
    });
    expect(screen.getByTestId("new-document-error").textContent).toContain(
      "A document named plan.md already exists in specs."
    );
    fireEvent.click(screen.getByTestId("new-document-open-existing"));
    expect(openExisting).toHaveBeenCalledWith("specs/plan.md");
  });
});

// ---------------------------------------------------------------------------
// 7: the folder combobox (epic #406 Phase 3)
// ---------------------------------------------------------------------------

describe("new-document-dialog — folder combobox", () => {
  const FOLDERS = ["specs", "specs/api", "product"];

  function openList(): void {
    fireEvent.focus(folderInput());
  }

  it("is one control: a combobox whose text value is the folder", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: FOLDERS,
    });
    const input = folderInput();
    expect(input.getAttribute("role")).toBe("combobox");
    expect(input.getAttribute("aria-autocomplete")).toBe("list");
    expect(input.getAttribute("aria-label")).toBe("Folder");
    expect(input.getAttribute("placeholder")).toBe("Workspace root");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    // The second control this replaced is gone, not hidden.
    expect(screen.queryByTestId("new-document-folder-select")).toBeNull();
  });

  it("opens on focus showing every folder, with no create row for an empty value", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: FOLDERS,
    });
    openList();
    expect(folderInput().getAttribute("aria-expanded")).toBe("true");
    const listbox = screen.getByTestId("new-document-folder-listbox");
    expect(listbox.getAttribute("role")).toBe("listbox");
    expect(folderInput().getAttribute("aria-controls")).toBe(listbox.id);
    const options = within(listbox).getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["product", "specs", "specs/api"]);
    // The workspace root is the empty value, so it never needs creating.
    expect(screen.queryByTestId("new-document-folder-create")).toBeNull();
  });

  it("filters by the typed prefix", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: FOLDERS,
    });
    typeFolder("sp");
    const options = within(screen.getByTestId("new-document-folder-listbox"))
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options).toEqual(["specs", "specs/api", "Create folder “sp”"]);
    expect(options.some((label) => label === "product")).toBe(false);
  });

  it("skips a blank folder entry instead of offering an empty row", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: ["specs", "", "  ", "product"],
    });
    openList();
    const options = within(screen.getByTestId("new-document-folder-listbox"))
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options).toEqual(["product", "specs"]);
  });

  it("lets Tab leave the combobox for the next control", () => {
    // The open list is made of divs with no tabindex, so it must not sit in
    // the dialog's focus trap between the folder field and the format radios.
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: FOLDERS,
    });
    const input = folderInput();
    input.focus();
    openList();
    expect(screen.getByTestId("new-document-folder-listbox")).toBeTruthy();
    // The discriminating fact (jsdom never moves focus on a synthetic Tab):
    // no option row is focusable, so the trap's own focusable scan cannot
    // stop on one and Tab reaches the format radios.
    const rows = within(screen.getByTestId("new-document-folder-listbox")).getAllByRole("option");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.hasAttribute("tabindex")).toBe(false);
    }
    fireEvent.keyDown(input, { key: "Tab", bubbles: true });
    const markdown = screen.getByTestId("new-document-type-markdown");
    markdown.focus();
    expect(document.activeElement).toBe(markdown);
  });

  it("offers to OPEN a prefilled folder that exists, never to create it", () => {
    // What the replaced quick-pick select proved: a folder prefilled from
    // context (a tree row action) is a folder the workspace has, so the
    // dropdown must show it rather than «Create folder “specs/api”».
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: FOLDERS,
      defaultFolder: "specs/api",
    });
    openList();
    expect(screen.getByTestId("new-document-folder-option-specs/api")).toBeTruthy();
    expect(screen.queryByTestId("new-document-folder-create")).toBeNull();
  });

  it("commits a picked folder and closes the list", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: FOLDERS,
    });
    typeName("plan");
    typeFolder("sp");
    fireEvent.click(screen.getByTestId("new-document-folder-option-specs/api"));
    expect(folderInput().value).toBe("specs/api");
    expect(screen.queryByTestId("new-document-folder-listbox")).toBeNull();
    expect(folderInput().getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("new-document-path-preview").textContent).toBe(
      "Will be created as specs/api/plan.md"
    );
  });

  it("offers a folder that does not exist yet, and creating it is just the path", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: FOLDERS,
    });
    typeName("plan");
    typeFolder("specs/drafts");
    const create = screen.getByTestId("new-document-folder-create");
    expect(create.textContent).toBe("Create folder “specs/drafts”");
    fireEvent.click(create);
    expect(folderInput().value).toBe("specs/drafts");
    expect(screen.getByTestId("new-document-path-preview").textContent).toBe(
      "Will be created as specs/drafts/plan.md"
    );
  });

  it("does not offer to create a folder the trailing slash only spelled differently", () => {
    // `specs/` and `specs` compose to the same path, so offering to create one
    // would contradict the preview line directly below it.
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: FOLDERS,
    });
    typeFolder("specs/");
    expect(screen.queryByTestId("new-document-folder-create")).toBeNull();
    expect(screen.getByTestId("new-document-folder-option-specs")).toBeTruthy();
  });

  it("moves through the rows with the arrow keys and commits on Enter", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: FOLDERS,
    });
    const input = folderInput();
    // Closed: the first ArrowDown opens the list on its first row.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-expanded")).toBe("true");
    const first = screen.getByTestId("new-document-folder-option-product");
    expect(input.getAttribute("aria-activedescendant")).toBe(first.id);

    fireEvent.keyDown(input, { key: "ArrowDown" });
    const second = screen.getByTestId("new-document-folder-option-specs");
    expect(input.getAttribute("aria-activedescendant")).toBe(second.id);
    expect(second.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe(first.id);

    fireEvent.keyDown(input, { key: "Enter" });
    expect(folderInput().value).toBe("product");
    expect(screen.queryByTestId("new-document-folder-listbox")).toBeNull();
  });

  it("gives Escape to the dropdown first and the dialog second", () => {
    const { close } = renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: FOLDERS,
    });
    const input = folderInput();
    openList();
    expect(screen.getByTestId("new-document-folder-listbox")).toBeTruthy();

    fireEvent.keyDown(input, { key: "Escape", bubbles: true });
    // Only the list closed — a user narrowing a destination has not asked to
    // throw away the name they typed.
    expect(screen.queryByTestId("new-document-folder-listbox")).toBeNull();
    expect(close).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Escape", bubbles: true });
    expect(close).toHaveBeenCalledTimes(1);
  });

  // B1: the swallow was gated on the combobox's INTERNAL open flag while the
  // visible dropdown (and `aria-expanded`) was gated on there being rows. A
  // workspace with no folders therefore has a focused combobox that is "open"
  // with nothing drawn — and Escape went nowhere. The first press must close
  // the dialog, because there is nothing else on screen for it to close.
  it("dismisses on the FIRST Escape when the workspace has no folders", () => {
    const { close } = renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: [],
    });
    const input = folderInput();
    openList();
    // Nothing is drawn, and the control says so.
    expect(screen.queryByTestId("new-document-folder-listbox")).toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("false");

    fireEvent.keyDown(input, { key: "Escape", bubbles: true });
    expect(close).toHaveBeenCalledTimes(1);
  });

  // The same hole reached the other way: a folder list that is all blanks
  // filters down to nothing, so again there is no dropdown to close first.
  it("dismisses on the FIRST Escape when every folder in the list is blank", () => {
    const { close } = renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      folders: ["", "  "],
    });
    const input = folderInput();
    openList();
    expect(screen.queryByTestId("new-document-folder-listbox")).toBeNull();

    fireEvent.keyDown(input, { key: "Escape", bubbles: true });
    expect(close).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 8: format — markdown is the format, the other four are a disclosure
// ---------------------------------------------------------------------------

describe("new-document-dialog — format", () => {
  it("preselects Markdown and says what it buys, hiding the rest", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }));
    expect((screen.getByTestId("new-document-type-markdown") as HTMLInputElement).checked).toBe(
      true
    );
    expect(screen.getByText("— comments, suggestions and sign-off")).toBeTruthy();
    for (const format of ["html", "json", "css", "javascript"]) {
      expect(screen.queryByTestId(`new-document-type-${format}`)).toBeNull();
    }
    expect(screen.getByTestId("new-document-other-format").getAttribute("aria-expanded")).toBe(
      "false"
    );
  });

  it("discloses the other four with the line that explains them", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }));
    const toggle = screen.getByTestId("new-document-other-format");
    expect(toggle.textContent).toBe("Other format…");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const box = screen.getByTestId("new-document-other-formats");
    expect(
      within(box)
        .getAllByRole("radio")
        .map((r) => (r as HTMLInputElement).value)
    ).toEqual(["html", "json", "css", "javascript"]);
    expect(box.textContent).toContain(
      "HTML, JSON, CSS and JavaScript are read and commented like any document; only markdown carries suggestions and sign-off."
    );
  });

  for (const kind of ["dashboard", "prototype"] as const) {
    it(`renders the four formats inline, with no disclosure, in a ${kind} workspace`, () => {
      renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
        workspaceKind: kind,
      });
      expect(screen.queryByTestId("new-document-other-format")).toBeNull();
      expect(screen.getByTestId("new-document-other-formats")).toBeTruthy();
      expect(screen.getByTestId("new-document-type-html")).toBeTruthy();
      // Markdown stays on offer — a kind is a shape, never a gate (D3).
      expect(screen.getByTestId("new-document-type-markdown")).toBeTruthy();
    });
  }

  it("opens on HTML in a dashboard workspace and on Markdown in a prototype one", () => {
    const { close } = renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      workspaceKind: "dashboard",
    });
    expect((screen.getByTestId("new-document-type-html") as HTMLInputElement).checked).toBe(true);
    typeName("panel");
    expect(screen.getByTestId("new-document-path-preview").textContent).toBe(
      "Will be created as panel.html"
    );
    expect(close).not.toHaveBeenCalled();
    cleanup();

    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }), {
      workspaceKind: "prototype",
    });
    expect((screen.getByTestId("new-document-type-markdown") as HTMLInputElement).checked).toBe(
      true
    );
  });
});

// ---------------------------------------------------------------------------
// 9: the Help deep link
// ---------------------------------------------------------------------------

describe("new-document-dialog — help", () => {
  it("deep-links to the supported-files topic", () => {
    renderDialog(stubCreator({ kind: "created", path: "x", versionId: "v" }));
    const seen: string[] = [];
    const listener = (e: Event): void => {
      seen.push((e as CustomEvent<{ topicId: string }>).detail.topicId);
    };
    window.addEventListener(HELP_OPEN_EVENT, listener);
    try {
      fireEvent.click(screen.getByLabelText("Help: Supported file types"));
    } finally {
      window.removeEventListener(HELP_OPEN_EVENT, listener);
    }
    expect(seen).toEqual(["supported-files"]);
  });
});
