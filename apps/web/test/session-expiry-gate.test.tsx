// @vitest-environment jsdom
//
// A connected shell whose session ends mid-use (expired, revoked, member
// disabled) reaches the sign-in card through the connection store's 401
// recovery — never a shell full of failing requests.

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JSX } from "react";
import { AppGate, type ShellProps } from "../src/app-gate";
import { createConnectionStore } from "../src/connection/connection-store";
import { AuthRequiredScreen } from "../src/ui/boot-screens";
import { infoResponse } from "./helpers";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

let shellRequest: ShellProps["request"] | null = null;
function Shell(props: ShellProps): JSX.Element {
  shellRequest = props.request;
  return <p>shell</p>;
}

describe("session expiry reaches the sign-in screen", () => {
  it("a /v1 401 whose re-discovery hits the session gate swaps the shell for the expired sign-in card", async () => {
    const answers: unknown[] = [{ port: 1, token: "t", sameOrigin: true }, { kind: "dm-auth-gate", httpStatus: 401 }];
    const discovery = { load: vi.fn(async () => (answers.length > 1 ? answers.shift() : answers[0])) };
    const fetchFn = vi.fn<typeof fetch>(async (input) =>
      String(input).endsWith("/v1/info") ? infoResponse() : new Response("{}", { status: 401 }),
    );
    const store = createConnectionStore({ discovery, fetchFn });
    await act(async () => {
      render(<AppGate store={store} Shell={Shell} />);
      await store.connect();
    });
    expect(screen.getByText("shell")).toBeTruthy();

    await act(async () => {
      await shellRequest!("/v1/workspaces");
    });
    expect(screen.queryByText("shell")).toBeNull();
    expect(screen.getByRole("heading").textContent).toBe("Sign in to DraftMesh");
    expect(screen.getByText("Your session has ended. Sign in again to continue.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toMatch(/^\/auth\/login/);
    // No loop: one re-discovery, no retry of the refused call.
    expect(discovery.load).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("a cold signed-out visit keeps the plain sign-in copy", () => {
    render(<AuthRequiredScreen />);
    expect(screen.getByText("This server asks you to sign in.")).toBeTruthy();
    expect(screen.queryByText(/session has ended/)).toBeNull();
  });
});
