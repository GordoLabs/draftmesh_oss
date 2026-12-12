// Shared provenance fixtures (issue #765, spec §8). One row per fixture ID,
// mirrored by the engine fixture in test/history/version-history-provenance.test.ts.
//
// OWNED by the web-history-provenance unit: other test files import these and
// never edit them, so every surface is asserted against the SAME stored
// evidence (spec §5 invariant 6).
//
// Objects are built through small widening helpers so the module types both
// before and after the additive engine/audit fields (`actor`, `onBehalfOf`,
// `onBehalfOfDisplay`, `credentialId`) land.

import type { PrincipalKind } from "@draftmesh/contracts";
import type { VersionHistoryItem } from "@draftmesh/engine/history/version-history";
import type { MarkerStampInput } from "../../src/ui/provenance";

export const SASHA = { name: "Sasha Harper", principalId: "01HSASHAROW" } as const;
export const DOC_PATH = "plan.md";

interface HistoryExtras {
  actor?: {
    name: string | null;
    principalId?: string;
    principalKind?: PrincipalKind;
    source: "marker-stamp";
  };
  onBehalfOf?: { name: string; principalId: string };
}

let versionSeq = 0;
function version(
  fields: Omit<VersionHistoryItem, "versionId" | "when" | "createdAt"> & HistoryExtras
): VersionHistoryItem {
  versionSeq += 1;
  return {
    versionId: `v-${String(versionSeq).padStart(3, "0")}`,
    createdAt: "2026-10-01T12:00:00.000Z",
    when: "Oct 1, 12:00 PM",
    ...fields,
  } as VersionHistoryItem;
}

const claudeOnBehalf = { onBehalfOf: { name: SASHA.name, principalId: SASHA.principalId } };

export const HISTORY_FIXTURES: Record<
  "H" | "A" | "D1" | "D2" | "D3" | "D5" | "L1" | "L2" | "L4" | "D4" | "L3" | "G" | "U" | "R" | "X" | "P1" | "P2" | "F" | "M",
  { item: VersionHistoryItem; verifiedAccount: boolean }
