// Issue #602: the pure predicates behind the moved-or-deleted document state.

import { describe, expect, it } from "vitest";
import { classifyError, type SyncErrorCode } from "@draftmesh/contracts";
import {
  inferMovedPath,
  isDocGoneFailure,
  isDocGoneOutcome,
  isOpenDocGone,
  openDocReadPhase,
  workspaceAvailabilityOf,
} from "../src/workspaces/doc-gone";
import type { DocReadState } from "../src/workspaces/doc-read-store";
import type { ListFailure } from "../src/workspaces/list-failure";

function envelope(code: SyncErrorCode): ListFailure {
  const policy = classifyError(code);
  return {
    kind: "envelope",
    envelope: { code, action: policy.action, message: "m", retryable: policy.retryable },
  } as ListFailure;
}

const WS = "01WSGONE602000000000000000";

function failed(failure: ListFailure, ws = WS, path = "plan.md"): DocReadState {
  return { status: "failed", ws, path, failure };
}

describe("isDocGoneFailure", () => {
  it("is true only for the not_found envelope", () => {
    expect(isDocGoneFailure(envelope("not_found"))).toBe(true);
  });

  it("is false for a retryable server error, a transport failure and a malformed body", () => {
    expect(isDocGoneFailure(envelope("server_error"))).toBe(false);
    expect(isDocGoneFailure({ kind: "unreachable" })).toBe(false);
    expect(isDocGoneFailure({ kind: "malformed-response" })).toBe(false);
  });

  it("is false for other NON-retryable codes — it keys on the code, never on retryable", () => {
    expect(classifyError("forbidden").retryable).toBe(false);
    expect(isDocGoneFailure(envelope("forbidden"))).toBe(false);
    expect(isDocGoneFailure(envelope("bad_request"))).toBe(false);
  });
});

describe("isOpenDocGone", () => {
  it("is true when the failed read is the selected document", () => {
    expect(isOpenDocGone(failed(envelope("not_found")), { ws: WS, path: "plan.md" })).toBe(true);
  });

  it("requires the ws AND path to match the selected document", () => {
    const state = failed(envelope("not_found"));
    expect(isOpenDocGone(state, { ws: WS, path: "other.md" })).toBe(false);
    expect(isOpenDocGone(state, { ws: "01WSOTHER00000000000000000", path: "plan.md" })).toBe(false);
    expect(isOpenDocGone(state, null)).toBe(false);
  });

  it("is false for a non-gone failure or a non-failed state", () => {
    expect(isOpenDocGone(failed(envelope("server_error")), { ws: WS, path: "plan.md" })).toBe(false);
    expect(isOpenDocGone({ status: "loading", ws: WS, path: "plan.md" }, { ws: WS, path: "plan.md" })).toBe(false);
    expect(isOpenDocGone({ status: "idle" }, { ws: WS, path: "plan.md" })).toBe(false);
  });
});

describe("openDocReadPhase", () => {
  const doc = { ws: WS, path: "plan.md" };
  it("in_flight only for a loading read of THIS document", () => {
    expect(openDocReadPhase({ status: "loading", ws: WS, path: "plan.md" }, doc)).toBe("in_flight");
    expect(openDocReadPhase({ status: "loading", ws: WS, path: "other.md" }, doc)).toBe("other");
  });
  it("not_found for this document's not_found, other for anything else", () => {
    expect(openDocReadPhase(failed(envelope("not_found")), doc)).toBe("not_found");
    expect(openDocReadPhase(failed(envelope("server_error")), doc)).toBe("other");
    expect(openDocReadPhase(failed(envelope("not_found")), null)).toBe("other");
    expect(openDocReadPhase({ status: "idle" }, doc)).toBe("other");
  });
});

describe("workspaceAvailabilityOf", () => {
  it("reads the row's availability, null when not loaded or not listed", () => {
    const row = { ws: WS, availability: "attaching" } as unknown as import("@draftmesh/contracts").WorkspaceSummary;
    expect(workspaceAvailabilityOf({ status: "loaded", workspaces: [row] }, WS)).toBe("attaching");
    expect(workspaceAvailabilityOf({ status: "loaded", workspaces: [row] }, "01WSOTHER00000000000000000")).toBeNull();
    expect(workspaceAvailabilityOf({ status: "loading" }, WS)).toBeNull();
    expect(workspaceAvailabilityOf({ status: "loaded", workspaces: [row] }, null)).toBeNull();
  });
});

describe("isDocGoneOutcome (review round 2, F1)", () => {
  it("holds only for a not_found with the row available and no pending re-read", () => {
    expect(isDocGoneOutcome({ readPhase: "not_found", availability: "available", heldForReread: false })).toBe(true);
    expect(isDocGoneOutcome({ readPhase: "not_found", availability: "attaching", heldForReread: false })).toBe(false);
    expect(isDocGoneOutcome({ readPhase: "not_found", availability: "unavailable", heldForReread: false })).toBe(false);
    expect(isDocGoneOutcome({ readPhase: "not_found", availability: null, heldForReread: false })).toBe(false);
    expect(isDocGoneOutcome({ readPhase: "not_found", availability: "available", heldForReread: true })).toBe(false);
    expect(isDocGoneOutcome({ readPhase: "in_flight", availability: "available", heldForReread: false })).toBe(false);
    expect(isDocGoneOutcome({ readPhase: "other", availability: "available", heldForReread: false })).toBe(false);
  });
});

describe("inferMovedPath", () => {
  const set = (...paths: string[]): ReadonlySet<string> => new Set(paths);

  it("returns the single path that was added when the gone path dropped out", () => {
    expect(inferMovedPath(set("a.md", "plan.md"), set("a.md", "plan-v2.md"), "plan.md")).toBe("plan-v2.md");
    expect(inferMovedPath(set("plan.md"), set("archive/plan.md"), "plan.md")).toBe("archive/plan.md");
  });

  it("is null when nothing was added (a delete)", () => {
    expect(inferMovedPath(set("a.md", "plan.md"), set("a.md"), "plan.md")).toBeNull();
  });

  it("is null when two or more paths were added (ambiguous)", () => {
    expect(inferMovedPath(set("plan.md"), set("x.md", "y.md"), "plan.md")).toBeNull();
  });

  it("is null when the baseline never held the gone path", () => {
    expect(inferMovedPath(set("a.md"), set("a.md", "new.md"), "plan.md")).toBeNull();
  });

  it("is null when the current listing still holds the gone path", () => {
    expect(inferMovedPath(set("plan.md"), set("plan.md", "new.md"), "plan.md")).toBeNull();
  });
});
