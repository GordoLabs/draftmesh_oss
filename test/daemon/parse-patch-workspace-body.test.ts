// PATCH /v1/workspaces/{ws} body validator — the sync toggle (HOST-002), the
// workspace kind (#257 D1) and the skill install gate (#707). The
// local-assistants switches (#309 D1) are gone in Phase 4.
import { describe, it, expect } from "vitest";
import { tryParsePatchWorkspaceBody } from "../../apps/daemon/src/parse.js";

describe("tryParsePatchWorkspaceBody", () => {
  // Phase 4: the local-assistant switches are gone — draftmesh.policy.yml
  // governs agents — so a body carrying one is an unknown-key 400.
  it("refuses either local-assistant switch as an unknown key, whatever its value", () => {
    for (const key of ["localAssistantsMayDecide", "localAssistantsMaySave"]) {
      for (const value of [true, false, "true", null]) {
        expect(tryParsePatchWorkspaceBody({ [key]: value })).toEqual({ ok: false, error: `unknown key: "${key}"` });
      }
    }
    expect(tryParsePatchWorkspaceBody({ syncEnabled: false, kind: "skill", localAssistantsMayDecide: true })).toEqual({
      ok: false,
      error: 'unknown key: "localAssistantsMayDecide"',
    });
  });

  it("accepts the sync toggle and the kind, wrapping only the kind", () => {
    expect(tryParsePatchWorkspaceBody({ syncEnabled: true })).toEqual({
      ok: true,
      value: { syncEnabled: true },
    });
    expect(tryParsePatchWorkspaceBody({ kind: null })).toEqual({
      ok: true,
      value: { kind: { value: null } },
    });
    expect(tryParsePatchWorkspaceBody({ syncEnabled: false, kind: "skill" })).toEqual({
      ok: true,
      value: { syncEnabled: false, kind: { value: "skill" } },
    });
  });

  it("rejects a non-boolean sync toggle by name", () => {
    for (const value of ["true", 1, null, {}, []]) {
      expect(tryParsePatchWorkspaceBody({ syncEnabled: value })).toEqual({
        ok: false, error: '"syncEnabled" must be a boolean',
      });
    }
  });

  it("the empty-body error names every field a client could have set", () => {
    const r = tryParsePatchWorkspaceBody({});
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe('body must set "syncEnabled", "kind" and/or "skillInstallGate"');
    }
  });

  it("issue #707: wraps skillInstallGate unvalidated, like kind (a present null clears)", () => {
    expect(tryParsePatchWorkspaceBody({ skillInstallGate: null })).toEqual({
      ok: true,
      value: { skillInstallGate: { value: null } },
    });
    // The value is the ROUTE's to validate, so a bogus one still parses.
    expect(tryParsePatchWorkspaceBody({ skillInstallGate: "sometimes" })).toEqual({
      ok: true,
      value: { skillInstallGate: { value: "sometimes" } },
    });
    // Memory policy is gone: an unknown key.
    expect(tryParsePatchWorkspaceBody({ agentMemoryPolicy: "propose" }).ok).toBe(false);
  });

  it("rejects a non-object body and unknown keys", () => {
    expect(tryParsePatchWorkspaceBody(null).ok).toBe(false);
    expect(tryParsePatchWorkspaceBody([]).ok).toBe(false);
    const r = tryParsePatchWorkspaceBody({ syncEnabled: true, nope: 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('unknown key: "nope"');
  });
});
