// Issue #257, wire half: the workspaces store's kind fields and setKind. Node
// environment — the rendered half lives in workspace-kinds-picker.test.tsx.
// OSS trim: workspace links are not parsed and there are no link mutations.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonRequest } from "../src/connection/connection-store";
import {
  createWorkspacesStore,
  parseWorkspaceList,
} from "../src/workspaces/workspaces-store";
import { workspacesResponse, wsSummary } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const WS = "01WSAAAAAAAAAAAAAAAAAAAAAA";
const PARENT = "01WSPARENTAAAAAAAAAAAAAAAA";

function rawRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    ws: WS,
    path: "/Users/maya/notes",
    state: "local_only",
    syncEnabled: false,
    preexistingGitDetected: false,
    writesNotice: "DraftMesh saves your documents as plain markdown files in this folder.",
    ...over,
  };
}

describe("parseWorkspaceList and workspace kinds", () => {
  it("preserves attaching and unavailable availability while defaulting older rows to available", () => {
    expect(parseWorkspaceList([rawRow({ availability: "attaching" })])?.[0]?.availability).toBe(
      "attaching"
    );
    expect(parseWorkspaceList([rawRow({ availability: "unavailable" })])?.[0]?.availability).toBe(
      "unavailable"
    );
    expect(parseWorkspaceList([rawRow({})])?.[0]?.availability).toBe("available");
    expect(parseWorkspaceList([rawRow({ availability: "starting" })])).toBeNull();
  });

  it("reads a kind and a looksLike off the wire, and ignores links", () => {
    const parsed = parseWorkspaceList([
      rawRow({
        kind: "dashboard",
        looksLike: "page",
        links: [{ ws: PARENT, relation: "part_of", direction: "parent", name: "Docs", kind: "project" }],
      }),
    ]);
    expect(parsed?.[0]?.kind).toBe("dashboard");
    expect(parsed?.[0]?.looksLike).toBe("page");
    expect(parsed?.[0] !== undefined && "links" in parsed[0]).toBe(false);
  });

  it("survives a server that predates workspace kinds: kind null, no looksLike key", () => {
    const parsed = parseWorkspaceList([rawRow({})]);
    expect(parsed).not.toBeNull();
    expect(parsed?.[0]?.kind).toBeNull();
    // Absent means "not known yet", never "none" — the key must be missing.
    expect(parsed?.[0] !== undefined && "looksLike" in parsed[0]).toBe(false);
  });

  it("reads an unrecognized kind as null without failing the list", () => {
    const parsed = parseWorkspaceList([rawRow({ kind: "nonsense" })]);
    expect(parsed).not.toBeNull();
    expect(parsed?.[0]?.kind).toBeNull();
  });
});

describe("workspaces store kind mutation", () => {
  it("retypes a row only after the daemon confirms, adopting the refreshed summary", async () => {
    const before = wsSummary({ ws: WS, kind: null, looksLike: "skill" });
    const after = wsSummary({ ws: WS, kind: "skill" });
    const request = vi.fn<DaemonRequest>(async (path, init) => {
      if ((init?.method ?? "GET") === "GET") return workspacesResponse([before]);
      expect(path).toBe(`/v1/workspaces/${WS}`);
      expect(init?.method).toBe("PATCH");
      expect(JSON.parse(String(init?.body))).toEqual({ kind: "skill" });
      return new Response(JSON.stringify(after), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const store = createWorkspacesStore({ request });
    await store.load();

    const result = await store.setKind(WS, "skill");
    expect(result.ok).toBe(true);
    const state = store.getState();
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.workspaces[0]?.kind).toBe("skill");
    // The hint's source is gone with the refreshed row.
    expect(state.workspaces[0]?.looksLike).toBeUndefined();
  });

  it("leaves the row untouched when the retype is refused", async () => {
    const row = wsSummary({ ws: WS, kind: null });
    const request = vi.fn<DaemonRequest>(async (_path, init) => {
      if ((init?.method ?? "GET") === "GET") return workspacesResponse([row]);
      return new Response(
        JSON.stringify({
          code: "link_not_owner",
          action: "forbidden",
          message: "Only the owner can change this.",
          retryable: false,
        }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      );
    });
    const store = createWorkspacesStore({ request });
    await store.load();

    const result = await store.setKind(WS, "skill");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.failure.kind).toBe("envelope");
    const state = store.getState();
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.workspaces[0]?.kind).toBeNull();
  });

  it("offers no link, relate or link-request mutations", () => {
    const store = createWorkspacesStore({ request: vi.fn<DaemonRequest>() }) as unknown as Record<string, unknown>;
    for (const name of [
      "link",
      "unlink",
      "relate",
      "unrelate",
      "requestLink",
      "decideLinkRequest",
      "withdrawLinkRequest",
      "setAgentMemoryPolicy",
      "setLocalAssistantsMayDecide",
      "setLocalAssistantsMaySave",
    ]) {
      expect(store[name], name).toBeUndefined();
    }
  });

  it("keeps the last good list when a quiet refresh cannot reach the daemon", async () => {
    const row = wsSummary({ ws: WS, kind: "project" });
    let calls = 0;
    const request = vi.fn<DaemonRequest>(async () => {
      calls += 1;
      if (calls === 1) return workspacesResponse([row]);
      throw new Error("offline");
    });
    const store = createWorkspacesStore({ request });
    await store.load();
    await store.refresh();
    const state = store.getState();
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.workspaces).toHaveLength(1);
  });
});
