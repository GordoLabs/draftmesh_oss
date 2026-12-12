// DENG-002 / DENG-003 parse validators: tryParseSignInBody, tryParseResolveBody.

import { describe, it, expect } from "vitest";
import { tryParseSignInBody, tryParseResolveBody } from "../src/parse.js";

describe("tryParseSignInBody (DENG-002)", () => {
  it("accepts a non-empty credential", () => {
    const r = tryParseSignInBody({ credential: "tok" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.credential).toBe("tok");
  });

  it("rejects a missing credential", () => {
    expect(tryParseSignInBody({}).ok).toBe(false);
  });

  it("rejects an empty credential", () => {
    expect(tryParseSignInBody({ credential: "" }).ok).toBe(false);
  });

  it("rejects a non-string credential", () => {
    expect(tryParseSignInBody({ credential: 1 }).ok).toBe(false);
  });

  it("rejects unknown keys", () => {
    expect(tryParseSignInBody({ credential: "x", extra: 1 }).ok).toBe(false);
  });

  it("rejects a non-object body", () => {
    expect(tryParseSignInBody("nope").ok).toBe(false);
    expect(tryParseSignInBody(null).ok).toBe(false);
    expect(tryParseSignInBody([]).ok).toBe(false);
  });
});

describe("tryParseResolveBody (DENG-003)", () => {
  it("accepts a well-formed resolution", () => {
    const r = tryParseResolveBody({
      resolution: {
        doc_path: "plan.md",
        choices: [{ conflict_id: "c1", verb: "take_ours" }],
      },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.resolution.doc_path).toBe("plan.md");
      expect(r.value.resolution.choices[0]?.verb).toBe("take_ours");
    }
  });

  it("accepts a custom choice with custom_text", () => {
    const r = tryParseResolveBody({
      resolution: {
        doc_path: "plan.md",
        choices: [{ conflict_id: "c1", verb: "custom", custom_text: "merged" }],
      },
    });
    expect(r.ok).toBe(true);
  });

  it("accepts an empty choices array (engine validates completeness)", () => {
    const r = tryParseResolveBody({ resolution: { doc_path: "plan.md", choices: [] } });
    expect(r.ok).toBe(true);
  });

  it("rejects a missing resolution", () => {
    expect(tryParseResolveBody({}).ok).toBe(false);
  });

  it("rejects a non-object resolution", () => {
    expect(tryParseResolveBody({ resolution: "x" }).ok).toBe(false);
  });

  it("rejects a non-string doc_path", () => {
    expect(tryParseResolveBody({ resolution: { doc_path: 1, choices: [] } }).ok).toBe(false);
  });

  it("rejects non-array choices", () => {
    expect(tryParseResolveBody({ resolution: { doc_path: "p", choices: {} } }).ok).toBe(false);
  });

  it("rejects an invalid verb", () => {
    const r = tryParseResolveBody({
      resolution: { doc_path: "p", choices: [{ conflict_id: "c1", verb: "nope" }] },
    });
    expect(r.ok).toBe(false);
  });

  it("rejects a non-string custom_text", () => {
    const r = tryParseResolveBody({
      resolution: { doc_path: "p", choices: [{ conflict_id: "c1", verb: "custom", custom_text: 1 }] },
    });
    expect(r.ok).toBe(false);
  });

  it("rejects unknown top-level and resolution keys", () => {
    expect(tryParseResolveBody({ resolution: { doc_path: "p", choices: [] }, extra: 1 }).ok).toBe(false);
    expect(tryParseResolveBody({ resolution: { doc_path: "p", choices: [], extra: 1 } }).ok).toBe(false);
  });
});
