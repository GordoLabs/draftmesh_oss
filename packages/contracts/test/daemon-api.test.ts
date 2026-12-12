import { describe, it, expect } from "vitest";
import {
  SYNC_ERRORS,
  classifyError,
  syncMessage,
  isErrorEnvelope,
  isBillingRefusalDetail,
  type SyncErrorCode,
  type ErrorLimit,
} from "../src/index.js";
import {
  AGENT_MEMORY_POLICIES,
  SKILL_INSTALL_GATES,
  MEMORY_ENTRY_MAX_BYTES,
  MEMORY_TOPIC_SLUG_MAX,
  isSkillInstallGate,
} from "../src/daemon-api.js";
import type { ForbiddenReason } from "../src/index.js";

function envelopeFor(code: SyncErrorCode): object {
  const policy = classifyError(code);
  const message =
    policy.action === "too_large" ? syncMessage(policy.action, { limitMb: 10 }) : syncMessage(policy.action);
  return { code, action: policy.action, message, retryable: policy.retryable };
}

describe("isErrorEnvelope", () => {
  it("accepts the bounded chunk nextIndex detail and rejects malformed indices", () => {
    for (const nextIndex of [0, 1, Number.MAX_SAFE_INTEGER]) {
      expect(isErrorEnvelope({ ...envelopeFor("bad_request"), detail: { nextIndex } })).toBe(true);
    }
    for (const nextIndex of [-1, 1.5, Infinity, NaN, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect(isErrorEnvelope({ ...envelopeFor("bad_request"), detail: { nextIndex } })).toBe(false);
    }
    expect(isErrorEnvelope(envelopeFor("upload_expired"))).toBe(true);
  });
  it("keeps accepting a ceiling refusal as an additive field without changing the existing guard", () => {
    const detail = "This account has reached its limit of 200 live guest links. Revoke or let some expire, then try again.";
    for (const limit of [
      { kind: "live_guest_links", ceiling: 200 },
      { kind: "live_guest_links", ceiling: 0 },
      { kind: "devices", ceiling: 4 },
    ] satisfies ErrorLimit[]) {
      const envelope = { ...envelopeFor("forbidden"), detail, limit };
      expect(isErrorEnvelope(envelope)).toBe(true);
      expect(envelope.detail).toBe(detail);
    }
    // Existing clients intentionally ignore unknown additive envelope fields.
    expect(isErrorEnvelope({ ...envelopeFor("forbidden"), detail, limit: { future: true } })).toBe(true);
    expect(isErrorEnvelope({ ...envelopeFor("forbidden"), code: "tenant_limit_reached", detail, limit: { kind: "live_guest_links", ceiling: 200 } })).toBe(false);
  });
  it("accepts only validated structured billing details on billing refusals", () => {
    const detail = { reason: "entitlement", plan: null, seatsUsed: null, seatLimit: null, canChangeSeats: false,
      sinceAt: "2026-08-01T00:00:00Z", graceEndsAt: "2026-08-31T00:00:00Z", admins: ["Ada"] };
    expect(isErrorEnvelope({ ...envelopeFor("unprocessable"), detail })).toBe(true);
    expect(isErrorEnvelope({ ...envelopeFor("forbidden"), detail })).toBe(false);
    expect(isErrorEnvelope({ ...envelopeFor("unprocessable"), detail: { ...detail, admins: [4] } })).toBe(false);
  });
  it("accepts the structured allowance detail only on an agent_allowance_exhausted envelope (issue #429)", () => {
    const base = { code: "agent_allowance_exhausted", action: "billing_recovery", message: "m", retryable: false };
    const detail = { used: 2000, allowance: 2000, credits: 0, periodResetsAt: "2026-10-01T00:00:00.000Z" };
    expect(isErrorEnvelope({ ...base, detail })).toBe(true);
    expect(isErrorEnvelope({ ...base, detail: { ...detail, used: -1 } })).toBe(false);
    expect(isErrorEnvelope({ ...base, detail: { ...detail, periodResetsAt: 5 } })).toBe(false);
    expect(isErrorEnvelope({ ...base, code: "forbidden", action: "reauth", detail })).toBe(false);
  });

  it("accepts a seat-limit detail with a seatLimit of 0 — the reviewer ceiling without the add-on (issue #428)", () => {
    const detail = { reason: "seat_limit", plan: "team", seatsUsed: 0, seatLimit: 0, canChangeSeats: true,
      sinceAt: null, graceEndsAt: null, admins: ["Ada"] };
    expect(isBillingRefusalDetail(detail)).toBe(true);
    expect(isErrorEnvelope({ ...envelopeFor("unprocessable"), detail })).toBe(true);
    expect(isBillingRefusalDetail({ ...detail, seatLimit: null })).toBe(true);
    expect(isBillingRefusalDetail({ ...detail, seatLimit: -1 })).toBe(false);
    expect(isBillingRefusalDetail({ ...detail, seatLimit: 1.5 })).toBe(false);
  });
  it("accepts an optional endedUnpaid flag and rejects a wrong-typed one (issue #1071 D4)", () => {
    const detail = { reason: "entitlement", plan: null, seatsUsed: null, seatLimit: null,
      sinceAt: "2026-08-01T00:00:00Z", graceEndsAt: null, admins: [] };
    expect(isBillingRefusalDetail(detail)).toBe(true);
    expect(isBillingRefusalDetail({ ...detail, endedUnpaid: true })).toBe(true);
    expect(isBillingRefusalDetail({ ...detail, endedUnpaid: false })).toBe(true);
    expect(isBillingRefusalDetail({ ...detail, endedUnpaid: "yes" })).toBe(false);
    expect(isErrorEnvelope({ ...envelopeFor("unprocessable"), detail: { ...detail, endedUnpaid: true } })).toBe(true);
  });
  it("accepts an optional tenantKind and rejects a wrong-typed one (issue #539)", () => {
    const detail = { reason: "entitlement", plan: null, seatsUsed: null, seatLimit: null,
      sinceAt: null, graceEndsAt: null, admins: [] };
    expect(isBillingRefusalDetail(detail)).toBe(true);
    expect(isBillingRefusalDetail({ ...detail, tenantKind: "personal" })).toBe(true);
    expect(isBillingRefusalDetail({ ...detail, tenantKind: "organization" })).toBe(true);
    expect(isBillingRefusalDetail({ ...detail, tenantKind: "invalid" })).toBe(false);
    expect(isBillingRefusalDetail({ ...detail, tenantKind: null })).toBe(false);
    expect(isErrorEnvelope({ ...envelopeFor("unprocessable"), detail: { ...detail, tenantKind: "personal" } })).toBe(true);
  });
  it("accepts the envelope the daemon host builds for every SyncErrorCode", () => {
    for (const code of Object.keys(SYNC_ERRORS) as SyncErrorCode[]) {
      expect(isErrorEnvelope(envelopeFor(code)), code).toBe(true);
    }
  });

  it("rejects non-envelope values", () => {
    expect(isErrorEnvelope(null)).toBe(false);
    expect(isErrorEnvelope(undefined)).toBe(false);
    expect(isErrorEnvelope("unauthorized")).toBe(false);
    expect(isErrorEnvelope({})).toBe(false);
    expect(
      isErrorEnvelope({ code: "nope", action: "reauth", message: "m", retryable: false })
    ).toBe(false);
    expect(
      isErrorEnvelope({ code: "unauthorized", action: "explode", message: "m", retryable: false })
    ).toBe(false);
    expect(
      isErrorEnvelope({ code: "unauthorized", action: "reauth", message: 42, retryable: false })
    ).toBe(false);
    expect(isErrorEnvelope({ code: "unauthorized", action: "reauth", message: "m" })).toBe(false);
  });

  it("accepts a forbidden carrying its structured fields (issue #280) — they ride additively", () => {
    expect(
      isErrorEnvelope({
        ...envelopeFor("forbidden"),
        reason: "capability_too_low",
        capability: "suggest",
        required: "edit",
      })
    ).toBe(true);
    expect(
      isErrorEnvelope({
        ...envelopeFor("forbidden"),
        reason: "agent_enumeration_ceiling",
        capability: "suggest",
      })
    ).toBe(true);
    expect(
      isErrorEnvelope({
        ...envelopeFor("forbidden"),
        reason: "decide_not_granted",
        capability: "edit",
      })
    ).toBe(true);
    // Issue #290: the close-right refusal — an addressed marker is its
    // addressee's to close — carries all three the same way.
    expect(
      isErrorEnvelope({
        ...envelopeFor("forbidden"),
        reason: "not_addressee",
        capability: "comment",
        required: "edit",
      })
    ).toBe(true);
    // Issue #428: the reviewer-seat ceiling carries the served rung (at most
    // `suggest`) and the `edit` it would need, the same way. Typed, so the
    // union dropping the reason is a typecheck failure here.
    const reviewerCeiling: ForbiddenReason = "reviewer_seat_ceiling";
    expect(
      isErrorEnvelope({
        ...envelopeFor("forbidden"),
        reason: reviewerCeiling,
        capability: "suggest",
        required: "edit",
      })
    ).toBe(true);
    // Issue #1708: a purge refused to someone who can delete and restore but
    // is not an admin. No rung lifts it, so it carries neither capability
    // field, only the sentence. Typed, like the one above.
    const adminRequired: ForbiddenReason = "admin_required";
    expect(
      isErrorEnvelope({
        ...envelopeFor("forbidden"),
        reason: adminRequired,
        detail: "Only an admin can purge a document.",
      })
    ).toBe(true);
  });

  it("rejects {code:'toString',…} — Object.hasOwn guards against prototype-chain poisoning", () => {
    // "toString" exists on Object.prototype but NOT as an own property of SYNC_ERRORS,
    // so hasOwn must return false.
    expect(
      isErrorEnvelope({ code: "toString", action: "reauth", message: "m", retryable: false })
    ).toBe(false);
  });
});

describe("agent memory policy (issue #707)", () => {
  it("AGENT_MEMORY_POLICIES is exactly direct, propose, off — loosest to tightest", () => {
    expect([...AGENT_MEMORY_POLICIES]).toEqual(["direct", "propose", "off"]);
  });
});

describe("skill install gate (issue #707)", () => {
  it("SKILL_INSTALL_GATES is exactly latest, approved", () => {
    expect([...SKILL_INSTALL_GATES]).toEqual(["latest", "approved"]);
  });

  it("isSkillInstallGate accepts exactly the two gates", () => {
    for (const g of SKILL_INSTALL_GATES) expect(isSkillInstallGate(g)).toBe(true);
    for (const v of ["Latest", "direct", "off", "", null, undefined, 1, {}]) {
      expect(isSkillInstallGate(v), String(v)).toBe(false);
    }
  });

  it("memory entry limits are the spec's numbers", () => {
    expect(MEMORY_ENTRY_MAX_BYTES).toBe(4096);
    expect(MEMORY_TOPIC_SLUG_MAX).toBe(48);
  });
});

// Issue #1709 phase 2 (specs/account-deletion-design.md 5.11): the structured
// detail of a `deletion_blocked` refusal crosses the trust boundary like the
// others: a recognized reason, and names only.
describe("deletion_blocked envelopes (#1709)", () => {
  const envelope = (detail: unknown, code = "deletion_blocked"): unknown => ({
    code,
    action: "view_existing",
    message: "You are the last admin of an organization.",
    retryable: false,
    detail,
  });

  it("accepts every reason the contract names, with or without the organizations", async () => {
    const { DELETION_BLOCKED_MESSAGES, isDeletionBlockedDetail } = await import("../src/index.js");
    for (const reason of Object.keys(DELETION_BLOCKED_MESSAGES)) {
      expect(isDeletionBlockedDetail({ reason }), reason).toBe(true);
      expect(isDeletionBlockedDetail({ reason, organizations: ["Acme Co", "Beta LLC"] }), reason).toBe(true);
      expect(isErrorEnvelope(envelope({ reason })), reason).toBe(true);
    }
    expect(isErrorEnvelope(envelope({ reason: "owns_organization", organizations: ["Acme Co"] }))).toBe(true);
    // A plain sentence is still a detail, as on every code.
    expect(isErrorEnvelope(envelope("why"))).toBe(true);
  });

  it("refuses a reason it does not know, a malformed list, and the shape under any other code", async () => {
    const { isDeletionBlockedDetail } = await import("../src/index.js");
    for (const bad of [null, [], {}, { reason: "because" }, { reason: "toString" }, { reason: 1 }, { reason: "last_admin", organizations: "Acme Co" }, { reason: "last_admin", organizations: [1] }]) {
      expect(isDeletionBlockedDetail(bad), JSON.stringify(bad)).toBe(false);
      expect(isErrorEnvelope(envelope(bad)), JSON.stringify(bad)).toBe(false);
    }
    expect(isErrorEnvelope(envelope({ reason: "last_admin" }, "forbidden"))).toBe(false);
    expect(isErrorEnvelope(envelope({ reason: "last_admin" }, "deletion_owner_only"))).toBe(false);
  });
});
