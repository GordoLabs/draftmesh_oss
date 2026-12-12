// @vitest-environment jsdom
//
// Unit tests for ListErrorView — focused on the retry affordance per failure
// kind. Regression guarded here: a `malformed-response` failure (daemon reached
// but body is not a valid contract response) must NOT be a dead end — it offers
// a "Try again" button just like `unreachable`, because an unexpected response
// is plausibly transient. (STORY-004 added the malformed-response kind; the
// initial UI branch rendered a message with no retry.)

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ListErrorView } from "../src/ui/workspace-screens";
import type { ListFailure } from "../src/workspaces/list-failure";

afterEach(cleanup);

describe("ListErrorView — retry affordance per failure kind", () => {
  it("malformed-response shows the distinct message AND offers retry (not a dead end)", () => {
    const onRetry = vi.fn();
    render(<ListErrorView failure={{ kind: "malformed-response" }} onRetry={onRetry} />);

    expect(screen.getByText("DraftMesh returned an unexpected response.")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Try again" });
    expect(button).toBeTruthy();
    button.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("unreachable offers retry", () => {
    render(<ListErrorView failure={{ kind: "unreachable" }} onRetry={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("envelope offers retry only when the envelope is retryable", () => {
    const retryable: ListFailure = {
      kind: "envelope",
      envelope: { code: "server_error", action: "retry_transient", message: "Boom", retryable: true },
    };
    const { unmount } = render(<ListErrorView failure={retryable} onRetry={vi.fn()} />);
    expect(screen.getByText("Boom")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    unmount();

    const notRetryable: ListFailure = {
      kind: "envelope",
      envelope: { code: "forbidden", action: "forbidden", message: "Nope", retryable: false },
    };
    render(<ListErrorView failure={notRetryable} onRetry={vi.fn()} />);
    expect(screen.getByText("Nope")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});
