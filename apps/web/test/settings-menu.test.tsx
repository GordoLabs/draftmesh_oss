// @vitest-environment jsdom
//
// Unit tests for SettingsMenu — the one avatar menu, reduced to four things:
// You (identity, host, AccountControl) · Settings · Help & user guide · the
// version line. Invariants asserted here:
//
//   1. The menu holds Settings and Help and none of the removed rows.
//   2. Settings closes the menu and routes to `?settings=members`.
//   3. The local display-name editor appears only where there is no account.
//   4. Under provider `none` nothing reads "Signed out" or "Sign in".
//   5. Escape closes and returns focus to the avatar; arrows walk the rows.
//   6. `dm-open-help` (ui/help-link.tsx) opens the guide at its topic.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsMenu } from "../src/ui/settings-menu";
import { HELP_OPEN_EVENT } from "../src/ui/help-link";
import { readSettingsRoute, SETTINGS_ROUTE_EVENT } from "../src/settings/settings-route";
import type { IdentityStore, IdentityState, CurrentPrincipal } from "../src/workspaces/identity-store";
import type { CloudAuthState, CloudAuthStore } from "../src/workspaces/cloud-auth-store";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // Settings pushes `?settings=`; later tests must start from a clean address.
  window.history.replaceState(null, "", "/");
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makePrincipal(overrides?: Partial<CurrentPrincipal>): CurrentPrincipal {
  return {
    principalId: "p-test",
    displayName: "Alice",
    email: "alice@example.com",
    principalKind: "user",
    ...overrides,
  };
}

function makeIdentityStore(initialState: IdentityState): IdentityStore {
  let state = initialState;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    load: vi.fn<IdentityStore["load"]>().mockResolvedValue(undefined),
    _setState: (next: IdentityState) => {
      state = next;
      listeners.forEach((fn) => fn());
    },
  } as unknown as IdentityStore;
}

/** getState() returns ONE stable reference (useSyncExternalStore requires it). */
function cloudAuthStore(state: CloudAuthState): CloudAuthStore {
  return {
    getState: () => state,
    subscribe: () => () => {},
    load: async () => {},
    signOut: vi.fn(async () => {}) as unknown as CloudAuthStore["signOut"],
    markSessionExpired: () => {},
  };
}

/** The one anchor. Everything in this suite opens through it. */
function avatar(): HTMLElement {
  return screen.getByRole("button", { name: "Account menu" });
}

function openMenu(): HTMLElement {
  fireEvent.click(avatar());
  return screen.getByRole("dialog", { name: "Account" });
}

// ---------------------------------------------------------------------------
// 1. Four things, and nothing else
// ---------------------------------------------------------------------------

describe("SettingsMenu: the four-row menu", () => {
  it("holds Settings and Help, and none of the removed rows", () => {
    render(
      <SettingsMenu
        account={{ displayName: "Ada Lovelace", email: "ada@example.com" }}
        accountControl={{
          cloudAuthStore: cloudAuthStore({
            status: "signed_in",
            user: { id: "u_1", email: "ada@example.com", name: "Ada Lovelace" },
            organizationId: "install_1",
            sessionExpired: false,
          }),
        }}
        buildLabel="0.3.11+01234567"
      />
    );
    const panel = openMenu();

    expect(within(panel).getByRole("button", { name: "Settings" })).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Help & user guide" })).toBeTruthy();
    const text = panel.textContent ?? "";
    for (const gone of ["Administration", "Billing", "Organization", "API tokens", "Report a bug", "Tutorials", "phone layout"]) {
      expect(text).not.toContain(gone);
    }
    expect(panel.querySelector("[data-dm-tour]")).toBeNull();
    expect(document.querySelector("[data-dm-tour]")).toBeNull();
  });

  it("shows the build in the version line, and no version line without one", () => {
    render(<SettingsMenu buildLabel="0.3.11+01234567" />);
    expect(within(openMenu()).getByText("DraftMesh 0.3.11+01234567")).toBeTruthy();
    cleanup();

    render(<SettingsMenu />);
    expect(within(openMenu()).queryByText(/^DraftMesh /)).toBeNull();
  });

  it("carries the NAME and nothing else in the bar", () => {
    render(
      <SettingsMenu
        account={{ displayName: "Ada Lovelace", email: "ada@example.com" }}
        accountHost="127.0.0.1:4400"
      />
    );

    const anchor = avatar();
    expect(anchor.textContent).toContain("Ada Lovelace");
    expect(anchor.textContent).not.toContain("127.0.0.1:4400");
  });
});

// ---------------------------------------------------------------------------
// 2. Settings
// ---------------------------------------------------------------------------

