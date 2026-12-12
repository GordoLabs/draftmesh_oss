// @vitest-environment jsdom
//
// Component integration tests for AccountControl — the Sign in / Sign out
// surface in the avatar menu, driven by the server's sign-in provider.
//
// Covered: provider `none` ("local") renders no button and no "Signed out";
// loading and error render nothing; identity comes from the session; Sign in
// navigates to /auth/login; sign-out is two-step, runs through the cloud auth
// store, and is held back when the open document cannot be saved; an expired
// session is surfaced; the control lives inside the one Account menu.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountControl, AccountIdentity } from "../src/ui/account-control";
import { SettingsMenu } from "../src/ui/settings-menu";
import type { CloudAuthState, CloudAuthStore } from "../src/workspaces/cloud-auth-store";

// ---------------------------------------------------------------------------
// Fakes — all getState() results are STABLE references (useSyncExternalStore
// requires it; a fresh literal per call is an infinite re-render).
// ---------------------------------------------------------------------------

function fakeCloudAuthStore(state: CloudAuthState, signOut = vi.fn()): CloudAuthStore {
  return {
    getState: () => state,
    subscribe: () => () => {},
    load: async () => {},
    signOut: signOut as unknown as CloudAuthStore["signOut"],
    markSessionExpired: () => {},
  };
}

const SIGNED_IN: Extract<CloudAuthState, { status: "signed_in" }> = {
  status: "signed_in",
  user: { id: "u_1", email: "dana@example.com", name: "Dana Reyes" },
  organizationId: "org_1",
  sessionExpired: false,
};

// ---------------------------------------------------------------------------
// Render helper
// ---------------------------------------------------------------------------

interface RenderOpts {
  cloudAuth?: CloudAuthStore;
  onSignedOut?: () => void;
  onBeforeSignOut?: () => Promise<boolean>;
}

