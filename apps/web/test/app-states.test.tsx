// @vitest-environment jsdom
//
// Rendered-state tests: each scenario's UI half. Every state renders distinct,
// aria-friendly copy; protected routes stay gated in every non-connected state;
// the token never appears in the DOM; no state white-screens; no user-facing
// copy mentions git.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyError, syncMessage } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  identityResponse,
  unauthorizedResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  wsSummary,
} from "./helpers";
import { openWorkspacePicker } from "./shell-test-utils";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

/** Render <App> and settle the connect attempt the mount effect started. */
async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  // connect() dedupes, so this awaits the in-flight attempt inside act.
  await act(async () => {
    await store.connect();
  });
}

function expectGated(): void {
  expect(screen.queryByTestId("protected-shell")).toBeNull();
}

function expectNoTokenAndNoGitInDom(): void {
  const html = document.documentElement.outerHTML;
  expect(html).not.toContain(TOKEN);
  expect(document.body.textContent ?? "").not.toMatch(/\bgit\b|\bcommit\b|\bbranch\b|\bmerge\b/i);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("connecting (boot)", () => {
  it("renders an immediate loading state, never a white screen, protected shell gated", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>(() => {}));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    render(<App store={store} />);

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Connecting to DraftMesh");
    expectGated();
    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

describe("connected", () => {
  it("renders the protected shell; the token appears nowhere in the DOM", async () => {
    // The shell now fetches /v1/workspaces on mount (WEB-002), so the stub
    // routes both endpoints instead of replaying a single response.
    const fetchFn = mswFetch(
      http.get("*/v1/info", () => infoResponse()),
      http.get("*/v1/workspaces", () => workspacesResponse([]))
    );
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN, pid: 1, apiVersion: "1" }),
      fetchFn,
    });

    await renderAndSettle(store);

    expect(screen.getByTestId("protected-shell")).toBeTruthy();
    // Settle the workspaces load the shell's mount effect started.
    await waitFor(() =>
      expect(screen.getByText("No workspaces in your list yet")).toBeTruthy()
    );
    expectNoTokenAndNoGitInDom();
  });

});

describe("unreachable", () => {
  it("on a hosted origin, explains service reachability and offers retry and support", async () => {
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: new URL("https://app.example.com/"),
    });
    try {
      const store = createConnectionStore({
        discovery: stubProvider(null),
        fetchFn: vi.fn<typeof fetch>(),
      });

      await renderAndSettle(store);

      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("couldn't reach the service");
      expect(alert.textContent).toContain("Check your network connection");
      expect(alert.textContent).not.toContain("Make sure it's running");
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
      expect(
        screen.getByRole("link", { name: /email support@draftmesh\.com/i }).getAttribute("href")
      ).toBe("mailto:support@draftmesh.com");
      expectGated();
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("clicking retry re-attempts via onRetry wiring and can reach connected", async () => {
    // First /v1/info attempt fails at the transport; the retry routes to a
    // healthy daemon (incl. the /v1/workspaces fetch the shell then makes).
    const routed = mswFetch(
      http.get("*/v1/info", () => infoResponse()),
      http.get("*/v1/workspaces", () => workspacesResponse([]))
    );
    let failedOnce = false;
    const fetchFn = vi.fn<typeof fetch>((input, init) => {
      if (!failedOnce) {
        failedOnce = true;
        return Promise.reject(new TypeError("fetch failed"));
      }
      return routed(input, init);
    });
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await renderAndSettle(store);
    expect(screen.getByRole("alert").textContent).toContain("Can't reach DraftMesh");

    // The click drives recovery entirely through App.tsx's onRetry wiring.
    // Do NOT call store.connect() here — if onRetry is `() => {}` this test fails.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });

    await waitFor(() => expect(screen.getByTestId("protected-shell")).toBeTruthy());
    // Exactly two connect attempts hit /v1/info (the failure + the retry) —
    // the original assertion, now scoped per-route since the shell's own
    // /v1/workspaces fetch also goes through fetchFn.
    const infoCalls = fetchFn.mock.calls.filter(([input]) => String(input).includes("/v1/info"));
    expect(infoCalls).toHaveLength(2);
    // Settle the workspaces load before the test ends.
    await waitFor(() =>
      expect(screen.getByText("No workspaces in your list yet")).toBeTruthy()
    );
  });

  it("a malformed discovery payload renders the same unreachable state", async () => {
    const fetchFn = vi.fn();
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4242 }), // token missing
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await renderAndSettle(store);

    expect(screen.getByRole("alert").textContent).toContain("Can't reach DraftMesh");
    expect(fetchFn).not.toHaveBeenCalled();
    expectGated();
  });
});

describe("unauthorized", () => {
  it("renders the contracts-supplied message in a distinct re-pair state; gated", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    // Use a distinctive message so the test cannot pass if the UI re-derives
    // the string instead of rendering the envelope's message verbatim.
    const distinctMessage = "daemon-distinct-message-401-x9";
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(unauthorizedResponse(distinctMessage));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: "wrong-or-expired" }),
      fetchFn,
    });

    await renderAndSettle(store);

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("DraftMesh needs to reconnect");
    // The exact message from the envelope — rendered verbatim by the UI.
    expect(alert.textContent).toContain(distinctMessage);
    // Distinct from the other failure states.
    expect(document.body.textContent).not.toContain("Can't reach DraftMesh");
    expect(document.body.textContent).not.toContain("Update needed");
    expectGated();
    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

describe("version mismatch", () => {
  it("renders an explicit upgrade-needed state, distinct from unreachable and 401; gated", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(infoResponse("99"));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await renderAndSettle(store);

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Update needed");
    expect(alert.textContent).toContain("don't match versions");
    expect(document.body.textContent).not.toContain("Can't reach DraftMesh");
    expect(document.body.textContent).not.toContain("DraftMesh needs to reconnect");
    expectGated();
    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

describe("403 forbidden envelope renders envelope message (not unreachable)", () => {
  it("a 403 with a non-retryable contracts envelope routes to the envelope-carrying state", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    // Distinctive message — must NOT be re-derived from classifyError/syncMessage.
    // MUTATION CHECK: if the store re-derives the message at the non-401 envelope
    // accept path instead of using body.message verbatim, this assertion fails.
    const distinctMessage = "daemon-distinct-message-403-z4";
    const policy = classifyError("forbidden");
    const forbiddenBody = JSON.stringify({
      code: "forbidden",
      action: policy.action,
      message: distinctMessage,
      retryable: policy.retryable,
    });
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(forbiddenBody, { status: 403, headers: { "Content-Type": "application/json" } })
      );
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await renderAndSettle(store);

    // The UI must render the "needs to reconnect" screen (unauthorized state),
    // NOT the "Can't reach DraftMesh" unreachable screen.
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("DraftMesh needs to reconnect");
    // Verbatim daemon-echoed message — never re-derived.
    expect(alert.textContent).toContain(distinctMessage);
    expect(document.body.textContent).not.toContain("Can't reach DraftMesh");
    expectGated();
    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

describe("unmount mid-connect", () => {
  it("never-resolving fetch, unmount, settle → no act warnings or errors", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>(() => {}));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
      timeoutMs: 60000,
    });

    // Mount while the fetch is pending.
    render(<App store={store} />);
    expect(screen.getByRole("status").textContent).toContain("Connecting to DraftMesh");

    // Unmount before the promise settles.
    cleanup();

    // Give any microtasks a chance to settle — no act warnings should surface.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
});
