// @vitest-environment jsdom
//
// Phase 4 hand-off (p4-interfaces §6): the policy file's rule-level
// requirements for the open document, read once per (ws, path). A server
// without the policy route (404), or any failure, reads as no requirements.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  policyRequirementLines,
  usePolicyRequirements,
} from "../src/ui/document-view/use-policy-requirements";

afterEach(() => {
  cleanup();
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const VIEW = {
  path: "draftmesh.policy.yml",
  state: "file",
  content: "rules: []",
  contentHash: "abc",
  versionId: "v1",
  forPath: {
    path: "plan.md",
    requirements: [
      { ruleIndex: 0, actions: ["approve"] },
      { ruleIndex: 2, actions: ["answer", "decide"], agents: ["release-bot"] },
    ],
  },
};

describe("usePolicyRequirements", () => {
  it("returns forPath.requirements, asking for this document's path once", async () => {
    const request = vi.fn(async (_path: string) => json(200, VIEW));
    const { result, rerender } = renderHook(() => usePolicyRequirements(request, "ws-1", "plan.md"));
    await waitFor(() => expect(result.current).toHaveLength(2));
    expect(result.current[1]).toEqual({ ruleIndex: 2, actions: ["answer", "decide"], agents: ["release-bot"] });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0]).toBe("/v1/workspaces/ws-1/policy?path=plan.md");
    rerender();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("a 404 (no policy route) gives []", async () => {
    const request = vi.fn(async () => json(404, { code: "not_found", action: "fix_request", message: "nope", retryable: false }));
    const { result } = renderHook(() => usePolicyRequirements(request, "ws-1", "plan.md"));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(result.current).toEqual([]);
  });

  it("a network failure gives []", async () => {
    const request = vi.fn(async () => {
      throw new Error("down");
    });
    const { result } = renderHook(() => usePolicyRequirements(request, "ws-1", "plan.md"));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(result.current).toEqual([]);
  });

  it("a file with no forPath gives []", async () => {
    const { forPath: _f, ...noFor } = VIEW;
    const request = vi.fn(async () => json(200, noFor));
    const { result } = renderHook(() => usePolicyRequirements(request, "ws-1", "plan.md"));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(result.current).toEqual([]);
  });

  it("re-reads on a document switch and never shows the old document's rules", async () => {
    const pending: { resolve: (r: Response) => void } = { resolve: () => {} };
    const request = vi.fn(async (path: string) => {
      if (path.includes("other.md")) return new Promise<Response>((r) => (pending.resolve = r));
      return json(200, VIEW);
    });
    const { result, rerender } = renderHook(({ p }) => usePolicyRequirements(request, "ws-1", p), {
      initialProps: { p: "plan.md" },
    });
    await waitFor(() => expect(result.current).toHaveLength(2));
    rerender({ p: "other.md" });
    expect(result.current).toEqual([]);
    expect(request).toHaveBeenCalledTimes(2);
    pending.resolve(json(200, { ...VIEW, forPath: { path: "other.md", requirements: [] } }));
    await waitFor(() => expect(result.current).toEqual([]));
  });
});

describe("policyRequirementLines", () => {
  it("one line per distinct action set", () => {
    expect(
      policyRequirementLines([
        { ruleIndex: 0, actions: ["approve"] },
        { ruleIndex: 1, actions: ["decide", "answer"] },
        { ruleIndex: 2, actions: ["answer", "decide"] },
        { ruleIndex: 3, actions: ["lift_requirement", "edit", "rollback"] },
        { ruleIndex: 4, actions: [] },
      ])
    ).toEqual([
      "Policy: approve here need a person.",
      "Policy: answer and decide here need a person.",
      "Policy: edit, lift requirement and rollback here need a person.",
    ]);
  });
});

describe("PolicyRequirementsLine (document inspector)", () => {
  it("renders one muted line per action set with a Why? into the roles-and-policy topic", async () => {
    const { PolicyRequirementsLine } = await import("../src/ui/document-view/document-inspector");
    const { HELP_OPEN_EVENT } = await import("../src/ui/help-link");
    const { createElement } = await import("react");
    const { render, screen, fireEvent } = await import("@testing-library/react");
    const request = vi.fn(async () => json(200, VIEW));
    const opened: unknown[] = [];
    const onOpen = (e: Event): void => {
      opened.push((e as CustomEvent).detail);
    };
    window.addEventListener(HELP_OPEN_EVENT, onOpen);
    render(createElement(PolicyRequirementsLine, { request, ws: "ws-1", path: "plan.md" }));
    await waitFor(() => expect(screen.getByText(/Policy: approve here need a person\./)).toBeTruthy());
    expect(screen.getByText(/Policy: answer and decide here need a person\./)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Why?" })[0]!);
    expect(opened).toEqual([{ topicId: "roles-and-policy" }]);
    window.removeEventListener(HELP_OPEN_EVENT, onOpen);
  });

  it("renders nothing when the server has no policy route", async () => {
    const { PolicyRequirementsLine } = await import("../src/ui/document-view/document-inspector");
    const { createElement } = await import("react");
    const { render } = await import("@testing-library/react");
    const request = vi.fn(async () => json(404, { code: "not_found", action: "fix_request", message: "nope", retryable: false }));
    const { container } = render(createElement(PolicyRequirementsLine, { request, ws: "ws-1", path: "plan.md" }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(container.querySelector("[data-dm-policy-requirements]")).toBeNull();
  });
});