async function renderControl(opts: RenderOpts = {}): Promise<void> {
  const cloudAuth =
    opts.cloudAuth ?? fakeCloudAuthStore({ status: "signed_out", sessionExpired: false });

  // Rendered as the header does: the identity item and the session button are
  // separate components reading the same store.
  await act(async () => {
    render(
      <>
        <AccountIdentity cloudAuthStore={cloudAuth} />
        <AccountControl
          cloudAuthStore={cloudAuth}
          {...(opts.onSignedOut !== undefined ? { onSignedOut: opts.onSignedOut } : {})}
          {...(opts.onBeforeSignOut !== undefined ? { onBeforeSignOut: opts.onBeforeSignOut } : {})}
        />
      </>
    );
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("provider `none` (status local)", () => {
  it("renders no Sign in, no Sign out and no 'Signed out', only the local line", async () => {
    await renderControl({
      cloudAuth: fakeCloudAuthStore({ status: "local", sessionExpired: false }),
    });

    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Sign in");
    expect(text).not.toContain("Sign out");
    expect(text).not.toContain("Signed out");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Local owner, no sign-in on this server")).toBeTruthy();
  });

  it("never surfaces 'Your session ended' — there is no session to end", async () => {
    await renderControl({
      cloudAuth: fakeCloudAuthStore({ status: "local", sessionExpired: true }),
    });

    expect(screen.queryByText("Your session ended")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("provider unknown (status loading / error)", () => {
  it.each(["loading", "error"] as const)("renders nothing while %s", async (status) => {
    await renderControl({
      cloudAuth: fakeCloudAuthStore({ status, sessionExpired: false }),
    });

    expect(screen.queryByRole("button")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(/Sign in|Sign out|Signed out|Local owner/);
  });
});

describe("a session provider", () => {
  it("signed_in shows the name and Sign out; confirming calls the store's signOut", async () => {
    const signOut = vi.fn(async () => {});
    await renderControl({ cloudAuth: fakeCloudAuthStore(SIGNED_IN, signOut) });

    expect(screen.getByText("Dana Reyes")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in to DraftMesh" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign out of DraftMesh" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm sign-out" }));
    });
    expect(signOut).toHaveBeenCalledOnce();
  });

  it("signed_out shows Sign in and no Sign out", async () => {
    await renderControl({
      cloudAuth: fakeCloudAuthStore({ status: "signed_out", sessionExpired: false }),
    });

    expect(screen.getByRole("button", { name: "Sign in to DraftMesh" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign out of DraftMesh" })).toBeNull();
  });
});

describe("the session cookie", () => {
  it("shows the AuthKit user", async () => {
    await renderControl({
      cloudAuth: fakeCloudAuthStore({
        status: "signed_in",
        user: { id: "u_1", email: "dana@example.com", name: "Dana Reyes" },
        organizationId: "org_1",
        sessionExpired: false,
      }),
    });

    expect(screen.getByText("Dana Reyes")).toBeTruthy();
  });

  it("Sign in navigates to /auth/login and opens no dialog", async () => {
    const assign = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, assign },
    });

    await renderControl({
      cloudAuth: fakeCloudAuthStore({ status: "signed_out", sessionExpired: false }),
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in to DraftMesh" }));
    });

    expect(assign).toHaveBeenCalledWith("/auth/login");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("sign-out goes through the cloud auth store", async () => {
    const signOut = vi.fn(async () => {});
    const onSignedOut = vi.fn();
    await renderControl({
      cloudAuth: fakeCloudAuthStore(
        {
          status: "signed_in",
          user: { id: "u_1", email: "dana@example.com", name: null },
          organizationId: "org_1",
          sessionExpired: false,
        },
        signOut
      ),
      onSignedOut,
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign out of DraftMesh" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm sign-out" }));
    });

    expect(signOut).toHaveBeenCalledOnce();
    expect(onSignedOut).toHaveBeenCalledOnce();
  });

  it("surfaces an expired session", async () => {
    await renderControl({
      cloudAuth: fakeCloudAuthStore({ status: "signed_out", sessionExpired: true }),
    });

    expect(screen.getByText("Your session ended")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in to DraftMesh" })).toBeTruthy();
  });

  it("keeps the session when the document cannot be saved before sign-out", async () => {
    const signOut = vi.fn(async () => {});
    const onSignedOut = vi.fn();
    await renderControl({
      cloudAuth: fakeCloudAuthStore(SIGNED_IN, signOut),
      onSignedOut,
      onBeforeSignOut: async () => false,
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign out of DraftMesh" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm sign-out" }));
    });

    expect(signOut).not.toHaveBeenCalled();
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe("Save your edits before signing out");
  });

  it("Cancel abandons the confirm without signing out", async () => {
    const signOut = vi.fn(async () => {});
    await renderControl({ cloudAuth: fakeCloudAuthStore(SIGNED_IN, signOut) });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign out of DraftMesh" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });

    expect(signOut).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Sign out of DraftMesh" })).toBeTruthy();
  });

  it("never renders 'Unknown' when the user has no display name", async () => {
    await renderControl({
      cloudAuth: fakeCloudAuthStore({ ...SIGNED_IN, user: { id: "u_1", email: "dana@example.com", name: null } }),
    });

    expect(screen.getByText("dana@example.com")).toBeTruthy();
    expect(screen.queryByText("Unknown")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Scenario 8 (#406 Phase 3): where this control actually lives
// ---------------------------------------------------------------------------
//
// The header strip this component was built for is gone. There is one anchor
// in the bar — the avatar — and AccountControl renders as a full-width row in
// the Account panel's YOU section, directly under the identity block. The
// scenarios above drive the component in isolation and still hold; these pin
// the PLACEMENT, so a future header change cannot quietly orphan sign-out.

describe("scenario 8: AccountControl inside the one Account menu (#406 Phase 3)", () => {
  function renderMenu(signOut = vi.fn(async () => {})): void {
    render(
      <SettingsMenu
        account={{ displayName: "Maya Goldberg", email: "maya@example.com" }}
        accountControl={{
          cloudAuthStore: fakeCloudAuthStore(
            {
              status: "signed_in",
              user: { id: "u_2", email: "maya@example.com", name: "Maya Goldberg" },
              organizationId: "org_1",
              sessionExpired: false,
            },
            signOut
          ),
        }}
      />
    );
  }

  it("puts Sign out inside the Account panel, and nothing but the avatar in the bar", () => {
    renderMenu();

    // The bar: the avatar, and no session control loose beside it.
    expect(screen.getByRole("button", { name: "Account menu" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign out of DraftMesh" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    const panel = screen.getByRole("dialog", { name: "Account" });
    expect(within(panel).getByRole("button", { name: "Sign out of DraftMesh" })).toBeTruthy();
  });

  it("runs the two-step confirm inline in the panel", async () => {
    const signOut = vi.fn(async () => {});
    renderMenu(signOut);

    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    const panel = screen.getByRole("dialog", { name: "Account" });

    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "Sign out of DraftMesh" }));
    });
    expect(within(panel).getByText("Sign out?")).toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "Confirm sign-out" }));
    });
    expect(signOut).toHaveBeenCalledOnce();
  });

  it("the command palette's Sign out opens the menu with the confirm already armed", async () => {
    const signOut = vi.fn(async () => {});
    renderMenu(signOut);

    await act(async () => {
      window.dispatchEvent(new CustomEvent("dm-palette-sign-out"));
    });

    const panel = screen.getByRole("dialog", { name: "Account" });
    expect(within(panel).getByRole("button", { name: "Confirm sign-out" })).toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();
  });
});
