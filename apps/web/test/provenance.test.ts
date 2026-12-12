// @vitest-environment node
//
// The shared provenance formatter (issue #765, spec §4.4 / §8). Every §8
// fixture is driven through all three formatters so the surfaces that render
// through them cannot disagree about the actor's identity and kind (§5.6).

import { describe, expect, it } from "vitest";
import {
  UNATTRIBUTED,
  UNRESOLVED_ACCOUNT,
  guestBadgeText,
  historyProvenance,
  markerProvenance,
  type Provenance,
} from "../src/ui/provenance";
import {
  HISTORY_FIXTURES,
  MARKER_STAMP_FIXTURES,
  SASHA,
} from "./fixtures/provenance-fixtures";

const sashaObo = { name: SASHA.name, principalId: SASHA.principalId };

describe("historyProvenance — every §8 fixture", () => {
  const expected: Record<keyof typeof HISTORY_FIXTURES, Provenance> = {
    H: { subject: "Dana", subjectKind: "human", assurance: "verified account" },
    A: { subject: "Research bot", subjectKind: "agent" },
    D1: { subject: "Claude", subjectKind: "agent", onBehalfOf: sashaObo },
    D2: { subject: "Release bot (API token)", subjectKind: "agent", onBehalfOf: sashaObo },
    D3: { subject: "Claude", subjectKind: "agent", onBehalfOf: sashaObo },
    D5: { subject: "Release bot (API token)", subjectKind: "agent", onBehalfOf: sashaObo },
    L1: { subject: "Claude Code", subjectKind: "agent", assurance: "self-asserted" },
    L2: { subject: "Claude Code", subjectKind: "agent", assurance: "self-asserted", via: SASHA.name },
    L4: { subject: SASHA.name, subjectKind: "human", assurance: "verified account" },
    D4: { subject: SASHA.name, subjectKind: "human", assurance: "verified account" },
    L3: { subject: "Dana", subjectKind: "human", assurance: "self-asserted" },
    G: { subject: "Pat", subjectKind: "guest" },
    U: { subject: UNATTRIBUTED, subjectKind: "none", assurance: "self-asserted", via: SASHA.name, copyId: "p_old" },
    R: { subject: "Claude", subjectKind: "agent", onBehalfOf: { name: "Robin Former", principalId: "01HROBINROW" } },
    X: { subject: "Claude", subjectKind: "agent", onBehalfOf: { name: "Bea Otherorg", principalId: "01HBEAROW" } },
    P1: { subject: SASHA.name, subjectKind: "human", assurance: "verified account" },
    P2: { subject: SASHA.name, subjectKind: "human", assurance: "verified account" },
    F: { subject: "Claude", subjectKind: "agent", assurance: "self-asserted", via: "Morgan Member" },
    M: { subject: "Research bot", subjectKind: "agent" },
  };
  for (const [id, { item, verifiedAccount }] of Object.entries(HISTORY_FIXTURES)) {
    it(`${id}`, () => {
      expect(historyProvenance(item, verifiedAccount)).toEqual(expected[id as keyof typeof HISTORY_FIXTURES]);
    });
  }

  it("gates 'verified account' on the host and makes an agent self-asserted only off-host", () => {
    expect(historyProvenance(HISTORY_FIXTURES.H.item, false).assurance).toBeUndefined();
    expect(historyProvenance(HISTORY_FIXTURES.A.item, false).assurance).toBe("self-asserted");
    expect(historyProvenance(HISTORY_FIXTURES.L1.item, true).assurance).toBeUndefined();
  });

  it("an older host's item (no actor/onBehalfOf) keeps today's subject", () => {
    const { item } = HISTORY_FIXTURES.L4;
    expect(historyProvenance({ ...item, principal: "" }, true)).toMatchObject({
      subject: UNATTRIBUTED,
      subjectKind: "none",
    });
    expect(historyProvenance({ ...item, attribution: "system", principal: "DraftMesh Sync", principalKind: undefined }, true))
      .toEqual({ subject: "DraftMesh Sync", subjectKind: "human", assurance: "system" });
  });

  it("an actor with an empty name and no id reads Unattributed with no Copy ID", () => {
    const item = { ...HISTORY_FIXTURES.U.item, actor: { name: "  ", source: "marker-stamp" } } as never;
    const p = historyProvenance(item, true);
    expect(p.subject).toBe(UNATTRIBUTED);
    expect(p.copyId).toBeUndefined();
  });

  it("a guest actor is a guest even when its kind says user", () => {
    const item = {
      ...HISTORY_FIXTURES.L2.item,
      actor: { name: "Pat", principalId: "gl_x", principalKind: "user", source: "marker-stamp" },
    } as never;
    expect(historyProvenance(item, true).subjectKind).toBe("guest");
  });

  it("renders pushed agent, disk and device-decision claims without borrowing verified assurance", () => {
    const base = {
      ...HISTORY_FIXTURES.H.item,
      principal: SASHA.name,
      principalId: SASHA.principalId,
      attribution: "account" as const,
    };
    expect(historyProvenance({
      ...base,
      actor: {
        name: "Claude Code",
        principalId: "agent-claude",
        principalKind: "agent",
        source: "device-claim",
        claim: "agent",
      },
    }, true)).toEqual({
      subject: "Claude Code",
      subjectKind: "agent",
      assurance: "self-asserted",
      via: SASHA.name,
      deviceClaim: "agent",
    });
    expect(historyProvenance({
      ...base,
      actor: { name: null, source: "device-claim", claim: "disk" },
    }, true)).toEqual({
      subject: "Changed on disk",
      subjectKind: "none",
      assurance: "unattributed",
      via: SASHA.name,
      deviceClaim: "disk",
    });
    expect(historyProvenance({ ...base, deviceRecorded: true }, true)).toEqual({
      subject: SASHA.name,
      subjectKind: "human",
      assurance: "recorded on a device",
      via: SASHA.name,
      recordedOnDevice: true,
    });
  });
});

