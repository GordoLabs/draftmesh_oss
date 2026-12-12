// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../src/connection/connection-store";

vi.mock("../src/workspaces/workspace-export", async (orig) => ({
  ...(await orig<typeof import("../src/workspaces/workspace-export")>()),
  downloadWorkspaceExport: vi.fn(),
}));

import { downloadWorkspaceExport } from "../src/workspaces/workspace-export";
import { StorageSection } from "../src/settings/storage-section";

const request: DaemonRequest = vi.fn(async () => new Response("{}"));

function row(ws: string, path: string, extra: Record<string, unknown> = {}): WorkspaceSummary {
  return {
    ws,
    path,
    state: "synced",
    syncEnabled: true,
    availability: "available",
    preexistingGitDetected: false,
    writesNotice: `Saved by this DraftMesh server (${path}).`,
    ...extra,
  } as unknown as WorkspaceSummary;
}

const temp = (access: "owner" | "shared") =>
  row("W1", "scratch", { access, storage: { kind: "temp", durable: false, label: "temp:" } });

afterEach(() => {
  cleanup();
  vi.mocked(downloadWorkspaceExport).mockReset();
});

function rowOf(ws: string): HTMLElement {
  return document.querySelector(`[data-dm-storage-row="${ws}"]`) as HTMLElement;
}

describe("StorageSection", () => {
  it("shows a temp row as not saved, with the notice and an Export button for an owner", async () => {
    vi.mocked(downloadWorkspaceExport).mockResolvedValue({ ok: false, message: "Export refused by policy." });
    render(<StorageSection request={request} workspaces={[temp("owner")]} />);
    const r = within(rowOf("W1"));
    expect(r.getByText("Temporary (memory)")).toBeTruthy();
    expect(r.getByText("No, lost on restart")).toBeTruthy();
    expect(screen.getByText(/Not saved: this workspace is held in memory/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Export workspace (.zip)" }));
    expect(downloadWorkspaceExport).toHaveBeenCalledWith(request, "W1", "scratch");
    await waitFor(() => expect(screen.getByText("Export refused by policy.")).toBeTruthy());
  });

  it("offers no Export button on a shared temp row", () => {
    render(<StorageSection request={request} workspaces={[temp("shared")]} />);
    expect(screen.getByText(/Not saved:/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("An owner or editor can export it.")).toBeTruthy();
  });

  it("shows a file row as Folder with the label verbatim and no notice", () => {
    const label = "file://data/<ws>?x=1";
    render(
      <StorageSection
        request={request}
        workspaces={[row("W2", "notes", { access: "owner", storage: { kind: "file", durable: true, label } })]}
      />,
    );
    const r = within(rowOf("W2"));
    expect(r.getByText("Folder")).toBeTruthy();
    expect(r.getByText(label)).toBeTruthy();
    expect(r.getByText("Yes")).toBeTruthy();
    expect(screen.queryByText(/Not saved:/)).toBeNull();
  });

  it("shows a row without a fact as — with the writesNotice", () => {
    render(<StorageSection request={request} workspaces={[row("W3", "legacy")]} />);
    const r = within(rowOf("W3"));
    expect(r.getAllByText("—")).toHaveLength(2);
    expect(r.getByText("Saved by this DraftMesh server (legacy).")).toBeTruthy();
  });

  it("sorts rows by display name and has no edit controls", () => {
    render(
      <StorageSection
        request={request}
        workspaces={[
          row("W5", "zeta", { storage: { kind: "s3", durable: true, label: "s3://bucket" } }),
          row("W4", "alpha", { storage: { kind: "github", durable: true, label: "github:o/r" } }),
        ]}
      />,
    );
    const order = [...document.querySelectorAll("[data-dm-storage-row]")].map((e) => e.getAttribute("data-dm-storage-row"));
    expect(order).toEqual(["W4", "W5"]);
    expect(screen.getByText("S3-compatible bucket")).toBeTruthy();
    expect(screen.getByText("GitHub repository")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
