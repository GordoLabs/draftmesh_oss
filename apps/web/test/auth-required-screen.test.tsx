// @vitest-environment jsdom
//
// The signed-out "Sign in" card. A deep link opened by a signed-out browser is
// only recoverable if the button hands the location it is standing on to
// /auth/login; the login round-trip has no other way to know it. Nothing else
// lives here: no account creation, no marketing link, no waitlist.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthRequiredScreen } from "../src/ui/boot-screens";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Replace `window.location` (jsdom refuses hard navigations) with a given href. */
function stubLocation(href: string): void {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, href, assign: vi.fn() },
  });
}

function signInHref(): string {
  return screen.getByRole("link", { name: "Sign in" }).getAttribute("href") ?? "";
}

describe("AuthRequiredScreen", () => {
  it("renders the plain sign-in card linking to /auth/login with the current location", () => {
    stubLocation("https://app.example.com/?openWs=W1&doc=specs/plan.md#retention");
    render(<AuthRequiredScreen />);

    expect(screen.getByRole("heading").textContent).toBe("Sign in to DraftMesh");
    expect(screen.getByText("This server asks you to sign in.")).toBeTruthy();
    const href = signInHref();
    expect(href.startsWith("/auth/login?return_to=")).toBe(true);
    expect(new URLSearchParams(href.split("?")[1]).get("return_to")).toBe(
      "/?openWs=W1&doc=specs/plan.md#retention",
    );
  });

  it("carries an invite-minted link (percent-encoded path) through unchanged", () => {
    stubLocation("https://app.example.com/?openWs=W1&doc=specs%2Fplan.md&marker=m_1");
    render(<AuthRequiredScreen />);
    expect(new URLSearchParams(signInHref().split("?")[1]).get("return_to")).toBe(
      "/?openWs=W1&doc=specs%2Fplan.md&marker=m_1",
    );
  });

  it("sends a plain boot to /auth/login with no return_to", () => {
    stubLocation("https://app.example.com/");
    render(<AuthRequiredScreen />);
    expect(signInHref()).toBe("/auth/login");
  });

  it("carries no return_to for an unknown path (preserveReturnTo false)", () => {
    stubLocation("https://app.example.com/mistyped?openWs=W1&doc=secret.md");
    render(<AuthRequiredScreen preserveReturnTo={false} />);
    expect(signInHref()).toBe("/auth/login");
  });

  it("offers no account creation, marketing link or waitlist", () => {
    stubLocation("https://app.example.com/?openWs=W1&doc=a.md");
    const { container } = render(<AuthRequiredScreen />);
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/waitlist/i);
    expect(text).not.toMatch(/create account/i);
    expect(container.innerHTML).not.toMatch(/draftmesh\.com/i);
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