describe("markerProvenance — every §8 stamp fixture", () => {
  const expected: Record<keyof typeof MARKER_STAMP_FIXTURES, Provenance> = {
    H: { subject: "Dana", subjectKind: "human" },
    A: { subject: "Research bot", subjectKind: "agent" },
    D1: { subject: "Claude", subjectKind: "agent" },
    D2: { subject: "Release bot (API token)", subjectKind: "agent" },
    L1: { subject: "Claude Code", subjectKind: "agent" },
    L2: { subject: "Claude Code", subjectKind: "agent" },
    D4: { subject: SASHA.name, subjectKind: "human" },
    L3: { subject: "Dana", subjectKind: "human" },
    G: { subject: "Pat", subjectKind: "guest" },
    U: { subject: UNATTRIBUTED, subjectKind: "none", copyId: "p_old" },
    F: { subject: "Claude", subjectKind: "agent" },
    M: { subject: "Dana", subjectKind: "human" },
  };
  for (const [id, stamp] of Object.entries(MARKER_STAMP_FIXTURES)) {
    it(`${id}`, () => {
      expect(markerProvenance(stamp)).toEqual(expected[id as keyof typeof MARKER_STAMP_FIXTURES]);
    });
  }

  it("never yields 'Unknown' or 'Someone'; no id means no Copy ID", () => {
    for (const author of [null, undefined, "", "   "]) {
      const p = markerProvenance({ author });
      expect(p).toEqual({ subject: UNATTRIBUTED, subjectKind: "none" });
    }
  });

  it("checks the guest prefix before the agent kind", () => {
    expect(markerProvenance({ author: "X", principalId: "gl_1", principalKind: "agent" }).subjectKind).toBe("guest");
  });

  it("keeps a card's actor in agreement with History for the same act (§5.6)", () => {
    for (const id of ["D1", "D2", "L1", "L2", "F", "G", "U"] as const) {
      const card = markerProvenance(MARKER_STAMP_FIXTURES[id]);
      const history = historyProvenance(HISTORY_FIXTURES[id].item, HISTORY_FIXTURES[id].verifiedAccount);
      expect(card.subject).toBe(history.subject);
      expect(card.subjectKind).toBe(history.subjectKind);
      // Cards never claim a delegation; the marker holds no evidence of one.
      expect(card.onBehalfOf).toBeUndefined();
    }
  });
});

// #1191 D10: a guest link's agent stays a guest (every guest rule applies) and
// gains the AI half of the badge on surfaces that render it themselves.
describe("guest link agents (#1191)", () => {
  const agentStamp = { author: "DFM-bot (agent of Wen Zhao)", principalId: "gl_01ABCDEFGHJKMNPQRSTVWXYZ01_abcdefghijklmnop", principalKind: "agent" };

  it("marks a gl_ agent stamp guestAgent and keeps subjectKind guest", () => {
    expect(markerProvenance(agentStamp)).toEqual({ subject: "DFM-bot (agent of Wen Zhao)", subjectKind: "guest", guestAgent: true });
    expect(markerProvenance({ ...agentStamp, principalKind: "user" })).toEqual({ subject: "DFM-bot (agent of Wen Zhao)", subjectKind: "guest" });
  });

  it("says AI · Guest · unverified only for the agent", () => {
    expect(guestBadgeText(markerProvenance(agentStamp))).toEqual({ text: "AI · Guest · unverified", ariaLabel: "agent, guest, unverified" });
    expect(guestBadgeText(markerProvenance({ ...agentStamp, principalKind: "user" }))).toEqual({ text: "Guest · unverified", ariaLabel: "guest, unverified" });
  });

  it("carries guestAgent on a History row from a recorded actor or a plain stamp", () => {
    const base = { versionId: "v1", timestamp: "2026-10-30T00:00:00.000Z", message: "m", principal: "DFM-bot (agent of Wen Zhao)", principalId: agentStamp.principalId, principalKind: "agent" } as never;
    expect(historyProvenance(base, true).guestAgent).toBe(true);
    const withActor = { ...(base as object), actor: { name: "DFM-bot (agent of Wen Zhao)", principalId: agentStamp.principalId, principalKind: "agent", source: "marker-stamp" } } as never;
    expect(historyProvenance(withActor, true)).toMatchObject({ subjectKind: "guest", guestAgent: true });
  });
});
