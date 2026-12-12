// @vitest-environment jsdom
//
// storage#90 — what happens AFTER a create lands (spec §4).
//
// Three things, none of which the surrounding machinery does on its own:
//  - the Files listing is re-fetched. `workspace.file.changed` never reaches
//    the docs list and DocsStore has no refresh verb, so a create that does
//    not re-open the listing leaves the document the user just made with no
//    row. Asserted as a second GET *and* as a visible row, because either one
//    alone can pass while the other is broken;
//  - the reading pane is bound to the new path — the document exists on the
//    server first, so there is no untitled buffer to save. Asserted by the
//    document GET, which must come AFTER the create PUT;
//  - the mode lands per format: markdown in Editing, HTML/JSON in Code (the
//    only surface either of those can be written from).
//
// Each test uses its OWN workspace id: doc-mode-memory.ts is a module-level
// Map for the lifetime of this file's process, and docs-cache.ts persists the
// drained list under the workspace id — a shared id would let one test's
// create leak into the next test's "before" state.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { DocListItem, WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  docSaveResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { getPmEditor } from "./pm-test-utils";

// jsdom has no layout engine, and Editing mounts ProseMirror. Same minimum
// polyfills as document-view-mode.test.tsx.
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

function makeWs(tag: string): WorkspaceSummary {
  return wsSummary({
    ws: `01WSPOSTCREATE${tag.padEnd(11, "0").slice(0, 11).toUpperCase()}`,
    path: `/Users/dana/${tag}`,
  });
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

interface Harness {
  ws: WorkspaceSummary;
  /** `${METHOD} ${pathname}` in issue order — the ordering evidence. */
  calls: string[];
  listCalls: () => number;
}

/**
 * Boot into an empty workspace whose listing starts empty and gains `docPath`
 * the moment the create PUT lands — exactly what the daemon does (it
 * invalidates its doc-list cache on write).
 */
async function renderEmptyWorkspace(
  tag: string,
  docPath: string,
  seed: string,
  existing?: { path: string; content: string }
): Promise<Harness> {
  const ws = makeWs(tag);
  const calls: string[] = [];
  let created = false;

  const existingRoutes: RequestHandler[] =
    existing === undefined
      ? []
      : [
          http.get(`*/v1/workspaces/${ws.ws}/docs/${existing.path}`, () =>
            docReadResponse({ content: existing.content, versionId: "v-existing" })
          ),
        ];

  const routes = mswFetch(
    ...existingRoutes,
    http.put(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
      created = true;
      return docSaveResponse("v-created");
    }),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () =>
      docReadResponse({ content: seed, versionId: "v-created" })
    ),
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () => {
      const docs: DocListItem[] = created
        ? [{ path: docPath, byteSize: seed.length, modifiedAt: "2026-08-17T10:00:00.000Z" }]
        : [];
      if (existing !== undefined) {
        docs.push({
          path: existing.path,
          byteSize: existing.content.length,
          modifiedAt: "2026-08-16T10:00:00.000Z",
        });
      }
      return docsPageResponse(docs, null);
    }),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse())
  );

  const fetchFn: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : null;
    const method = (req?.method ?? (init as RequestInit | undefined)?.method ?? "GET").toUpperCase();
    const url = new URL(req ? req.url : String(input));
    calls.push(`${method} ${url.pathname}`);
    return routes(input, init);
  };

  window.history.pushState(null, "", `/?openWs=${ws.ws}`);
  const store = storeWith(fetchFn);
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  const tree = await screen.findByRole("tree", { name: "Files" });
  if (existing === undefined) {
    await screen.findByText("No documents yet");
  } else {
    await within(tree).findByText(existing.path);
  }

  return {
    ws,
    calls,
    listCalls: () => calls.filter((c) => c === `GET /v1/workspaces/${ws.ws}/docs`).length,
  };
}

/** Fill the dialog and confirm. Opens it from the empty-state call to action
 *  unless `opener` names another (the Files-header New button). */
