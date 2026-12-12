// Issue #741 (stale-signoff spec D12): who a text change would affect.
import { describe, expect, it } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { marker } from "./helpers";
import {
  acceptStalesLine,
  currentApprovals,
  signedEditCopy,
  signedEditWarning,
} from "../src/workspaces/signed-edit";

const CURRENT = "sha256:current";
const OLD = "sha256:old";
const GUEST = `gl_${"01HX9Z8Y7W6V5T4S3R2Q1P0N0M"}_sess1234`;

function approval(id: string, author: string, principalId: string, pins: string, at = "2026-10-25T10:00:00.000Z"): Annotation {
  return marker({
    id,
    type: "approval",
    author,
    principalId,
    timestamp: at,
    payload: { decision: "approved", contentHash: pins },
  });
}

function comment(id: string, author: string, principalId: string, status: "open" | "resolved" = "open"): Annotation {
  return marker({ id, type: "comment", author, principalId, status, payload: { text: "Hm" } });
}

describe("signedEditWarning (#741 D12)", () => {
  it("names the current approvals, newest first, and skips a stale one", () => {
    const w = signedEditWarning(
      [
        approval("a1", "Grace Okafor", "p-grace", CURRENT, "2026-10-25T09:00:00.000Z"),
        approval("a2", "Kenji Tanaka", "p-kenji", CURRENT, "2026-10-25T11:00:00.000Z"),
        approval("a3", "Raj", "p-raj", OLD),
      ],
      CURRENT
    );
    expect(w).toEqual({ signers: ["Kenji Tanaka", "Grace Okafor"], guestComments: [] });
  });

  it("open guest comments alone trigger it, counted per guest", () => {
    const w = signedEditWarning(
      [comment("c1", "Elena Ruiz", GUEST), comment("c2", "Elena Ruiz", GUEST), comment("c3", "Elena Ruiz", GUEST, "resolved")],
      CURRENT
    );
    expect(w).toEqual({ signers: [], guestComments: [{ name: "Elena Ruiz", count: 2 }] });
  });

  it("a member's open comment alone does not", () => {
    expect(signedEditWarning([comment("c1", "Dana", "p-dana")], CURRENT)).toBeNull();
  });

  it("no evidence, no warning: an empty contentHash names no signer", () => {
    expect(signedEditWarning([approval("a1", "Grace", "p-grace", CURRENT)], "")).toBeNull();
    expect(currentApprovals([approval("a1", "Grace", "p-grace", CURRENT)], "")).toEqual([]);
  });

  it("a superseded approval is not a signer", () => {
    const later = marker({
      id: "a2",
      type: "approval",
      author: "Grace",
      principalId: "p-grace",
      timestamp: "2026-10-26T10:00:00.000Z",
      payload: { decision: "changes_requested", contentHash: CURRENT },
    });
    expect(signedEditWarning([approval("a1", "Grace", "p-grace", CURRENT), later], CURRENT)).toBeNull();
  });
});

describe("signedEditCopy and acceptStalesLine (#741 D12)", () => {
  it("says who signed, what changing the text does, and who outside commented", () => {
    expect(
      signedEditCopy({ signers: ["Grace Okafor", "Kenji Tanaka"], guestComments: [{ name: "Elena Ruiz", count: 2 }] })
    ).toEqual({
      headline: "This document is signed off.",
      body: [
        "Grace Okafor and Kenji Tanaka approved the current text. Changing the text will put both approvals out of date.",
        "Elena Ruiz (guest) has 2 open comments here.",
      ],
    });
    expect(signedEditCopy({ signers: [], guestComments: [{ name: "Elena Ruiz", count: 1 }] })).toEqual({
      headline: "Outside comments are open here.",
      body: ["Elena Ruiz (guest) has 1 open comment here."],
    });
    expect(signedEditCopy({ signers: ["A", "B", "C"], guestComments: [] }).body[0]).toBe(
      "A, B and C approved the current text. Changing the text will put all 3 approvals out of date."
    );
  });

  it("the one line, or nothing", () => {
    expect(acceptStalesLine(2, "Accepting")).toBe("Accepting will put 2 approvals out of date.");
    expect(acceptStalesLine(1, "Adding a photo")).toBe("Adding a photo will put 1 approval out of date.");
    expect(acceptStalesLine(0, "Accepting")).toBeNull();
  });
});
