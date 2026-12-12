// @vitest-environment jsdom
//
// SettingsMount (P5 shell-wiring). Invariants asserted here:
//   1. Every caller (an owner here) gets the four sections, in order.
//   2. Choosing a section writes ?settings=<id> (replacing the current entry:
//      only opening Settings pushes), and the route hook re-renders the panel.
//   3. "← Back to documents" clears the param; one browser Back from any
//      section leaves Settings.
//   4. The Policy section opens on the shell's selected workspace.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../src/connection/connection-store";
import { createCloudAuthStore, type CloudAuthStore } from "../src/workspaces/cloud-auth-store";
import { SettingsMount } from "../src/settings/settings-mount";
import { useSettingsRoute } from "../src/settings/settings-route";
import { wsSummary } from "./helpers";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const ME = { id: "m-me", email: "me@example.com", displayName: "Me Owner", role: "owner", disabled: false, createdAt: 1 };
const WS_A = wsSummary({ ws: "01WSMOUNTAAAAAAAAAAAAAAAAA", path: "/srv/alpha" });
const WS_B = wsSummary({ ws: "01WSMOUNTBBBBBBBBBBBBBBBBB", path: "/srv/beta" });

function makeRequest() {
  return vi.fn(async (path: string) => {
    if (path === "/v1/identity") return json({ principalId: ME.id, displayName: ME.displayName });
    if (path === "/v1/instance/members") return json({ members: [ME] });
    if (path.startsWith("/v1/instance/agents")) return json({ agents: [] });
    if (path.startsWith("/v1/instance/tokens")) return json({ tokens: [] });
    return json({ code: "not_found", message: "Not found." }, 404);
  });
}

function Harness(props: {
  request: DaemonRequest;
  auth: CloudAuthStore;
  workspaces: readonly WorkspaceSummary[];
  selectedWs: string | null;
}) {
  const section = useSettingsRoute();
  if (section === null) return <p>documents</p>;
  return (
    <SettingsMount
      request={props.request}
      cloudAuthStore={props.auth}
      workspaces={props.workspaces}
      selectedWs={props.selectedWs}
      active={section}
    />
  );
}

async function localAuth(): Promise<CloudAuthStore> {
  const auth = createCloudAuthStore(async () => json({ code: "not_found" }, 404));
  await auth.load();
  return auth;
}

function navButtons(): string[] {
  const nav = screen.getByRole("navigation", { name: "Settings sections" });
  return within(nav)
    .getAllByRole("button")
    .map((b) => b.textContent ?? "")
    .filter((t) => t !== "← Back to documents");
}

beforeEach(() => {
  window.history.pushState(null, "", "/?openWs=x");
  window.history.pushState(null, "", "/?openWs=x&settings=members");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

describe("SettingsMount", () => {
  it("an owner gets the four sections; Agents writes ?settings=agents; Back to documents clears it", async () => {
    const request = makeRequest();
    render(
      <Harness request={request as unknown as DaemonRequest} auth={await localAuth()} workspaces={[WS_A]} selectedWs={WS_A.ws} />
    );
    expect(navButtons()).toEqual(["Members", "Agents", "Policy", "Storage"]);
    // The caller loads in the mount itself.
    await waitFor(() => expect(request.mock.calls.some(([p]) => p === "/v1/identity")).toBe(true));

    const before = window.history.length;
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    const params = new URLSearchParams(window.location.search);
    expect(params.get("settings")).toBe("agents");
    expect(params.get("openWs")).toBe("x");
    expect(window.history.length).toBe(before);
    expect(await screen.findByRole("heading", { name: "Agents" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Agents" }).getAttribute("aria-current")).toBe("page");

    fireEvent.click(screen.getByRole("button", { name: "← Back to documents" }));
    expect(new URLSearchParams(window.location.search).has("settings")).toBe(false);
    expect(new URLSearchParams(window.location.search).get("openWs")).toBe("x");
    expect(screen.getByText("documents")).toBeTruthy();
  });

  it("a section switch replaces, so one browser Back leaves Settings", async () => {
    render(
      <Harness request={makeRequest() as unknown as DaemonRequest} auth={await localAuth()} workspaces={[WS_A]} selectedWs={null} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Storage" }));
    expect(screen.getByRole("button", { name: "Storage" }).getAttribute("aria-current")).toBe("page");

    await act(async () => {
      window.history.back();
    });
    await waitFor(() => expect(screen.getByText("documents")).toBeTruthy());
    expect(new URLSearchParams(window.location.search).has("settings")).toBe(false);
  });

  it("Policy opens on the shell's selected workspace", async () => {
    window.history.pushState(null, "", "/?settings=policy");
    const request = makeRequest();
    render(
      <Harness
        request={request as unknown as DaemonRequest}
        auth={await localAuth()}
        workspaces={[WS_A, WS_B]}
        selectedWs={WS_B.ws}
      />
    );
    await waitFor(() =>
      expect(request.mock.calls.some(([p]) => String(p).includes(`/v1/workspaces/${WS_B.ws}/`))).toBe(true)
    );
    expect(request.mock.calls.some(([p]) => String(p).includes(`/v1/workspaces/${WS_A.ws}/`))).toBe(false);
  });
});
