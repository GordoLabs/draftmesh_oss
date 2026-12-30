// @vitest-environment jsdom
//
// Importing a workspace from an exported zip: reading the picked file, the
// request, and the dialog in its import mode. The zips are written by the
// export itself (writeWorkspaceArchive), so the reader is held to the real format.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKSPACE_EXPORT_MANIFEST_PATH, writeWorkspaceArchive } from "@draftmesh/engine/export/workspace-archive";
import { zipSync } from "fflate";
import type { DaemonRequest } from "../src/connection/connection-store";
import { NewWorkspaceDialog } from "../src/ui/new-workspace-dialog";
import { WorkspacePickerModal } from "../src/ui/workspace-picker-modal";
import type { CreateWorkspaceResult } from "../src/workspaces/cloud-workspace-create";
import {
  IMPORT_WORKSPACE_LABEL,
  importWorkspaceZip,
  inspectWorkspaceZip,
  type WorkspaceZipImporter,
} from "../src/workspaces/workspace-import";
import type { WorkspacesStore } from "../src/workspaces/workspaces-store";
import { wsSummary } from "./helpers";
import { mswFetch } from "./msw-fetch";
import { goToLastStep, press, typeWorkspaceName } from "./new-workspace-flow";

const WS = "01WSIMPORTAAAAAAAAAAAAAAAA";
const text = new TextEncoder();

/** A picked file. This jsdom's Blob may lack `arrayBuffer`, which every browser has. */
function fileOf(bytes: Uint8Array, name: string): File {
  const file = new File([bytes as BlobPart], name, { type: "application/zip" });
  Object.defineProperty(file, "slice", {
    value: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
  });
  return file;
}

async function exportedZip(name: string, files: Record<string, string>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  await writeWorkspaceArchive({
    workspaceId: "01OLD",
    workspaceName: name,
    versionId: "v1",
    exportedAt: "2026-12-30T10:00:00.000Z",
    files: Object.keys(files).sort().map((path) => ({ path, bytes: null })),
    read: async (path) => files[path]!,
    write: (chunk) => void chunks.push(chunk.slice()),
    maxContentBytes: 1024 * 1024,
  });
  return new Uint8Array(Buffer.concat(chunks));
}

afterEach(cleanup);

describe("inspectWorkspaceZip", () => {
  it("reads the workspace's name and counts its files in a real export", async () => {
    // Long enough that the record is deflated, as a real one is.
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`notes/${i}.md`, `# ${i}\n`]));
    const file = fileOf(await exportedZip("Café plans", files), "caf-plans-v1.zip");
    expect(await inspectWorkspaceZip(file)).toEqual({
      ok: true,
      zip: { file, suggestedName: "Café plans", fileCount: 30 },
    });
  });

  it("names a hand-made zip after its file, and counts only what an import can take", async () => {
    const bytes = zipSync({ "a.md": text.encode("# A"), "run.exe": text.encode("x"), ".git/b.md": text.encode("x") });
    const result = await inspectWorkspaceZip(fileOf(bytes, "My notes.ZIP"));
    expect(result).toMatchObject({ ok: true, zip: { suggestedName: "My notes", fileCount: 1 } });
  });

  it("refuses a file that is no zip, a cut-off zip, an empty export and an unknown record", async () => {
    const whole = await exportedZip("Plans", { "a.md": "# A" });
    const cases: [Uint8Array, RegExp][] = [
      [text.encode("hello"), /isn’t a zip/],
      [whole.slice(0, whole.length - 30), /isn’t a zip/],
      [new Uint8Array(0), /isn’t a zip/],
      [await exportedZip("Plans", {}), /holds no documents/],
      [zipSync({ "a.md": text.encode("# A"), [WORKSPACE_EXPORT_MANIFEST_PATH]: text.encode('{"version":2}') }), /export record/],
    ];
    for (const [bytes, message] of cases) {
      expect(await inspectWorkspaceZip(fileOf(bytes, "x.zip"))).toEqual({ ok: false, message: expect.stringMatching(message) });
    }
  });
});

