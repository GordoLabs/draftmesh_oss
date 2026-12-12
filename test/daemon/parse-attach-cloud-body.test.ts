// ACCT-003: POST /v1/workspaces/attach-cloud body validator.
import { describe, it, expect } from "vitest";
import { tryParseAttachCloudBody } from "../../apps/daemon/src/parse.js";

describe("tryParseAttachCloudBody", () => {
  it("accepts a well-formed body", () => {
    const r = tryParseAttachCloudBody({
      cloudWorkspaceId: "01JZW7YRJD0000000000000000",
      path: "/tmp/ws",
    });
    expect(r).toEqual({
      ok: true,
      value: { cloudWorkspaceId: "01JZW7YRJD0000000000000000", path: "/tmp/ws" },
    });
  });

  it("rejects a non-object body", () => {
    expect(tryParseAttachCloudBody(null).ok).toBe(false);
    expect(tryParseAttachCloudBody("x").ok).toBe(false);
    expect(tryParseAttachCloudBody([]).ok).toBe(false);
  });

  it("rejects a missing or empty cloudWorkspaceId", () => {
    expect(tryParseAttachCloudBody({ path: "/tmp/ws" }).ok).toBe(false);
    expect(tryParseAttachCloudBody({ cloudWorkspaceId: "", path: "/tmp/ws" }).ok).toBe(false);
    expect(tryParseAttachCloudBody({ cloudWorkspaceId: 7, path: "/tmp/ws" }).ok).toBe(false);
  });

  it("rejects a missing or empty path", () => {
    expect(tryParseAttachCloudBody({ cloudWorkspaceId: "01JZW7YRJD0000000000000000" }).ok).toBe(false);
    expect(tryParseAttachCloudBody({ cloudWorkspaceId: "01JZW7YRJD0000000000000000", path: "" }).ok).toBe(false);
  });

  it("rejects unknown keys", () => {
    expect(
      tryParseAttachCloudBody({
        cloudWorkspaceId: "01JZW7YRJD0000000000000000",
        path: "/tmp/ws",
        extra: true,
      }).ok
    ).toBe(false);
  });
});
