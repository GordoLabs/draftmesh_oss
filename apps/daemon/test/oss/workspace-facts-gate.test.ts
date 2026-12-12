import { describe, expect, it, vi } from "vitest";

import type { DocAccessContext } from "@draftmesh/engine/docs/doc-store";
import type { Action, Decision } from "@draftmesh/engine/policy/types";

import {
  WorkspaceFactsError,
  createInMemoryWorkspaceFactsStore,
  type WorkspaceFactsStore,
} from "../../src/workspaces/facts-store.js";
import { FACTS_GATE_MEMBERS, gateWorkspaceFacts } from "../../src/oss/workspace-facts-gate.js";

const CTX = { principalId: "01MEMBER" } as unknown as DocAccessContext;
const A = "01AAAAAAAAAAAAAAAAAAAAAAAA";
const B = "01BBBBBBBBBBBBBBBBBBBBBBBB";

function mayReturning(decision: Decision) {
  return vi.fn(async (_ctx: DocAccessContext, _action: Action, _path: string | null): Promise<Decision> => decision);
}

async function refusal(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => null,
    (e: unknown) => e,
  );
}

describe("gateWorkspaceFacts", () => {
  it("forwards every mutation when organize_workspace is allowed", async () => {
    const inner = createInMemoryWorkspaceFactsStore();
    const may = mayReturning("allow");
    const gated = gateWorkspaceFacts(inner, may);

    await gated.setKind(A, "project", CTX);
    await gated.link(A, B, CTX);
    await gated.relate(A, B, CTX);
    expect(await inner.get(A)).toMatchObject({ kind: "project", partOf: [B], related: [B] });

    await gated.unrelate(A, B, CTX);
    await gated.unlink(A, B, CTX);
    expect(await inner.get(A)).toMatchObject({ kind: "project", partOf: [], related: [] });

    await gated.restoreRelated?.(A, B, CTX);
    expect((await inner.get(A)).related).toEqual([B]);

    expect(may).toHaveBeenCalled();
    for (const call of may.mock.calls) {
      expect(call[0]).toBe(CTX);
      expect(call[1]).toBe("organize_workspace");
      expect(call[2]).toBeNull();
    }
  });

  for (const decision of ["deny", "human_required"] as const) {
    it(`refuses every mutation with link_not_owner on ${decision}, leaving the inner store untouched`, async () => {
      const inner = createInMemoryWorkspaceFactsStore({ seed: { [A]: { kind: "skill", partOf: [B], related: [B] } } });
      const before = JSON.stringify([await inner.get(A), await inner.get(B)]);
      const gated = gateWorkspaceFacts(inner, mayReturning(decision));
      const attempts: Array<() => Promise<void>> = [
        () => gated.setKind(A, "project", CTX),
        () => gated.link(B, A, CTX),
        () => gated.unlink(A, B, CTX),
        () => gated.relate(B, A, CTX),
        () => gated.unrelate(A, B, CTX),
        () => gated.restoreRelated!(A, B, CTX),
      ];
      for (const attempt of attempts) {
        const err = await refusal(attempt());
        expect(err).toBeInstanceOf(WorkspaceFactsError);
        expect((err as WorkspaceFactsError).code).toBe("link_not_owner");
      }
      expect(JSON.stringify([await inner.get(A), await inner.get(B)])).toBe(before);
    });
  }

  it("forwards get, getMany and children without consulting may", async () => {
    const inner = createInMemoryWorkspaceFactsStore({ seed: { [A]: { kind: "project", partOf: [B] } } });
    const may = mayReturning("deny");
    const gated = gateWorkspaceFacts(inner, may);
    expect(await gated.get(A)).toMatchObject({ kind: "project", partOf: [B] });
    expect((await gated.getMany([A, B])).get(A)).toMatchObject({ kind: "project" });
    expect(await gated.children(B, CTX)).toEqual([A]);
    expect(may).not.toHaveBeenCalled();
  });

  it("omits the cut memory-policy and skill-gate setters", () => {
    const inner = createInMemoryWorkspaceFactsStore();
    expect(typeof inner.setAgentMemoryPolicy).toBe("function");
    const gated = gateWorkspaceFacts(inner, mayReturning("allow"));
    expect("setAgentMemoryPolicy" in gated).toBe(false);
    expect("setSkillInstallGate" in gated).toBe(false);
    expect(gated.setAgentMemoryPolicy).toBeUndefined();
  });

  it("defines restoreRelated only when the inner store has it", () => {
    const inner = createInMemoryWorkspaceFactsStore();
    const { restoreRelated: _drop, ...rest } = inner;
    const without: WorkspaceFactsStore = rest;
    expect("restoreRelated" in gateWorkspaceFacts(without, mayReturning("allow"))).toBe(false);
    expect(typeof gateWorkspaceFacts(inner, mayReturning("allow")).restoreRelated).toBe("function");
  });

  it("classifies every member of a real facts store, and the gated store exposes exactly the non-omitted ones", () => {
    const inner = createInMemoryWorkspaceFactsStore();
    const table = Object.keys(FACTS_GATE_MEMBERS).sort();
    for (const key of Object.keys(inner)) expect(table).toContain(key);
    const gated = gateWorkspaceFacts(inner, mayReturning("allow"));
    const expected = Object.entries(FACTS_GATE_MEMBERS)
      .filter(([key, rule]) => rule !== "omit" && key in inner)
      .map(([key]) => key)
      .sort();
    expect(Object.keys(gated).sort()).toEqual(expected);
  });
});
