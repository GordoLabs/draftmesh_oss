// @vitest-environment jsdom
//
// storage#90 — where the "New document" affordance appears, and for whom.
//
// The load-bearing assertions:
//  - the Files-header button is PERSISTENT: no opacity-0/hover class on it.
//    A control you have to hover to find has not been placed, it has been
//    hidden, which is the finding this whole change answers;
//  - the gate is `access !== "shared"`, so all three inputs are asserted —
//    absent (the local daemon omits the field), "owner", and "shared". A
//    `!== "owner"` implementation passes the "shared" row alone, so the two
//    positive rows are what make this suite worth running;
//  - the affordance is present under BOTH hostKind values. It is host-neutral
//    by design (the same PUT creates on both), and the cloud tier is the one
//    where its absence is fatal;
//  - absence is absence, never a disabled control — and every absence
//    assertion waits on a positive anchor first, or it would pass vacuously
//    against a tree that simply had not rendered yet.
//
// The post-create tree refresh and the mode a new document opens in are NOT
// asserted here — this file is about where the affordance is and who sees it.
// They live in new-document-post-create.test.tsx.

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  cloudSessionResponse,
  identityResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

const WS_ID = "01WSNEWDOCPLACEMENT00000A";
const NESTED_DOC = "specs/api/retention.md";

