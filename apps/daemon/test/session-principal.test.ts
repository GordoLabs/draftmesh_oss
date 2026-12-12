// CWEB-003 — sessionHeaderPrincipal: the cloud host's per-request principal
// parse over the front listener's verified `x-dm-principal-*` headers.
import { describe, it, expect } from "vitest";
import { sessionHeaderPrincipal } from "../src/cloud/session-principal.js";

describe("sessionHeaderPrincipal", () => {
  it("parses the full verified header set into a user principal", () => {
    const p = sessionHeaderPrincipal({
      "x-dm-principal-id": "user_01ABC",
      "x-dm-principal-email": "dana@example.com",
      "x-dm-principal-org": "org_01XYZ",
      "x-dm-principal-display": "Dana Lee",
    });
    expect(p).toEqual({
      principalId: "user_01ABC",
      displayName: "Dana Lee",
      email: "dana@example.com",
      principalKind: "user",
    });
  });

  it("maps an empty email header to null (never fabricated) and falls back display to the id", () => {
    const p = sessionHeaderPrincipal({
      "x-dm-principal-id": "user_01ABC",
      "x-dm-principal-email": "",
      "x-dm-principal-org": "org_01XYZ",
      "x-dm-principal-display": "",
    });
    expect(p).toEqual({
      principalId: "user_01ABC",
      displayName: "user_01ABC",
      email: null,
      principalKind: "user",
    });
  });

  it("falls back display to the email when the session has no name", () => {
    const p = sessionHeaderPrincipal({
      "x-dm-principal-id": "user_01ABC",
      "x-dm-principal-email": "dana@example.com",
      "x-dm-principal-org": "org_01XYZ",
      "x-dm-principal-display": "",
    });
    expect(p?.displayName).toBe("dana@example.com");
  });

  it("returns null when the id header is absent or empty (invariant violation, no partial identity)", () => {
    expect(
      sessionHeaderPrincipal({
        "x-dm-principal-email": "dana@example.com",
        "x-dm-principal-org": "org_01XYZ",
      })
    ).toBeNull();
    expect(
      sessionHeaderPrincipal({
        "x-dm-principal-id": "",
        "x-dm-principal-email": "dana@example.com",
        "x-dm-principal-org": "org_01XYZ",
      })
    ).toBeNull();
  });

  // Post-MT-003 (c53d94fd): an org-less (personal) session is forwarded with an
  // absent/empty org header and is a VALID identity — it resolves to the
  // caller's personal tenant. The org header is deliberately not required.
  it("still parses an identity when the org header is absent or empty (personal session, MT-003)", () => {
    expect(
      sessionHeaderPrincipal({
        "x-dm-principal-id": "user_01ABC",
        "x-dm-principal-email": "dana@example.com",
      })
    ).toEqual({
      principalId: "user_01ABC",
      displayName: "dana@example.com",
      email: "dana@example.com",
      principalKind: "user",
    });
    expect(
      sessionHeaderPrincipal({
        "x-dm-principal-id": "user_01ABC",
        "x-dm-principal-email": "dana@example.com",
        "x-dm-principal-org": "",
      })
    ).toEqual({
      principalId: "user_01ABC",
      displayName: "dana@example.com",
      email: "dana@example.com",
      principalKind: "user",
    });
  });

  it("returns null on no headers at all", () => {
    expect(sessionHeaderPrincipal({})).toBeNull();
  });

  it("rejects multi-valued headers (never picks one of several identities)", () => {
    expect(
      sessionHeaderPrincipal({
        "x-dm-principal-id": ["user_a", "user_b"] as unknown as string,
        "x-dm-principal-email": "dana@example.com",
        "x-dm-principal-org": "org_01XYZ",
      })
    ).toBeNull();
  });
});
