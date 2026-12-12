// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../src/connection/connection-store";

vi.mock("../src/workspaces/workspace-export", async (orig) => ({
  ...(await orig<typeof import("../src/workspaces/workspace-export")>()),
  downloadWorkspaceExport: vi.fn(),
}));

import { downloadWorkspaceExport } from "../src/workspaces/workspace-export";
import { TempStoreNotice } from "../src/settings/temp-store-notice";

const request: DaemonRequest = vi.fn(async () => new Response("{}"));

function summary(extra: Record<string, unknown>): WorkspaceSummary {
  return {
    ws: "W1",
    path: "scratch",
    state: "synced",
    syncEnabled: true,
    availability: "available",
    preexistingGitDetected: false,
    writesNotice: "x",
    ...extra,
  } as unknown as WorkspaceSummary;
}

const TEMP = { kind: "temp", durable: false, label: "temp:" };

afterEach(() => {
  cleanup();
  vi.mocked(downloadWorkspaceExport).mockReset();
});

describe("TempStoreNotice", () => {
  it("renders nothing for a durable workspace, with no fact, or with no summary", () => {
    const { container: a } = render(
      <TempStoreNotice request={request} summary={summary({ storage: { kind: "file", durable: true, label: "f" } })} />,
    );
    expect(a.innerHTML).toBe("");
    const { container: b } = render(<TempStoreNotice request={request} summary={summary({})} />);
    expect(b.innerHTML).toBe("");
    const { container: c } = render(<TempStoreNotice request={request} summary={undefined} />);
    expect(c.innerHTML).toBe("");
  });

  it("renders a standing banner whose Export calls downloadWorkspaceExport with the ws", async () => {
    vi.mocked(downloadWorkspaceExport).mockResolvedValue({ ok: false, message: "Not allowed here." });
    render(<TempStoreNotice request={request} summary={summary({ access: "owner", storage: TEMP })} />);
    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain("Temporary workspace: documents are not saved when the server stops.");
    expect(screen.queryByRole("button", { name: /dismiss|close/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Export (.zip)" }));
    expect(downloadWorkspaceExport).toHaveBeenCalledWith(request, "W1", "scratch");
    await waitFor(() => expect(screen.getByText("Not allowed here.")).toBeTruthy());
  });

  it("asks a non-exporter to find an owner or editor", () => {
    render(<TempStoreNotice request={request} summary={summary({ access: "shared", storage: TEMP })} />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Ask an owner or editor to export it.")).toBeTruthy();
  });

  it("does not carry one workspace's export outcome onto another", async () => {
    vi.mocked(downloadWorkspaceExport).mockResolvedValue({ ok: false, message: "Refused on A." });
    const { rerender } = render(<TempStoreNotice request={request} summary={summary({ access: "owner", storage: TEMP })} />);
    fireEvent.click(screen.getByRole("button", { name: "Export (.zip)" }));
    await screen.findByText("Refused on A.");
    rerender(<TempStoreNotice request={request} summary={summary({ ws: "W2", path: "other", access: "owner", storage: TEMP })} />);
    expect(screen.queryByText("Refused on A.")).toBeNull();
    expect((screen.getByRole("button", { name: "Export (.zip)" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
