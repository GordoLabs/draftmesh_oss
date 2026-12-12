import { describe, expect, it } from "vitest";
import { assertNever, errorSpec, SYNC_ERRORS, type SyncErrorCode } from "../src/errors.js";

const expected: Record<SyncErrorCode, { status: number; tag: string }> = {
  session_revocation_incomplete: { status: 503, tag: "auth.revocation_incomplete" },
  unauthorized:        { status: 401, tag: "auth.unauthorized" },
  forbidden:           { status: 403, tag: "authz.denied" },
  agent_allowance_exhausted: { status: 403, tag: "billing.agent_allowance_exhausted" },
  legal_acceptance_required: { status: 403, tag: "legal.acceptance_required" },
  not_found:           { status: 404, tag: "resource.not_found" },
  gone:                { status: 410, tag: "guestlink.gone" },
  precondition_failed: { status: 412, tag: "sync.stale" },
  payload_too_large:   { status: 413, tag: "doc.too_large" },
  rate_limited:        { status: 429, tag: "api.rate_limited" },
  bad_request:         { status: 400, tag: "request.malformed" },
  insecure_transport:  { status: 400, tag: "transport.insecure" },
  base_required:       { status: 400, tag: "request.base_required" },
  resolution_invalid:  { status: 422, tag: "conflict.resolution_invalid" },
  unprocessable:       { status: 422, tag: "request.unprocessable" },
  already_exists:      { status: 409, tag: "request.already_exists" },
  checkout_completed:  { status: 409, tag: "billing.checkout_completed" },
  unsupported_format:  { status: 400, tag: "doc.unsupported_format" },
  invalid_json:        { status: 400, tag: "doc.invalid_json" },
  invalid_reference:   { status: 400, tag: "doc.invalid_reference" },
  path_refused:        { status: 400, tag: "doc.path_refused" },
  feature_unavailable: { status: 501, tag: "feature.unavailable" },
  suggestion_orphaned: { status: 409, tag: "marker.orphaned" },
  anchor_not_found:    { status: 409, tag: "doc.anchor_not_found" },
  upload_expired:      { status: 410, tag: "doc.upload_expired" },
  folder_not_empty:    { status: 409, tag: "workspace.folder_not_empty" },
  agent_access_disabled:    { status: 403, tag: "authz.agent_access_disabled" },
  connector_access_blocked: { status: 403, tag: "authz.connector_blocked" },
  member_suspended: { status: 403, tag: "authz.member_suspended" },
  kind_invalid:        { status: 400, tag: "workspace.kind_invalid" },
  link_not_owner:      { status: 403, tag: "authz.link_not_owner" },
  export_owner_only:   { status: 403, tag: "authz.export_owner_only" },
  deletion_owner_only: { status: 403, tag: "authz.deletion_owner_only" },
  deletion_blocked:    { status: 409, tag: "deletion.blocked" },
  link_cycle:          { status: 409, tag: "workspace.link_cycle" },
  link_request_stale:  { status: 409, tag: "workspace.link_request_stale" },
  skill_invalid:       { status: 422, tag: "workspace.skill_invalid" },
  memory_workspace_required: { status: 422, tag: "workspace.memory_required" },
  memory_policy_off:   { status: 403, tag: "authz.memory_policy_off" },
  memory_secret_detected: { status: 422, tag: "doc.memory_secret_detected" },
  memory_entry_too_large: { status: 422, tag: "doc.memory_entry_too_large" },
  skill_not_approved:  { status: 422, tag: "workspace.skill_not_approved" },
  skill_install_gate_required: { status: 403, tag: "authz.skill_install_gate_required" },
  guest_link_not_allowed_for_kind: { status: 422, tag: "share.guest_link_not_allowed_for_kind" },
  signal_contained:    { status: 409, tag: "security.signal_contained" },
  uncertain_result:    { status: 409, tag: "mcp.result_uncertain" },
  human_required:      { status: 403, tag: "authz.human_required" },
  server_error:        { status: 500, tag: "sync.server_error" },
};

describe("assertNever", () => {
  it("throws at runtime when reached", () => {
    expect(() => assertNever("nope" as never)).toThrow();
  });
});

describe("SYNC_ERRORS and errorSpec", () => {
  for (const [code, spec] of Object.entries(expected) as [SyncErrorCode, { status: number; tag: string }][]) {
    it(`code "${code}" maps to status ${spec.status} and tag "${spec.tag}"`, () => {
      const fromMap = SYNC_ERRORS[code];
      expect(fromMap.status).toBe(spec.status);
      expect(fromMap.tag).toBe(spec.tag);

      const fromFn = errorSpec(code);
      expect(fromFn.status).toBe(spec.status);
      expect(fromFn.tag).toBe(spec.tag);
    });
  }
});

describe("admin kill-switch error codes (issue #50)", () => {
  it("both are 403s, distinct from each other and from `forbidden`", () => {
    expect(errorSpec("agent_access_disabled")).toEqual({
      status: 403,
      tag: "authz.agent_access_disabled",
    });
    expect(errorSpec("connector_access_blocked")).toEqual({
      status: 403,
      tag: "authz.connector_blocked",
    });
    // Same status as `forbidden`, deliberately different TAG: a governance
    // refusal and a missing grant are different operator questions, and the
    // tags are what a log query splits them by.
    expect(errorSpec("forbidden").status).toBe(403);
    const tags = new Set([
      errorSpec("forbidden").tag,
      errorSpec("agent_access_disabled").tag,
      errorSpec("connector_access_blocked").tag,
    ]);
    expect(tags.size).toBe(3);
  });

  it("is NOT a 401 — the credential is valid and re-auth cannot clear it", () => {
    // The whole point of the split from the door's indistinguishable 401: an
    // MCP client that gets 401 starts an OAuth flow, and would come back with
    // a fresh token that is refused identically.
    expect(errorSpec("agent_access_disabled").status).not.toBe(401);
    expect(errorSpec("connector_access_blocked").status).not.toBe(401);
  });
});

describe("json data-doc error codes", () => {
  it("unsupported_format, invalid_json and invalid_reference are 400s", () => {
    expect(errorSpec("unsupported_format")).toEqual({ status: 400, tag: "doc.unsupported_format" });
    expect(errorSpec("invalid_json")).toEqual({ status: 400, tag: "doc.invalid_json" });
    expect(errorSpec("invalid_reference")).toEqual({ status: 400, tag: "doc.invalid_reference" });
  });
});

describe("workspace types and links error codes (issue #257)", () => {
  it("link_not_owner is a 403 with its OWN tag, distinct from `forbidden`", () => {
    expect(errorSpec("link_not_owner")).toEqual({ status: 403, tag: "authz.link_not_owner" });
    expect(errorSpec("link_not_owner").tag).not.toBe(errorSpec("forbidden").tag);
  });

  it("link_cycle is a 409 with its own tag, distinct from every other 409", () => {
    expect(errorSpec("link_cycle").status).toBe(409);
    const otherTags = (["already_exists", "suggestion_orphaned", "folder_not_empty"] as const).map(
      (code) => errorSpec(code).tag
    );
    expect(otherTags).not.toContain(errorSpec("link_cycle").tag);
  });

  it("kind_invalid is a 400 and skill_invalid a 422 — a bad enum vs. content that is not yet a skill", () => {
    expect(errorSpec("kind_invalid")).toEqual({ status: 400, tag: "workspace.kind_invalid" });
    expect(errorSpec("skill_invalid")).toEqual({ status: 422, tag: "workspace.skill_invalid" });
  });
});