async function createDocument(
  name: string,
  type: "markdown" | "html" | "json",
  folder?: string,
  opener: "empty-state-new-document" | "files-new-document" = "empty-state-new-document"
): Promise<void> {
  await act(async () => {
    screen.getByTestId(opener).click();
  });
  await screen.findByTestId("new-document-dialog");
  fireEvent.change(screen.getByTestId("new-document-name"), { target: { value: name } });
  if (folder !== undefined) {
    fireEvent.change(screen.getByTestId("new-document-folder"), { target: { value: folder } });
  }
  if (type !== "markdown") {
    // Markdown is the only format on screen until "Other format…" is
    // disclosed (epic #406 Phase 3).
    if (screen.queryByTestId(`new-document-type-${type}`) === null) {
      fireEvent.click(screen.getByTestId("new-document-other-format"));
    }
    fireEvent.click(screen.getByTestId(`new-document-type-${type}`));
  }
  await act(async () => {
    screen.getByTestId("new-document-submit").click();
  });
}

function currentMode(): string | null {
  return (
    document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator") ??
    null
  );
}

afterEach(() => {
  cleanup();
  window.history.pushState(null, "", "/");
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
});

describe("new document — post-create refresh", () => {
  it("re-fetches the workspace listing so the new document has a row", async () => {
    const h = await renderEmptyWorkspace("refresh", "onboarding-prd.md", "# onboarding-prd\n");
    const before = h.listCalls();
    expect(before).toBeGreaterThan(0);

    await createDocument("onboarding-prd", "markdown");

    await waitFor(() => {
      expect(h.listCalls()).toBeGreaterThan(before);
    });
    // The refresh is only worth anything if the row actually appears — the
    // empty state must be gone, not merely re-rendered.
    const tree = screen.getByRole("tree", { name: "Files" });
    expect(await within(tree).findByText("onboarding-prd.md")).toBeTruthy();
  });

  it("dismisses the dialog and opens the document that was just created", async () => {
    const h = await renderEmptyWorkspace("openit", "onboarding-prd.md", "# onboarding-prd\n");
    await createDocument("onboarding-prd", "markdown");

    await waitFor(() => {
      expect(screen.queryByTestId("new-document-dialog")).toBeNull();
    });
    const docPath = `/v1/workspaces/${h.ws.ws}/docs/onboarding-prd.md`;
    await waitFor(() => {
      expect(h.calls).toContain(`GET ${docPath}`);
    });
    // No untitled buffer: the document is read only after it exists, so the
    // create PUT is necessarily the earlier of the two.
    expect(h.calls.indexOf(`PUT ${docPath}`)).toBeLessThan(h.calls.indexOf(`GET ${docPath}`));
    // And nothing was saved on the way in — the seed IS the first version.
    expect(h.calls.filter((c) => c === `PUT ${docPath}`)).toHaveLength(1);
  });

  // The root-level case above cannot catch this: folders default to
  // COLLAPSED, and a collapsed ancestor keeps its whole subtree out of the
  // DOM. A refresh that adds the row to the listing without opening the
  // folder leaves the user in the editor with their new file nowhere in the
  // pane — which is the whole point of the refresh.
  it("opens the destination folder so a nested document has a visible row", async () => {
    await renderEmptyWorkspace("nested", "drafts/plan.md", "# plan\n");

    await createDocument("plan", "markdown", "drafts");

    const tree = await screen.findByRole("tree", { name: "Files" });
    const folderRow = await waitFor(() => {
      const row = document.querySelector('[data-dm-folder-path="drafts"]');
      if (row === null) throw new Error("no drafts folder row yet");
      return row;
    });
    expect(folderRow.getAttribute("aria-expanded")).toBe("true");
    expect(await within(tree).findByText("plan.md")).toBeTruthy();
  });
});

