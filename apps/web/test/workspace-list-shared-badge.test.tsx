// @vitest-environment jsdom
//
// The capability label (formerly the "Shared" badge). On this server
// `access: "shared"` means the caller's role here is comment-only or below —
// it never means someone shared the workspace. So a row says what the caller
// can do: "Can comment", "Can suggest" or "View only", and nothing for an
// edit-level row. The wire half (the fields surviving parseWorkspaceList)
// lives in workspaces-store.test.ts.

import { describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach } from "vitest";
import { WorkspaceList, capabilityLabel } from "../src/ui/workspace-list";
import { wsSummary } from "./helpers";

afterEach(cleanup);

describe("workspace list capability label", () => {
  it("labels each limited row with what the caller can do, and never says Shared", () => {
    const owned = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", path: "/Users/maya/notes" });
    const editor = wsSummary({
      ws: "01WSBBBBBBBBBBBBBBBBBBBBBB",
      path: "/Users/maya/plans",
      access: "owner",
    });
    const commenter = wsSummary({
      ws: "01WSCCCCCCCCCCCCCCCCCCCCCC",
      path: "Compound Interest Calculator",
      access: "shared",
      via: "role",
      workspaceCapability: "comment",
    });
    const suggester = wsSummary({
      ws: "01WSDDDDDDDDDDDDDDDDDDDDDD",
      path: "Roadmap",
      access: "shared",
      via: "role",
      workspaceCapability: "suggest",
    });
    const viewer = wsSummary({
      ws: "01WSEEEEEEEEEEEEEEEEEEEEEE",
      path: "Handbook",
      access: "shared",
      via: "role",
      workspaceCapability: "view",
    });

    render(
      <WorkspaceList
        workspaces={[owned, editor, commenter, suggester, viewer]}
        selectedWs={null}
        onSelectWs={() => undefined}
      />
    );

    const rows = screen.getAllByRole("option");
    expect(rows).toHaveLength(5);
    expect(screen.queryByText("Shared")).toBeNull();
    // Meaning carried by the word itself (never color alone).
    expect(within(rows[0]!).queryByText(/Can comment|Can suggest|View only/)).toBeNull();
    expect(within(rows[1]!).queryByText(/Can comment|Can suggest|View only/)).toBeNull();
    expect(within(rows[2]!).getByText("Can comment")).toBeTruthy();
    expect(within(rows[3]!).getByText("Can suggest")).toBeTruthy();
    expect(within(rows[4]!).getByText("View only")).toBeTruthy();
    // The name still renders alongside the label.
    expect(within(rows[2]!).getByText("Compound Interest Calculator")).toBeTruthy();
  });

  it("renders no label for a limited row whose capability the host did not send", () => {
    render(
      <WorkspaceList
        workspaces={[wsSummary({ ws: "01WSFFFFFFFFFFFFFFFFFFFFFF", path: "Notes", access: "shared" })]}
        selectedWs={null}
        onSelectWs={() => undefined}
      />
    );
    const row = screen.getByRole("option");
    expect(within(row).queryByText(/Shared|Can comment|Can suggest|View only/)).toBeNull();
  });

  it("maps every capability to its label", () => {
    expect(capabilityLabel({ workspaceCapability: "comment" })).toBe("Can comment");
    expect(capabilityLabel({ workspaceCapability: "suggest" })).toBe("Can suggest");
    expect(capabilityLabel({ workspaceCapability: "view" })).toBe("View only");
    expect(capabilityLabel({ workspaceCapability: "edit" })).toBeNull();
    expect(capabilityLabel({})).toBeNull();
  });

  it("draws no link-request badge and no scheduled-deletion chip", () => {
    const row = {
      ...wsSummary({ ws: "01WSGGGGGGGGGGGGGGGGGGGGGG", path: "Plans" }),
      linkRequests: [
        {
          id: "r1",
          relation: "part_of",
          direction: "parent",
          role: "consenter",
          counterpart: { ws: "x", name: "X", kind: null, reachable: true },
          requestedBy: { principalId: "p", display: "P" },
          requestedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      deletionScheduledFor: "2026-12-02T09:00:00.000Z",
    } as unknown as ReturnType<typeof wsSummary>;
    render(<WorkspaceList workspaces={[row]} selectedWs={null} onSelectWs={() => undefined} />);
    expect(document.querySelector("[data-dm-link-request-badge]")).toBeNull();
    expect(document.querySelector("[data-dm-deletion-scheduled]")).toBeNull();
    expect(screen.queryByText(/request/)).toBeNull();
  });
});