describe("importWorkspaceZip", () => {
  const file = new File(["zip"], "x.zip");
  const run = (resolver: () => Response, signal = new AbortController().signal) => {
    const fetchFn = mswFetch(http.post(`*/v1/workspaces/${WS}/import`, resolver));
    const request = vi.fn<DaemonRequest>((path, init) =>
      fetchFn(`http://127.0.0.1:4545${path}`, {
        ...(init?.method !== undefined ? { method: init.method } : {}),
        ...(init?.signal !== undefined ? { signal: init.signal } : {}),
        body: "zip",
      })
    );
    return { request, outcome: importWorkspaceZip(request, WS, file, signal) };
  };

  it("posts the file itself and says what was left out", async () => {
    const { request, outcome } = run(() =>
      HttpResponse.json({
        versionId: "v1",
        imported: ["a.md", "b.md"],
        skipped: [{ path: "c.md", reason: "corrupt" }, { path: "d.json", reason: "invalid_content", detail: "not JSON" }],
      })
    );
    expect(await outcome).toEqual({
      ok: true,
      imported: 2,
      skipped: [{ path: "c.md", message: "damaged in the zip" }, { path: "d.json", message: "not JSON" }],
    });
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      fileBody: file,
    });
  });

  it("shows the server's own reason, and names a proxy's size limit", async () => {
    const busy = run(() =>
      HttpResponse.json(
        { code: "rate_limited", action: "backoff_retry", message: "Too many requests", retryable: true, detail: "another workspace import is running on this server; try again shortly" },
        { status: 429 }
      )
    );
    expect(await busy.outcome).toEqual({
      ok: false,
      message: "Another workspace import is running on this server; try again shortly.",
    });
    const proxy = run(() => new HttpResponse("<html>", { status: 413 }));
    expect(await proxy.outcome).toMatchObject({ ok: false, message: expect.stringContaining("proxy") });
  });

  it("tells a stopped import from a lost connection", async () => {
    const abort = new AbortController();
    abort.abort();
    const failing: DaemonRequest = async () => {
      throw new TypeError("failed");
    };
    expect(await importWorkspaceZip(failing, WS, file, abort.signal)).toEqual({ ok: false, message: "You stopped the import." });
    expect(await importWorkspaceZip(failing, WS, file, new AbortController().signal)).toMatchObject({
      message: expect.stringContaining("connection was lost"),
    });
  });
});

