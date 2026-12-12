// @vitest-environment jsdom
//
// Issues #1579 / #1580, web half: who is offered "Export workspace (.zip)",
// the request it fires, and that a refusal is shown in the host's own words.
// The shell wiring (landing button, palette row) is proved through <App/> in
// workspace-export-shell.test.tsx.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { EXPORT_OWNER_ONLY_MESSAGE, classifyError, type WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../src/connection/connection-store";
import {
  EXPORT_WORKSPACE_LABEL,
  canExportWorkspace,
  downloadWorkspaceExport,
  workspaceZipExportPath,
} from "../src/workspaces/workspace-export";
import { WorkspaceExportButton } from "../src/ui/workspace-export-button";
import { mswFetch } from "./msw-fetch";

const ORIGIN = "http://127.0.0.1:4545";
const WS = "01WSEXPORTAAAAAAAAAAAAAAAA";

function requestOf(fetchFn: ReturnType<typeof mswFetch>): DaemonRequest {
  return ((path: string, init?: RequestInit) => fetchFn(`${ORIGIN}${path}`, init)) as unknown as DaemonRequest;
}

/** The shared envelope the host answers for a code, built from the contracts. */
function envelope(code: "export_owner_only" | "not_found", message: string): Record<string, unknown> {
  const policy = classifyError(code);
  return { code, action: policy.action, message, retryable: policy.retryable };
}

function downloads() {
  const create = vi.fn(() => "blob:workspace");
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
  const clicked: HTMLAnchorElement[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this); });
  return { create, revoke, clicked };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("who is offered the workspace export", () => {
  // Built as typed values, not literals: the mirror reads `access` alone, and
  // a row carries more than that.
  const owner: Pick<WorkspaceSummary, "access" | "via"> = { access: "owner" };
  const viaRole: Pick<WorkspaceSummary, "access" | "via"> = { access: "shared", via: "role" };
  const viaGrant: Pick<WorkspaceSummary, "access" | "via"> = { access: "shared", via: "grant" };

  it("offers it on a workspace the caller owns", () => {
    expect(canExportWorkspace(owner)).toBe(true);
  });

  it("does not offer it on a shared workspace, by role or by grant", () => {
    expect(canExportWorkspace(viaRole)).toBe(false);
    expect(canExportWorkspace(viaGrant)).toBe(false);
  });

  it("offers nothing without a row", () => {
    expect(canExportWorkspace(undefined)).toBe(false);
    expect(canExportWorkspace(null)).toBe(false);
  });

  it("ignores the legacy second argument", () => {
    expect(canExportWorkspace(owner, { personal: false, adminAccess: "absent" })).toBe(true);
    expect(canExportWorkspace(viaRole, { personal: false, adminAccess: "present" })).toBe(false);
  });
});

describe("downloadWorkspaceExport", () => {
  it("GETs the zip export for the current version and saves it under the host's file name", async () => {
    const d = downloads();
    const seen: string[] = [];
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/export`, ({ request }) => {
        const url = new URL(request.url);
        seen.push(url.search);
        if (url.searchParams.get("format") !== "zip") return undefined;
        return new HttpResponse(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": 'attachment; filename="Team notes.zip"',
          },
        });
      })
    );
    const outcome = await downloadWorkspaceExport(requestOf(fetchFn), WS, "Team notes");
    expect(outcome).toEqual({ ok: true, filename: "Team notes.zip" });
    expect(seen).toEqual(["?format=zip"]);
    expect(d.clicked).toHaveLength(1);
    expect(d.clicked[0]?.download).toBe("Team notes.zip");
    expect(d.clicked[0]?.href).toBe("blob:workspace");
    expect(d.clicked[0]?.isConnected).toBe(false);
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ cache: "no-store" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(d.revoke).toHaveBeenCalledWith("blob:workspace");
  });

  it("names a past version on the request when one is given", () => {
    expect(workspaceZipExportPath(WS)).toBe(`/v1/workspaces/${WS}/export?format=zip`);
    expect(workspaceZipExportPath(WS, "v 7")).toBe(`/v1/workspaces/${WS}/export?format=zip&versionId=v%207`);
  });

  it("shows a limit refusal's detail, which names the workspace limit, instead of the per-document message", async () => {
    const policy = classifyError("payload_too_large");
    const detail = "This workspace has 70,000 files; one export zip holds at most 50,000.";
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/export`, () =>
        HttpResponse.json(
          {
            code: "payload_too_large",
            action: policy.action,
            message: "Document exceeds the size limit (1024 MB)",
            retryable: policy.retryable,
            detail,
          },
          { status: 413 }
        )
      )
    );
    expect(await downloadWorkspaceExport(requestOf(fetchFn), WS, "x")).toEqual({ ok: false, message: detail });
  });

  it("returns the host's own sentence for export_owner_only, and saves nothing", async () => {
    const d = downloads();
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/export`, () =>
        HttpResponse.json(envelope("export_owner_only", EXPORT_OWNER_ONLY_MESSAGE), { status: 403 })
      )
    );
    const outcome = await downloadWorkspaceExport(requestOf(fetchFn), WS, "Team notes");
    expect(outcome).toEqual({ ok: false, message: EXPORT_OWNER_ONLY_MESSAGE });
    expect(d.clicked).toHaveLength(0);
  });

  it("names the status when the failure carries no envelope, and the network when there was no answer", async () => {
    const plain = mswFetch(http.get(`*/v1/workspaces/${WS}/export`, () => new HttpResponse("boom", { status: 502 })));
    expect(await downloadWorkspaceExport(requestOf(plain), WS, "x")).toEqual({ ok: false, message: "Export failed (502)." });
    const offline: DaemonRequest = async () => {
      throw new TypeError("offline");
    };
    expect(await downloadWorkspaceExport(offline, WS, "x")).toEqual({
      ok: false,
      message: "Export failed — couldn't reach DraftMesh.",
    });
  });
});

describe("WorkspaceExportButton", () => {
  it("runs the export, shows progress, and prints a refusal as an alert", () => {
    const onExport = vi.fn();
    const view = render(<WorkspaceExportButton control={{ busy: false, error: null, onExport }} />);
    fireEvent.click(screen.getByRole("button", { name: EXPORT_WORKSPACE_LABEL }));
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();

    view.rerender(<WorkspaceExportButton control={{ busy: true, error: null, onExport }} />);
    expect((screen.getByRole("button", { name: "Exporting…" }) as HTMLButtonElement).disabled).toBe(true);

    view.rerender(<WorkspaceExportButton control={{ busy: false, error: EXPORT_OWNER_ONLY_MESSAGE, onExport }} />);
    expect(screen.getByRole("alert").textContent).toBe(EXPORT_OWNER_ONLY_MESSAGE);
  });
});