// The user asked for a document; their next keystroke belongs in it. Nothing
// else in the app focuses an editor on open, so without the arrival hand-off
// focus sits on <body> — and for the empty-state call to action the opener
// the dialog would otherwise restore to has just been unmounted by the tree
// refresh, so there is nothing to fall back to either.
describe("new document — the caret arrives in the document", () => {
  it("focuses the prose surface of a new markdown document", async () => {
    await renderEmptyWorkspace("mdfocus", "onboarding-prd.md", "# onboarding-prd\n");
    await createDocument("onboarding-prd", "markdown");

    await waitFor(() => {
      expect(currentMode()).toBe("edit");
    });
    await waitFor(() => {
      const active = document.activeElement;
      expect(active).not.toBe(document.body);
      expect(active?.closest(".ProseMirror")).toBeTruthy();
    });
  });

  // storage#605: "cursor in the body". focus("end") alone leaves the caret at
  // the end of the seed heading, so the first keystroke extends the title.
  it("puts the caret in an empty paragraph under the seed heading, without dirtying the document", async () => {
    const h = await renderEmptyWorkspace("mdbody", "onboarding-prd.md", "# onboarding-prd\n");
    await createDocument("onboarding-prd", "markdown");

    await waitFor(() => {
      expect(currentMode()).toBe("edit");
    });
    await waitFor(() => {
      const editor = getPmEditor();
      expect(editor.state.selection.$from.parent.type.name).toBe("paragraph");
    });
    const editor = getPmEditor();
    expect(editor.state.doc.child(0).type.name).toBe("heading");
    await waitFor(() => {
      expect(document.activeElement?.closest(".ProseMirror")).toBeTruthy();
    });
    expect(getPmEditor().state.selection.$from.parent.type.name).toBe("paragraph");

    // Past the auto-save debounce (1500 ms): the arrival paragraph serializes
    // to the seed bytes, so nothing is saved and nothing reads as unsaved.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1800));
    });
    const docPath = `/v1/workspaces/${h.ws.ws}/docs/onboarding-prd.md`;
    expect(h.calls.filter((c) => c === `PUT ${docPath}`)).toHaveLength(1);
    expect(document.body.textContent ?? "").not.toContain("Edited");
  });

  it("focuses the code surface of a new JSON document", async () => {
    await renderEmptyWorkspace("jsonfocus", "config.json", "{}\n");
    await createDocument("config.json", "json");

    await waitFor(() => {
      expect(currentMode()).toBe("code");
    });
    await waitFor(() => {
      const active = document.activeElement;
      expect(active).not.toBe(document.body);
      expect(active?.closest(".cm-content")).toBeTruthy();
    });
  });
});

describe("new document — mode on arrival", () => {
  it("lands a new markdown document in Editing", async () => {
    await renderEmptyWorkspace("mdmode", "onboarding-prd.md", "# onboarding-prd\n");
    await createDocument("onboarding-prd", "markdown");

    await waitFor(() => {
      expect(currentMode()).toBe("edit");
    });
    expect(screen.getByRole("button", { name: "Edit" }).getAttribute("aria-pressed")).toBe(
      "true"
    );
  });

  it("the Files-header New button (files-new-document) also lands the new markdown document in Editing", async () => {
    await renderEmptyWorkspace("hdrnew", "notes.md", "# notes\n");
    await createDocument("notes", "markdown", undefined, "files-new-document");

    await waitFor(() => {
      expect(currentMode()).toBe("edit");
    });
  });

  it("an existing document opened after a create still opens in Read", async () => {
    await renderEmptyWorkspace("existing", "fresh.md", "# fresh\n", {
      path: "older.md",
      content: "# older\n\nBody.\n",
    });
    await createDocument("fresh", "markdown", undefined, "files-new-document");
    await waitFor(() => {
      expect(currentMode()).toBe("edit");
    });

    const tree = screen.getByRole("tree", { name: "Files" });
    await act(async () => {
      fireEvent.click(within(tree).getByText("older.md"));
    });
    // #1460 U4: the hidden CM6 buffer holds the same text, so read the PM
    // surface (the one a reader sees) rather than any text match.
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.textContent ?? "").toContain("Body.");
    });
    await waitFor(() => {
      expect(currentMode()).toBe("view");
    });
  });

  it("lands a new JSON document in Code — its only writable surface", async () => {
    await renderEmptyWorkspace("jsonmode", "config.json", "{}\n");
    await createDocument("config.json", "json");

    await waitFor(() => {
      expect(currentMode()).toBe("code");
    });
  });

  it("lands a new HTML document in Code — ADR-015 leaves it no prose editor", async () => {
    await renderEmptyWorkspace(
      "htmlmode",
      "brief.html",
      "<!doctype html>\n<html>\n  <head>\n    <title>brief</title>\n  </head>\n  <body>\n    <h1>brief</h1>\n  </body>\n</html>\n"
    );
    await createDocument("brief", "html");

    await waitFor(() => {
      expect(currentMode()).toBe("code");
    });
  });
});