describe("NewWorkspaceDialog importing", () => {
  async function open(importZip: WorkspaceZipImporter) {
    const create = vi.fn(async (): Promise<CreateWorkspaceResult> => ({ ok: true, workspace: wsSummary({ ws: WS }) }));
    const createDoc = vi.fn();
    const onCreated = vi.fn();
    const importer = vi.fn(importZip);
    render(
      <NewWorkspaceDialog
        importZip={importer}
        creator={{ create, uploadDoc: vi.fn() }}
        docCreator={{ createDoc }}
        onCreated={onCreated}
        onClose={vi.fn()}
      />
    );
    return { create, createDoc, onCreated, importer };
  }

  async function pick(file: File): Promise<void> {
    const input = screen.getByTestId("workspace-zip-input");
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => {
      fireEvent.change(input);
    });
  }

  const nextButton = () => screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;

  it("creates the workspace under the zip's name, sends the zip, writes no scaffold and opens it", async () => {
    const h = await open(async () => ({ ok: true, imported: 1, skipped: [] }));
    expect(screen.getByRole("dialog", { name: "Import workspace" })).toBeTruthy();
    expect(nextButton().disabled).toBe(true);
    const file = fileOf(await exportedZip("Plans", { "a.md": "# A" }), "plans-v1.zip");
    await pick(file);
    const name = (await screen.findByRole("textbox", { name: "Workspace name" })) as HTMLInputElement;
    expect(name.value).toBe("Plans");
    expect(document.activeElement).toBe(name);
    await typeWorkspaceName("Plans copy");
    await press("Next");
    fireEvent.click(screen.getByRole("radio", { name: "Dashboard" }));
    await goToLastStep();
    expect(screen.getByLabelText("Summary").textContent).toContain("plans-v1.zip, 1 file");
    expect(h.create).not.toHaveBeenCalled();
    await press("Import");
    expect(h.create).toHaveBeenCalledWith("Plans copy", undefined, { kind: "dashboard" });
    expect(h.importer).toHaveBeenCalledWith(WS, file, expect.any(AbortSignal));
    expect(h.createDoc).not.toHaveBeenCalled();
    expect(h.onCreated).toHaveBeenCalledWith(WS);
  });

  it("a bad file is refused on its step, before any workspace exists", async () => {
    const h = await open(async () => ({ ok: true, imported: 1, skipped: [] }));
    await pick(fileOf(await exportedZip("Plans", { "a.md": "# A" }), "plans.zip"));
    await pick(fileOf(text.encode("nope"), "nope.zip"));
    expect((await screen.findByRole("alert")).textContent).toContain("isn’t a zip");
    expect(nextButton().disabled).toBe(true);
    expect(h.create).not.toHaveBeenCalled();
  });

  it("a failed import can be sent again into the same workspace", async () => {
    let calls = 0;
    const h = await open(async () =>
      ++calls === 1 ? { ok: false, message: "Server busy." } : { ok: true, imported: 1, skipped: [{ path: "b.md", message: "too large" }] }
    );
    await pick(fileOf(await exportedZip("Plans", { "a.md": "# A" }), "plans.zip"));
    await goToLastStep();
    await press("Import");
    expect(screen.getByRole("alert").textContent).toBe("Server busy.");
    expect(h.onCreated).not.toHaveBeenCalled();
    await press("Try again");
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.importer).toHaveBeenCalledTimes(2);
    // Something was left out: it is read before the dialog goes.
    expect(within(screen.getByRole("list", { name: "Files left out" })).getByText("b.md: too large")).toBeTruthy();
    expect(h.onCreated).not.toHaveBeenCalled();
    await press("Done");
    expect(h.onCreated).toHaveBeenCalledWith(WS);
  });

  it("Stop importing aborts the upload and leaves the way on", async () => {
    const h = await open(
      (_ws, _file, signal) =>
        new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, message: "You stopped the import." })))
    );
    await pick(fileOf(await exportedZip("Plans", { "a.md": "# A" }), "plans.zip"));
    await goToLastStep();
    await press("Import");
    await press("Stop importing");
    expect(screen.getByRole("alert").textContent).toBe("You stopped the import.");
    await press("Open workspace");
    expect(h.onCreated).toHaveBeenCalledWith(WS);
  });
});

describe("where the import is offered", () => {
  it("is in the workspace switcher when a workspace can be created", async () => {
    const state = { status: "ready", workspaces: [], refreshing: false };
    const store = { getState: () => state, subscribe: () => () => {}, load: async () => {} } as unknown as WorkspacesStore;
    const onImportWorkspace = vi.fn();
    const props = { workspacesStore: store, selectedWs: null, onSelectWs: vi.fn(), onClose: vi.fn() };
    const view = render(<WorkspacePickerModal {...props} onNewWorkspace={vi.fn()} onImportWorkspace={onImportWorkspace} />);
    fireEvent.click(screen.getByRole("button", { name: IMPORT_WORKSPACE_LABEL }));
    expect(onImportWorkspace).toHaveBeenCalledTimes(1);
    view.rerender(<WorkspacePickerModal {...props} />);
    await waitFor(() => expect(screen.queryByRole("button", { name: IMPORT_WORKSPACE_LABEL })).toBeNull());
  });
});