> = {
  // hosted human
  H: {
    verifiedAccount: true,
    item: version({ principal: "Dana", principalKind: "user", principalId: "01HDANAROW", attribution: "account", whatChanged: `Edited ${DOC_PATH}` }),
  },
  // hosted registered agent (committer = author, no delegation)
  A: {
    verifiedAccount: true,
    item: version({ principal: "Research bot", principalKind: "agent", principalId: "research-bot", attribution: "agent", whatChanged: `Suggested an edit to ${DOC_PATH}` }),
  },
  // OAuth connector
  D1: {
    verifiedAccount: true,
    item: version({ principal: "Claude", principalKind: "agent", principalId: "claude", attribution: "agent", whatChanged: `Suggested an edit to ${DOC_PATH}`, ...claudeOnBehalf }),
  },
  // personal API token
  D2: {
    verifiedAccount: true,
    item: version({ principal: "Release bot (API token)", principalKind: "agent", principalId: "apitoken-tok1", attribution: "agent", whatChanged: `Suggested an edit to ${DOC_PATH}`, ...claudeOnBehalf }),
  },
  // decide-as-me through the connector
  D3: {
    verifiedAccount: true,
    item: version({ principal: "Claude", principalKind: "agent", principalId: "claude", attribution: "agent", whatChanged: `Accepted a suggestion from Dana on ${DOC_PATH}`, ...claudeOnBehalf }),
  },
  // a PAT decides
  D5: {
    verifiedAccount: true,
    item: version({ principal: "Release bot (API token)", principalKind: "agent", principalId: "apitoken-tok1", attribution: "agent", whatChanged: `Accepted a suggestion from Dana on ${DOC_PATH}`, ...claudeOnBehalf }),
  },
  // local agent on the local host
  L1: {
    verifiedAccount: false,
    item: version({ principal: "Claude Code", principalKind: "agent", principalId: "claude-code", attribution: "agent", whatChanged: `Suggested an edit to ${DOC_PATH}` }),
  },
  // L1 pushed, viewed on hosted (the repro)
  L2: {
    verifiedAccount: true,
    item: version({
      principal: SASHA.name, principalKind: "user", principalId: SASHA.principalId, attribution: "account",
      whatChanged: `Suggested an edit to ${DOC_PATH}`,
      actor: { name: "Claude Code", principalId: "claude-code", principalKind: "agent", source: "marker-stamp" },
    }),
  },
  // local agent accept, pushed: the pusher's ordinary edit (known gap)
  L4: {
    verifiedAccount: true,
    item: version({ principal: SASHA.name, principalKind: "user", principalId: SASHA.principalId, attribution: "account", whatChanged: `Edited ${DOC_PATH}` }),
  },
  // PAT adds a sign-off request: the person's own stamp + author (known gap)
  D4: {
    verifiedAccount: true,
    item: version({ principal: SASHA.name, principalKind: "user", principalId: SASHA.principalId, attribution: "account", whatChanged: `Requested sign-off on ${DOC_PATH}` }),
  },
  // local human
  L3: {
    verifiedAccount: false,
    item: version({ principal: "Dana", principalKind: "user", principalId: "dana-local", attribution: "self-asserted", whatChanged: `Edited ${DOC_PATH}` }),
  },
  // guest
  G: {
    verifiedAccount: true,
    item: version({ principal: "Pat", principalKind: "user", principalId: "gl_guestlink1", attribution: "guest", whatChanged: `Commented on ${DOC_PATH}` }),
  },
  // unknown/legacy stamp with an id, human commit
  U: {
    verifiedAccount: true,
    item: version({
      principal: SASHA.name, principalKind: "user", principalId: SASHA.principalId, attribution: "account",
      whatChanged: `Commented on ${DOC_PATH}`,
      actor: { name: null, principalId: "p_old", source: "marker-stamp" },
    }),
  },
  // person no longer resolvable: History shows the committer name as recorded
  R: {
    verifiedAccount: true,
    item: version({ principal: "Claude", principalKind: "agent", principalId: "claude", attribution: "agent", whatChanged: `Commented on ${DOC_PATH}`, onBehalfOf: { name: "Robin Former", principalId: "01HROBINROW" } }),
  },
  // cross-tenant grantee: committer name as recorded
  X: {
    verifiedAccount: true,
    item: version({ principal: "Claude", principalKind: "agent", principalId: "claude", attribution: "agent", whatChanged: `Edited ${DOC_PATH}`, onBehalfOf: { name: "Bea Otherorg", principalId: "01HBEAROW" } }),
  },
  // human reply to an agent suggestion (no actor)
  P1: {
    verifiedAccount: true,
    item: version({ principal: SASHA.name, principalKind: "user", principalId: SASHA.principalId, attribution: "account", whatChanged: `Replied to a suggestion on ${DOC_PATH}` }),
  },
  // human answer to an agent question (no actor)
  P2: {
    verifiedAccount: true,
    item: version({ principal: SASHA.name, principalKind: "user", principalId: SASHA.principalId, attribution: "account", whatChanged: `Answered a question on ${DOC_PATH}` }),
  },
  // hosted plain save by a member introducing a hand-written agent-stamped comment
  F: {
    verifiedAccount: true,
    item: version({
      principal: "Morgan Member", principalKind: "user", principalId: "01HMORGANROW", attribution: "account",
      whatChanged: `Commented on ${DOC_PATH}`,
      actor: { name: "Claude", principalId: "claude", principalKind: "agent", source: "marker-stamp" },
    }),
  },
  // agent commit with a human-stamped added marker: no promotion
  M: {
    verifiedAccount: true,
    item: version({ principal: "Research bot", principalKind: "agent", principalId: "research-bot", attribution: "agent", whatChanged: `Commented on ${DOC_PATH}` }),
  },
};

export const MARKER_STAMP_FIXTURES: Record<
  "H" | "A" | "D1" | "D2" | "L1" | "L2" | "D4" | "L3" | "G" | "U" | "F" | "M",
  MarkerStampInput
> = {
  H: { author: "Dana", principalId: "user_01HDANA", principalKind: "user" },
  A: { author: "Research bot", principalId: "research-bot", principalKind: "agent" },
  D1: { author: "Claude", principalId: "claude", principalKind: "agent" },
  D2: { author: "Release bot (API token)", principalId: "apitoken-tok1", principalKind: "agent" },
  L1: { author: "Claude Code", principalId: "claude-code", principalKind: "agent" },
  L2: { author: "Claude Code", principalId: "claude-code", principalKind: "agent" },
  D4: { author: SASHA.name, principalId: "user_01HSASHA", principalKind: "user" },
  L3: { author: "Dana", principalId: "dana-local", principalKind: "user" },
  G: { author: "Pat", principalId: "gl_guestlink1", principalKind: "user" },
  U: { author: null, principalId: "p_old" },
  F: { author: "Claude", principalId: "claude", principalKind: "agent" },
  M: { author: "Dana", principalId: "user_01HDANA", principalKind: "user" },
};