function summary(over?: Partial<WorkspaceSummary>): WorkspaceSummary {
  return wsSummary({ ws: WS_ID, path: "/Users/maya/new-doc", ...over });
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

function makeFetch(ws: WorkspaceSummary, docPaths: string[], host?: "local" | "cloud"): typeof fetch {
  return mswFetch(
    http.get(`*/v1/workspaces/${WS_ID}/docs/${NESTED_DOC}`, () => docReadResponse({ content: "# Retention\n" })),
    http.get(`*/v1/workspaces/${WS_ID}/docs`, () =>
      docsPageResponse(
        docPaths.map((path) => ({ path, byteSize: 64, modifiedAt: "2026-08-01T10:00:00.000Z" })),
        null
      )
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/identity", () => identityResponse()),
    ...(host !== undefined ? [http.get("*/v1/cloud/session", () => cloudSessionResponse(false, host))] : []),
    http.get("*/v1/info", () => infoResponse())
  ) as unknown as typeof fetch;
}

/**
 * Boot into the workspace (optionally expanded to `dir`) and settle the shell.
 * Resolves once the Files tree is on screen — the positive anchor every
 * absence assertion below waits on before looking for what should be missing.
 */
async function renderShell(opts?: {
  ws?: WorkspaceSummary;
  docPaths?: string[];
  dir?: string;
  host?: "local" | "cloud";
}): Promise<void> {
  const ws = opts?.ws ?? summary();
  const query = opts?.dir !== undefined ? `&dir=${encodeURIComponent(opts.dir)}` : "";
  window.history.pushState(null, "", `/?openWs=${WS_ID}${query}`);
  const store = storeWith(makeFetch(ws, opts?.docPaths ?? [NESTED_DOC], opts?.host));
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await screen.findByRole("tree", { name: "Files" });
}

afterEach(() => {
  cleanup();
  window.history.pushState(null, "", "/");
});

describe("new-document placements — Files pane header", () => {
  it("renders a New button for a workspace the daemon reports with no access field", async () => {
    await renderShell();
    expect(await screen.findByTestId("files-new-document")).toBeTruthy();
  });

  it("renders it for an owned workspace", async () => {
    await renderShell({ ws: summary({ access: "owner" }) });
    expect(await screen.findByTestId("files-new-document")).toBeTruthy();
  });

  it("is persistent, not hover-revealed", async () => {
    await renderShell();
    const button = await screen.findByTestId("files-new-document");
    expect(button.className).not.toContain("opacity-0");
    expect(button.className).not.toContain("group-hover");
  });

  it("opens the dialog prefilled with the open document's folder", async () => {
    await renderShell({ dir: "specs/api" });
    await act(async () => {
      screen.getByText("retention.md").click();
    });
    await act(async () => {
      (await screen.findByTestId("files-new-document")).click();
    });
    const folder = (await screen.findByTestId("new-document-folder")) as HTMLInputElement;
    expect(folder.value).toBe("specs/api");
  });

  it("defaults to the workspace root when no document is open", async () => {
    await renderShell();
    await act(async () => {
      (await screen.findByTestId("files-new-document")).click();
    });
    const folder = (await screen.findByTestId("new-document-folder")) as HTMLInputElement;
    expect(folder.value).toBe("");
  });

  it("is absent — not disabled — for a shared workspace", async () => {
    await renderShell({ ws: summary({ access: "shared" }) });
    // Anchor: the tree has actually rendered its rows before we assert absence.
    await screen.findByText("specs");
    expect(screen.queryByTestId("files-new-document")).toBeNull();
  });

  // Issue #1583: a whole-workspace Edit grantee may create anywhere (the host
  // honours the save), so the listing's workspaceCapability opens the button.
  it("renders it for a shared workspace the caller holds at edit throughout", async () => {
    await renderShell({ ws: summary({ access: "shared", via: "grant", workspaceCapability: "edit" }) });
    expect(await screen.findByTestId("files-new-document")).toBeTruthy();
  });

  it("stays absent for a shared workspace held below edit throughout", async () => {
    await renderShell({ ws: summary({ access: "shared", via: "grant", workspaceCapability: "suggest" }) });
    await screen.findByText("specs");
    expect(screen.queryByTestId("files-new-document")).toBeNull();
  });
});

describe("new-document placements — both hosts", () => {
  // A regression guard against gating this on hostKind the way the
  // identity-rename affordance is (that one is 501 on cloud; this one is not).
  for (const host of ["local", "cloud"] as const) {
    it(`renders the New button on the ${host} host`, async () => {
      await renderShell({ host });
      expect(await screen.findByTestId("files-new-document")).toBeTruthy();
    });
  }
});

describe("new-document placements — empty state", () => {
  it("invites a first document instead of explaining where files show up", async () => {
    await renderShell({ docPaths: [] });
    expect(await screen.findByText("No documents yet")).toBeTruthy();
    await act(async () => {
      screen.getByTestId("empty-state-new-document").click();
    });
    expect(await screen.findByTestId("new-document-dialog")).toBeTruthy();
  });

  it("omits the call to action for a shared workspace", async () => {
    await renderShell({ docPaths: [], ws: summary({ access: "shared" }) });
    await screen.findByText("No documents yet");
    expect(screen.queryByTestId("empty-state-new-document")).toBeNull();
  });
});

describe("new-document placements — folder row", () => {
  /**
   * Epic #406 Phase 3: the row actions live behind a per-row "⋯" now, so the
   * placement case opens the menu first. The data hook travelled with the
   * item, so what is asserted is still the affordance, not its coordinates.
   */
  async function openRowMenu(folderPath: string): Promise<HTMLElement> {
    const more = await waitFor(() => {
      const el = document.querySelector(`[data-dm-row-menu="${folderPath}"]`);
      if (el == null) throw new Error(`no row menu for ${folderPath}`);
      return el as HTMLElement;
    });
    await act(async () => {
      more.click();
    });
    return screen.getByRole("menu");
  }

  async function findRowAction(folderPath: string): Promise<HTMLElement> {
    const menu = await openRowMenu(folderPath);
    const el = menu.querySelector(`[data-dm-new-document-here="${folderPath}"]`);
    if (el == null) throw new Error(`no row action for ${folderPath}`);
    return el as HTMLElement;
  }

  it("prefills the folder whose row action was used", async () => {
    await renderShell({ dir: "specs/api" });
    const action = await findRowAction("specs/api");
    await act(async () => {
      action.click();
    });
    const folder = (await screen.findByTestId("new-document-folder")) as HTMLInputElement;
    expect(folder.value).toBe("specs/api");
    // That the prefilled folder is one the combobox KNOWS (open, not create)
    // is asserted directly in new-document-dialog.test.tsx §7 — it needs no
    // tree, and this test is about the row action that opened the dialog.
  });

  it("does not toggle the folder it creates into", async () => {
    await renderShell({ dir: "specs/api" });
    const action = await findRowAction("specs/api");
    // The menu is a sibling of the treeitem, so the row is found through the
    // tree rather than through the item's own ancestors.
    const row = document.querySelector('[data-dm-folder-path="specs/api"]');
    expect(row?.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      action.click();
    });

    expect(row?.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("retention.md")).toBeTruthy();
  });

  it("is reachable only while its own row holds the roving tabindex", async () => {
    await renderShell({ dir: "specs/api" });
    await waitFor(() => {
      expect(document.querySelector('[data-dm-row-menu="specs/api"]')).not.toBeNull();
    });
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>("[data-dm-folder-path]")
    );
    expect(rows.length).toBeGreaterThan(1);
    // Exactly one row owns the tree's tab stop, and each row's "⋯" mirrors
    // its own row — so the row actions never flood the tab order. The MENU
    // items are not in the tab order at all; the arrows reach them.
    expect(rows.filter((row) => row.tabIndex === 0)).toHaveLength(1);
    for (const row of rows) {
      const more = row.querySelector<HTMLElement>("[data-dm-row-menu]");
      expect(more?.tabIndex).toBe(row.tabIndex);
    }
  });

  it("is absent from every folder row's menu for a shared workspace", async () => {
    await renderShell({ dir: "specs/api", ws: summary({ access: "shared" }) });
    // Anchor: the row's menu is rendered and does carry its copy-link item —
    // so the absence below is absence, not a tree that had not painted yet.
    const menu = await openRowMenu("specs/api");
    expect(menu.querySelector('[data-dm-copy-folder-link="specs/api"]')).not.toBeNull();
    expect(menu.querySelector("[data-dm-new-document-here]")).toBeNull();
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((el) => el.textContent)
    ).toEqual(["Copy link to folder"]);
  });
});