describe("SettingsMenu Settings row", () => {
  it("closes the menu and sets ?settings=members", () => {
    window.history.replaceState(null, "", "/?ws=w1#intro");
    const onRoute = vi.fn();
    window.addEventListener(SETTINGS_ROUTE_EVENT, onRoute);
    render(<SettingsMenu />);
    const panel = openMenu();

    const row = within(panel).getByRole("button", { name: "Settings" });
    expect(row.getAttribute("data-dm-menu-row")).toBe("settings");
    fireEvent.click(row);

    expect(readSettingsRoute()).toBe("members");
    expect(new URLSearchParams(window.location.search).get("settings")).toBe("members");
    // Every other param and the hash survive.
    expect(new URLSearchParams(window.location.search).get("ws")).toBe("w1");
    expect(window.location.hash).toBe("#intro");
    expect(onRoute).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Account" })).toBeNull();
    window.removeEventListener(SETTINGS_ROUTE_EVENT, onRoute);
  });
});

// ---------------------------------------------------------------------------
// 3. YOU — identity, the local name editor, host, sign-in state
// ---------------------------------------------------------------------------

describe("SettingsMenu YOU section", () => {
  it("shows the local name read-only when there is no account: no editor the host cannot save", async () => {
    // Every OSS provider answers PUT /v1/identity with 501, and a member cannot
    // PATCH their own row, so a "Your name" editor here could never succeed.
    const identityStore = makeIdentityStore({
      kind: "ready",
      principal: makePrincipal({ displayName: "Maya" }),
    });

    render(<SettingsMenu identityStore={identityStore} />);
    const panel = openMenu();

    expect(within(panel).getByText("Maya")).toBeTruthy();
    expect(within(panel).queryByText("Your name")).toBeNull();
    expect(within(panel).queryByRole("form", { name: /local identity/i })).toBeNull();
    expect(within(panel).queryByRole("textbox")).toBeNull();
    expect(within(panel).queryByRole("button", { name: /save display name/i })).toBeNull();
    await act(async () => {});
  });

  it("does NOT render an identity editor when identityStore is omitted", () => {
    render(<SettingsMenu />);
    const panel = openMenu();

    expect(screen.queryByRole("form", { name: /local identity/i })).toBeNull();
    expect(within(panel).queryByText("Your name")).toBeNull();
  });

  it("shows the account name + email instead of the editable local name", () => {
    const identityStore = makeIdentityStore({
      kind: "ready",
      principal: makePrincipal({ displayName: "git-config name" }),
    });

    render(
      <SettingsMenu
        identityStore={identityStore}
        account={{ displayName: "Sasha Harper", email: "sasha@example.com" }}
      />
    );
    const panel = openMenu();

    expect(within(panel).getByText("Sasha Harper")).toBeTruthy();
    expect(within(panel).getByText("sasha@example.com")).toBeTruthy();
    expect(screen.queryByText("git-config name")).toBeNull();
    expect(screen.queryByRole("form", { name: /local identity/i })).toBeNull();
  });

  it("falls back to the email when the account carries no display name", () => {
    render(<SettingsMenu account={{ email: "sasha@example.com" }} />);
    const panel = openMenu();

    expect(within(panel).getByText("sasha@example.com")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Unknown");
  });

  it("renders a bare 'Signed in' rather than blank when the account has neither field", () => {
    render(<SettingsMenu account={{}} />);
    openMenu();

    expect(screen.getByText("Signed in")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Unknown");
  });

  it("shows the host under the name, a full origin reduced to its host", () => {
    render(<SettingsMenu account={{ displayName: "Ada" }} accountHost="http://127.0.0.1:4400" />);
    expect(within(openMenu()).getByText("127.0.0.1:4400")).toBeTruthy();
    cleanup();

    render(<SettingsMenu account={{ displayName: "Ada" }} accountHost="docs.example.com" />);
    expect(within(openMenu()).getByText("docs.example.com")).toBeTruthy();
  });

  it("under provider `none`, never reads 'Signed out' or 'Sign in' anywhere", () => {
    const identityStore = makeIdentityStore({
      kind: "ready",
      principal: makePrincipal({ displayName: "Maya" }),
    });
    render(
      <SettingsMenu
        identityStore={identityStore}
        accountControl={{ cloudAuthStore: cloudAuthStore({ status: "local", sessionExpired: false }) }}
      />
    );

    expect(avatar().textContent).not.toContain("Sign in");
    expect(avatar().textContent).toContain("Maya");
    const panel = openMenu();
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Signed out");
    expect(text).not.toContain("Sign in");
    expect(text).not.toContain("Sign out");
    expect(within(panel).getByText("Local owner, no sign-in on this server")).toBeTruthy();
  });

  it("under provider `none` with no local name, calls the reader the local owner", () => {
    render(
      <SettingsMenu
        accountControl={{ cloudAuthStore: cloudAuthStore({ status: "local", sessionExpired: false }) }}
      />
    );
    expect(avatar().textContent).toContain("Local owner");
    openMenu();
    expect(document.body.textContent).not.toContain("Signed out");
  });

  it("under a session provider with nobody signed in, offers Sign in", () => {
    render(
      <SettingsMenu
        accountControl={{ cloudAuthStore: cloudAuthStore({ status: "signed_out", sessionExpired: false }) }}
      />
    );
    expect(avatar().textContent).toContain("Sign in");
    const panel = openMenu();
    expect(within(panel).getByText("Signed out")).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Sign in to DraftMesh" })).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// 4. Help
// ---------------------------------------------------------------------------

describe("SettingsMenu Help row", () => {
  it("opens the guide at the first topic from its own row", async () => {
    render(<SettingsMenu />);
    openMenu();

    fireEvent.click(screen.getByRole("button", { name: "Help & user guide" }));
    const guide = await screen.findByRole("dialog", { name: "Help & user guide" });
    expect(within(guide).getByRole("button", { current: "page" }).textContent).toBe(
      "Getting started"
    );
  });

  it("opens the guide at the topic a HelpLink names, with the menu shut", async () => {
    render(<SettingsMenu />);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(HELP_OPEN_EVENT, { detail: { topicId: "comments-and-review" } })
      );
    });

    const guide = await screen.findByRole("dialog", { name: "Help & user guide" });
    expect(within(guide).getByRole("button", { current: "page" }).textContent).toBe(
      "Comments & review"
    );
    expect(screen.queryByRole("dialog", { name: "Account" })).toBeNull();
  });

  it("ignores a malformed deep link rather than opening an empty guide", async () => {
    render(<SettingsMenu />);

    await act(async () => {
      window.dispatchEvent(new CustomEvent(HELP_OPEN_EVENT, { detail: { topicId: 7 } }));
    });

    expect(screen.queryByRole("dialog", { name: "Help & user guide" })).toBeNull();
  });

  it("returns focus to the element that threw the deep link, not the avatar", async () => {
    render(<SettingsMenu />);
    const thrower = document.createElement("button");
    thrower.textContent = "Help";
    document.body.appendChild(thrower);
    thrower.focus();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(HELP_OPEN_EVENT, { detail: { topicId: "comments-and-review" } })
      );
    });
    const guide = await screen.findByRole("dialog", { name: "Help & user guide" });
    fireEvent.click(within(guide).getByRole("button", { name: "Close" }));

    expect(screen.queryByRole("dialog", { name: "Help & user guide" })).toBeNull();
    expect(document.activeElement).toBe(thrower);
    thrower.remove();
  });

  it("falls back to the avatar when the thrower is gone by the time the guide closes", async () => {
    render(<SettingsMenu />);
    const thrower = document.createElement("button");
    document.body.appendChild(thrower);
    thrower.focus();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(HELP_OPEN_EVENT, { detail: { topicId: "comments-and-review" } })
      );
    });
    thrower.remove();

    const guide = await screen.findByRole("dialog", { name: "Help & user guide" });
    fireEvent.click(within(guide).getByRole("button", { name: "Close" }));

    expect(document.activeElement).toBe(avatar());
  });

  it("offers no 'Report a bug' door inside the guide", async () => {
    render(<SettingsMenu buildLabel="0.3.11" />);
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: "Help & user guide" }));
    const guide = await screen.findByRole("dialog", { name: "Help & user guide" });
    expect(within(guide).queryByRole("button", { name: /report a bug/i })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5. Keyboard
// ---------------------------------------------------------------------------

describe("SettingsMenu keyboard", () => {
  it("closes on Escape and restores focus to the avatar", () => {
    render(<SettingsMenu account={{ email: "ada@example.com" }} />);
    const anchor = avatar();

    fireEvent.click(anchor);
    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog", { name: "Account" })).toBeNull();
    expect(document.activeElement).toBe(anchor);
  });

  it("walks the rows with ArrowDown / ArrowUp, wrapping at both ends", () => {
    render(<SettingsMenu />);
    const panel = openMenu();

    const settings = screen.getByRole("button", { name: "Settings" });
    const guide = screen.getByRole("button", { name: "Help & user guide" });

    settings.focus();
    fireEvent.keyDown(panel, { key: "ArrowDown" });
    expect(document.activeElement).toBe(guide);

    // Last row wraps to the first.
    fireEvent.keyDown(panel, { key: "ArrowDown" });
    expect(document.activeElement).toBe(settings);

    // And back the other way.
    fireEvent.keyDown(panel, { key: "ArrowUp" });
    expect(document.activeElement).toBe(guide);
  });
});
