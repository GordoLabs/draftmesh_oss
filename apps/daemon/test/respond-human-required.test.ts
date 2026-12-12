/**
 * Phase 4: `docErrorBody` carries a `human_required` refusal's facts, rebuilt
 * field by field (`humanRequiredFactsOf`): nothing a decorator handed down
 * beyond the published shape reaches the wire, and a malformed value is dropped.
 */
import { describe, expect, it } from "vitest";
import type { DocError } from "../src/types.js";
import { docErrorBody, errorEnvelope } from "../src/routes/respond.js";

describe("docErrorBody — human_required", () => {
  it("is a 403 with the code, the detail and the rebuilt facts (extra keys dropped)", () => {
    const error = {
      code: "human_required",
      detail: "x",
      humanRequired: {
        source: "rule",
        action: "approve",
        roles: ["owner", "editor"],
        ruleIndex: 0,
        policyPath: "draftmesh.policy.yml",
        extra: 1,
      },
    } as unknown as DocError;
    const { status, body } = docErrorBody(error);
    expect(status).toBe(403);
    expect(body["code"]).toBe("human_required");
    expect(body["action"]).toBe("ask_human");
    expect(body["retryable"]).toBe(false);
    expect(body["detail"]).toBe("x");
    expect(body["humanRequired"]).toEqual({
      source: "rule",
      action: "approve",
      roles: ["owner", "editor"],
      ruleIndex: 0,
      policyPath: "draftmesh.policy.yml",
    });
    // A fresh object, never the decorator's own.
    expect(body["humanRequired"]).not.toBe((error as { humanRequired: unknown }).humanRequired);
  });

  it("omits the key when the facts are malformed or absent", () => {
    for (const humanRequired of [{ source: "nope", action: "approve", roles: [] }, { action: "approve" }, "rule", null, undefined]) {
      const { status, body } = docErrorBody({ code: "human_required", detail: "x", humanRequired } as unknown as DocError);
      expect(status).toBe(403);
      expect("humanRequired" in body).toBe(false);
    }
  });

  it("never attaches facts to another code", () => {
    const { body } = docErrorBody({
      code: "forbidden",
      humanRequired: { source: "rule", action: "approve", roles: ["owner"] },
    } as unknown as DocError);
    expect("humanRequired" in body).toBe(false);
  });

  it("the bare envelope is the SYNC_ERRORS 403", () => {
    expect(errorEnvelope("human_required").status).toBe(403);
  });
});
