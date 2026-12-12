// #257 D1/D5 — `decorateWorkspaceFacts`, the overlay that puts `kind` and
// resolved `links` on the workspace rows `GET /v1/workspaces` and the local
// MCP `list_workspaces` serve.
//
// The property this file exists for, beyond the happy path: the decoration is
// not the only link resolver. The CLOUD host's directory resolves links
// itself, against the same owned-∪-shared-in predicate, and labels each end
// with the workspace's DISPLAY NAME. Re-deriving those here would relabel them
// through a basename rule that is a PATH rule — a cloud workspace named
// "Q3/Pricing" came back as "Pricing" from this door while the hosted-OAuth
// `list_workspaces` door (which does not run this decoration) still said
// "Q3/Pricing". Two doors, one caller, different bytes.

import { describe, it, expect, vi } from "vitest";
import { decorateWorkspaceFacts } from "../src/workspaces/decorate-facts.js";
import { createInMemoryWorkspaceFactsStore } from "../src/workspaces/facts-store.js";
import type { DocAccessContext } from "@draftmesh/engine/docs/doc-store";
import type { WorkspaceLink, WorkspaceSummary } from "@draftmesh/contracts";

const CTX: DocAccessContext = { principalId: "p1", organizationId: null };

const PARENT = "01WSPARENTXXXXXXXXXXXXXXXX";
const CHILD = "01WSCHILDXXXXXXXXXXXXXXXXX";
const UNSEEN = "01WSUNSEENXXXXXXXXXXXXXXXX";
const PEER = "01WSPEERXXXXXXXXXXXXXXXXXX";

function row(ws: string, path: string, extra: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
  return {
    ws,
    path,
    state: "local_only",
    kind: null,
    ...extra,
  } as WorkspaceSummary;
}

describe("decorateWorkspaceFacts", () => {
  it("resolves both directions, one hop each way", async () => {
    const facts = createInMemoryWorkspaceFactsStore({
      seed: { [CHILD]: { kind: "dashboard", partOf: [PARENT] }, [PARENT]: { kind: "project" } },
    });
    const out = await decorateWorkspaceFacts(
      [row(PARENT, "/home/me/Docs"), row(CHILD, "/home/me/Pricing")],
      facts,
      CTX
    );

    expect(out[0]?.kind).toBe("project");
    expect(out[0]?.links).toEqual([
      { ws: CHILD, relation: "part_of", direction: "child", name: "Pricing", kind: "dashboard" },
    ]);
    expect(out[1]?.links).toEqual([
      { ws: PARENT, relation: "part_of", direction: "parent", name: "Docs", kind: "project" },
    ]);
  });

  it("omits a link end the caller cannot see, never as an opaque id", async () => {
    const facts = createInMemoryWorkspaceFactsStore({
      seed: { [CHILD]: { partOf: [UNSEEN], related: [UNSEEN] } },
    });
    const out = await decorateWorkspaceFacts([row(CHILD, "/home/me/Pricing")], facts, CTX);
    expect(out[0]?.links).toEqual([]);
  });

  it("renders a related edge symmetrically without turning it into containment", async () => {
    const facts = createInMemoryWorkspaceFactsStore({
      seed: {
        [CHILD]: { kind: "dashboard", related: [PEER] },
        [PEER]: { kind: "project" },
      },
    });
    const out = await decorateWorkspaceFacts(
      [row(CHILD, "/home/me/Pricing"), row(PEER, "/home/me/Research")],
      facts,
      CTX
    );

    expect(out[0]?.links).toEqual([
      { ws: PEER, relation: "related", direction: "peer", name: "Research", kind: "project" },
    ]);
    expect(out[1]?.links).toEqual([
      { ws: CHILD, relation: "related", direction: "peer", name: "Pricing", kind: "dashboard" },
    ]);
  });

  it("recovers a one-sided related fact at the rendering boundary", async () => {
    const facts = createInMemoryWorkspaceFactsStore({
      seed: { [CHILD]: { related: [PEER] } },
    });
    // Simulate a store returning the inconsistent state directly: the in-memory
    // implementation normalizes fixtures as a convenience.
    const getMany = facts.getMany.bind(facts);
    vi.spyOn(facts, "getMany").mockImplementation(async (ids) => {
      const values = await getMany(ids);
      values.set(PEER, { kind: null, partOf: [], related: [] });
      return values;
    });
    const out = await decorateWorkspaceFacts(
      [row(CHILD, "/home/me/Pricing"), row(PEER, "/home/me/Research")],
      facts,
      CTX
    );

    expect(out[0]?.links?.[0]).toMatchObject({ ws: PEER, relation: "related", direction: "peer" });
    expect(out[1]?.links?.[0]).toMatchObject({ ws: CHILD, relation: "related", direction: "peer" });
  });

  it("leaves a row whose PRODUCER already resolved its links exactly as it found it", async () => {
    // The cloud directory's shape: a display name that is not a path, with a
    // slash in it, and the producer's own ordering.
    const produced: WorkspaceLink[] = [
      { ws: PARENT, relation: "part_of", direction: "parent", name: "Q3/Pricing", kind: "project" },
    ];
    const facts = createInMemoryWorkspaceFactsStore({
      seed: { [CHILD]: { kind: "dashboard", partOf: [PARENT] }, [PARENT]: { kind: "project" } },
    });
    const out = await decorateWorkspaceFacts(
      [row(PARENT, "Q3/Pricing", { kind: "project", links: [] }), row(CHILD, "Pricing model", { kind: "dashboard", links: produced })],
      facts,
      CTX
    );

    // Byte-for-byte the producer's array — NOT "Pricing", which is what this
    // module's basename rule would have made of "Q3/Pricing".
    expect(out[1]?.links).toBe(produced);
    expect(out[1]?.links?.[0]?.name).toBe("Q3/Pricing");
  });

  it("does not even read the store when every row arrived resolved", async () => {
    const facts = createInMemoryWorkspaceFactsStore({});
    const spy = vi.spyOn(facts, "getMany");
    const list = [row(PARENT, "Q3/Pricing", { links: [] })];
    const out = await decorateWorkspaceFacts(list, facts, CTX);
    expect(out).toBe(list);
    expect(spy).not.toHaveBeenCalled();
  });

  it("returns the list untouched when the host holds no facts store", async () => {
    const list = [row(PARENT, "/home/me/Docs")];
    expect(await decorateWorkspaceFacts(list, undefined, CTX)).toBe(list);
    expect(list[0]?.links).toBeUndefined();
  });
});
