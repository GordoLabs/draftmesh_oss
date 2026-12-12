import { describe, expect, it } from "vitest";
import { isErrorEnvelope } from "@draftmesh/contracts";
import { toErrorEnvelope } from "../src/errors.js";

const FACTS = {
  source: "request" as const,
  action: "approve",
  roles: ["owner" as const, "editor" as const],
  markerId: "r1",
  requires: "human" as const,
};

describe("toErrorEnvelope: human_required", () => {
  it("carries the validated humanRequired facts, action ask_human, detail as given", () => {
    const envelope = toErrorEnvelope({ code: "human_required", detail: "x", humanRequired: FACTS });
    expect(envelope).toEqual({
      code: "human_required",
      action: "ask_human",
      message: "A person needs to make this decision. Hand it to them.",
      retryable: false,
      detail: "x",
      humanRequired: FACTS,
    });
    expect(envelope.humanRequired).not.toBe(FACTS);
    expect(isErrorEnvelope(envelope)).toBe(true);
  });

  it("rebuilds the facts, dropping unknown roles and extra keys", () => {
    const envelope = toErrorEnvelope({
      code: "human_required",
      detail: "x",
      humanRequired: { ...FACTS, roles: ["admin", "editor", "owner"], secret: "leak" } as never,
    });
    expect(envelope.humanRequired).toEqual({ ...FACTS, roles: ["owner", "editor"] });
  });

  it.each([
    ["a bad source", { ...FACTS, source: "nope" }],
    ["an empty action", { ...FACTS, action: "" }],
    ["a string", "human"],
    ["null", null],
  ])("drops a malformed humanRequired (%s)", (_label, bad) => {
    const envelope = toErrorEnvelope({ code: "human_required", detail: "x", humanRequired: bad as never });
    expect(envelope).not.toHaveProperty("humanRequired");
    expect(envelope.action).toBe("ask_human");
    expect(envelope.detail).toBe("x");
  });

  it("never carries humanRequired on another code", () => {
    const envelope = toErrorEnvelope({ code: "forbidden", humanRequired: FACTS });
    expect(envelope).not.toHaveProperty("humanRequired");
  });
});
