// @vitest-environment jsdom
//
// Component tests for the session-gate connection states (T3/T4):
// a 401/403 on the discovery fetch itself routes to a dedicated sign-in /
// access-denied screen instead of collapsing into the generic "unreachable"
// (no daemon) state.

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { stubProvider } from "./helpers";

/** Render <App> and settle the connect attempt the mount effect started. */
async function renderAndSettle(store: ConnectionStore, unknownPath = false): Promise<void> {
  render(<App store={store} unknownPath={unknownPath} />);
  // connect() dedupes, so this awaits the in-flight attempt inside act.
  await act(async () => {
    await store.connect();
  });
}

function expectGated(): void {
  expect(screen.queryByTestId("protected-shell")).toBeNull();
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("401 discovery gate", () => {
  it("renders the plain sign-in card, not the unreachable page", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const store = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 401 }),
      fetchFn,
    });

    await renderAndSettle(store);

    const card = screen.getByRole("main");
    expect(screen.getByRole("heading", { name: "Sign in to DraftMesh" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
    expect(card.textContent).not.toMatch(/isn't responding|Can't reach DraftMesh|waitlist|Create account/i);
    expect(fetchFn).not.toHaveBeenCalled();
    expectGated();
  });

  it("shows identical copy for inaccessible and nonexistent document deep links, never naming the path", async () => {
    const copies: string[] = [];
    for (const path of ["private-existing.md", "nonexistent.md"]) {
      vi.stubGlobal("location", { href: `https://app.example.com/?openWs=OTHER&doc=${path}` });
      const store = createConnectionStore({
        discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 401 }),
        fetchFn: vi.fn<typeof fetch>(),
      });
      await renderAndSettle(store);
      const copy = screen.getByRole("main").textContent ?? "";
      copies.push(copy);
      expect(copy).not.toContain(path);
      cleanup();
      vi.unstubAllGlobals();
    }
    expect(copies[0]).toBe(copies[1]);
  });
});

describe("Sign in link", () => {
  it("links a deep link to /auth/login with return_to", async () => {
    vi.stubGlobal("location", { href: "https://app.example.com/?openWs=W1&doc=a.md#s" });
    const store = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 401 }),
      fetchFn: vi.fn<typeof fetch>(),
    });

    await renderAndSettle(store);

    const href = screen.getByRole("link", { name: "Sign in" }).getAttribute("href") ?? "";
    expect(href.startsWith("/auth/login?return_to=")).toBe(true);
    expect(new URLSearchParams(href.split("?")[1]).get("return_to")).toBe("/?openWs=W1&doc=a.md#s");
  });

  it("an unknown pathname sends sign-in with no return_to", async () => {
    vi.stubGlobal("location", { href: "https://app.example.com/mistyped?openWs=W1&doc=secret.md" });
    const store = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 401 }),
      fetchFn: vi.fn<typeof fetch>(),
    });

    await renderAndSettle(store, true);

    expect(screen.getByRole("heading", { name: "Sign in to DraftMesh" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/auth/login");
  });
});

describe("unknown pathname while signed in", () => {
  it("renders a 404 with a workspace-home action instead of the protected shell", async () => {
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    const connected: ReturnType<ConnectionStore["getState"]> = {
      status: "connected",
      info: { version: "1", engine: {}, apiVersion: "1", deviceId: "dev-1" },
      request,
    };
    const store: ConnectionStore = {
      getState: () => connected,
      subscribe: () => () => {},
      connect: vi.fn(async () => {}),
    };

    await renderAndSettle(store, true);

    expect(screen.getByRole("heading", { name: "We couldn't find that page." })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to workspace home" }).getAttribute("href")).toBe("/");
    expectGated();
    expect(request).not.toHaveBeenCalled();
  });
});

describe("403 discovery gate", () => {
  it("renders access-denied: distinct from sign-in and unreachable, no login link", async () => {
    const store = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 403 }),
      fetchFn: vi.fn<typeof fetch>(),
    });

    await renderAndSettle(store);

    expect(screen.getByRole("heading", { name: "DraftMesh refused this request" })).toBeTruthy();
    // No sign-in affordance anywhere on this screen.
    expect(screen.queryByRole("button", { name: /sign in/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /sign in/i })).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(/\/auth\/login/);
    expect(document.body.textContent ?? "").not.toMatch(/isn't responding/);
    expectGated();
  });

  it("shows the request-refused copy (not an owner-access diagnosis), whatever reason the gate carries", async () => {
    const store = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 403, reason: "waitlist_required" }),
      fetchFn: vi.fn<typeof fetch>(),
    });
    await renderAndSettle(store);
    expect(screen.getByRole("alert").textContent).toContain(
      "The server couldn't confirm the request came from this page.",
    );
    expect(document.body.textContent ?? "").not.toMatch(/waitlist/i);
    expect(document.body.textContent ?? "").not.toMatch(/ask an owner/i);
    expect(screen.queryByRole("link", { name: /sign in/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });
});

describe("network-failure discovery", () => {
  it("still shows the unreachable page", async () => {
    const store = createConnectionStore({
      discovery: stubProvider(null),
      fetchFn: vi.fn<typeof fetch>(),
    });

    await renderAndSettle(store);

    expect(screen.getByRole("heading", { name: "Can't reach DraftMesh" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expectGated();
  });
});
