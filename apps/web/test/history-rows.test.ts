// Grouping and labelling the inspector's History rows (epic #406 Phase 2).
//
// Two rules carry the weight: a RUN of sync versions collapses (a lone one
// does not), and the carried index stays a position in the INPUT array —
// everything downstream addresses versions by position.

import { describe, expect, it } from "vitest";
import type { VersionHistoryItem } from "@draftmesh/engine/history/version-history";
import {
  filterHistoryRows,
  groupHistoryRows,
  historyActorLine,
  historyHasDecision,
  historyHasTextSplit,
  historyRowTextKind,
  historySubjectText,
  isSyncItem,
  type HistoryRow,
} from "../src/workspaces/history-rows";
import { HISTORY_FIXTURES } from "./fixtures/provenance-fixtures";

function version(over?: Partial<VersionHistoryItem>): VersionHistoryItem {
  return {
    versionId: "v1",
    when: "2026-09-20T09:00:00.000Z",
    whatChanged: "3 lines changed",
    principal: "Maya Chen",
    ...over,
  };
}

function sync(id: string): VersionHistoryItem {
  return version({
    versionId: id,
    principal: "DraftMesh Sync",
    attribution: "system",
    whatChanged: "pulled 2 documents",
  });
}

function edit(id: string, createdAt: string, over?: Partial<VersionHistoryItem>): VersionHistoryItem {
  return version({
    versionId: id,
    createdAt,
    plainEdit: true,
    principal: "Maya Chen",
    principalId: "01MAYA",
    attribution: "account",
    ...over,
  });
}

describe("isSyncItem", () => {
  it("needs both the system attribution and the sync principal", () => {
    expect(isSyncItem(sync("v"))).toBe(true);
    // An internal repair is "system" but is not sync — it keeps its own row.
    expect(isSyncItem(version({ attribution: "system", principal: "DraftMesh" }))).toBe(false);
    // A self-asserted local principal who happens to be called that is not it.
    expect(
      isSyncItem(version({ attribution: "self-asserted", principal: "DraftMesh Sync" }))
    ).toBe(false);
  });
});

describe("groupHistoryRows", () => {
  it("groups adjacent same-actor plain edits within a five-minute total span", () => {
    const rows = groupHistoryRows([
      edit("v3", "2026-09-20T09:05:00.000Z"),
      edit("v2", "2026-09-20T09:02:00.000Z"),
      edit("v1", "2026-09-20T09:00:00.000Z"),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("edit-group");
    expect(rows[0]?.kind === "edit-group" ? rows[0].items.map((i) => i.versionId) : []).toEqual([
      "v3", "v2", "v1",
    ]);
    expect(rows[0]?.kind === "edit-group" ? rows[0].firstIndex : -1).toBe(0);
  });

  it("bounds the total span and preserves original indices when the next session starts", () => {
    const rows = groupHistoryRows([
      version({ versionId: "head" }),
      edit("v4", "2026-09-20T09:07:00.000Z"),
      edit("v3", "2026-09-20T09:03:00.000Z"),
      edit("v2", "2026-09-20T09:01:00.000Z"),
      edit("v1", "2026-09-20T09:00:00.000Z"),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["version", "edit-group", "edit-group"]);
    expect(rows[1]?.kind === "edit-group" ? rows[1].firstIndex : -1).toBe(1);
    expect(rows[2]?.kind === "edit-group" ? rows[2].firstIndex : -1).toBe(3);
  });

  it("ends a group at actor, attribution, eligibility, timestamp, or clock-order boundaries", () => {
    const base = edit("base", "2026-09-20T09:05:00.000Z");
    const boundaries: VersionHistoryItem[] = [
      edit("id", "2026-09-20T09:04:00.000Z", { principalId: "01OTHER" }),
      edit("name", "2026-09-20T09:04:00.000Z", { principal: "Other" }),
      edit("attr", "2026-09-20T09:04:00.000Z", { attribution: "self-asserted" }),
      edit("explicit", "2026-09-20T09:04:00.000Z", { plainEdit: undefined }),
      edit("missing", "2026-09-20T09:04:00.000Z", { createdAt: undefined }),
      edit("invalid", "not-a-time"),
      edit("reversal", "2026-09-20T09:06:00.000Z"),
    ];
    for (const boundary of boundaries) {
      expect(groupHistoryRows([base, boundary]).map((r) => r.kind)).toEqual(["version", "version"]);
    }
  });

  it("collapses a consecutive run of two or more sync versions", () => {
    const items = [version({ versionId: "a" }), sync("s1"), sync("s2"), version({ versionId: "b" })];
    const rows = groupHistoryRows(items);
    expect(rows.map((r) => r.kind)).toEqual(["version", "sync-group", "version"]);
    const group = rows[1];
    expect(group?.kind === "sync-group" ? group.items.map((i) => i.versionId) : []).toEqual([
      "s1",
      "s2",
    ]);
  });

  it("leaves a lone sync version as an ordinary row", () => {
    const rows = groupHistoryRows([version({ versionId: "a" }), sync("s1")]);
    expect(rows.map((r) => r.kind)).toEqual(["version", "version"]);
  });

  it("does not merge across a non-sync version", () => {
    const items = [sync("s1"), sync("s2"), version({ versionId: "a" }), sync("s3"), sync("s4")];
    const rows = groupHistoryRows(items);
    expect(rows.map((r) => r.kind)).toEqual(["sync-group", "version", "sync-group"]);
  });

  it("carries indices from the input array, not from the grouped list", () => {
    const items = [version({ versionId: "a" }), sync("s1"), sync("s2"), version({ versionId: "b" })];
    const rows = groupHistoryRows(items);
    const first = rows[0];
    const group = rows[1];
    const last = rows[2];
    expect(first?.kind === "version" ? first.index : -1).toBe(0);
    expect(group?.kind === "sync-group" ? group.firstIndex : -1).toBe(1);
    expect(last?.kind === "version" ? last.index : -1).toBe(3);
  });

  it("returns nothing for an empty history", () => {
    expect(groupHistoryRows([])).toEqual([]);
  });
});

describe("historyHasDecision", () => {
  it("is true only when a classified approval row is present", () => {
    expect(historyHasDecision([version(), sync("s1")])).toBe(false);
    expect(historyHasDecision([version({ kind: "approval", decision: "approved" })])).toBe(true);
  });
});

describe("historyActorLine", () => {
  it("names the decision before the edit, through the shared byline (Phase 4)", () => {
    expect(historyActorLine(version({ kind: "approval", decision: "approved" }))).toBe(
      "Approved by Maya Chen"
    );
    expect(historyActorLine(version({ kind: "approval", decision: "changes_requested" }))).toBe(
      "Changes requested by Maya Chen"
    );
  });

  it("an agent's decision for someone reads '(agent, for <person>)' (Phase 4)", () => {
    const item = version({
      kind: "approval",
      decision: "approved",
      principal: "release-bot",
      principalKind: "agent",
      attribution: "agent",
      ...({ onBehalfOf: { name: "Sasha", principalId: "u-sasha" } } as object),
    });
    expect(historyActorLine(item)).toBe("Approved by release-bot (agent, for Sasha)");
    // Without a delegation, the agent is still named as one.
    expect(
      historyActorLine(version({ kind: "approval", decision: "changes_requested", principal: "release-bot", principalKind: "agent" }))
    ).toBe("Changes requested by release-bot (agent)");
  });

  it("degrades a classified row with no decision to the edit sentence", () => {
    expect(historyActorLine(version({ kind: "approval" }))).toBe("Maya Chen edited 3 lines changed");
  });

  it("names the event, not a person, for sync and disk rows", () => {
    expect(historyActorLine(sync("s1"))).toBe("DraftMesh Sync pulled remote changes");
    expect(
      historyActorLine(version({ attribution: "disk", principal: "Changed on disk" }))
    ).toBe("Changed on disk");
  });

  it("falls back to the shared unattributed label rather than an empty name", () => {
    expect(historyActorLine(version({ principal: "" }))).toBe("Unattributed edited 3 lines changed");
  });

  it("prints an ordinary edit with what changed", () => {
    expect(historyActorLine(version())).toBe("Maya Chen edited 3 lines changed");
  });

  it("says the verb ONCE for every label the engine actually emits", () => {
    // engine/src/history/labels.ts's whole vocabulary. Each used to read
    // "Maya Chen edited Edited plan.md" — the verb twice, once in each voice.
    const cases: [string, string][] = [
      ["Edited plan.md", "Maya Chen edited plan.md"],
      ["Added plan.md", "Maya Chen added plan.md"],
      ["Deleted plan.md", "Maya Chen deleted plan.md"],
      ["Updated 12 files", "Maya Chen updated 12 files"],
      ["Saved version", "Maya Chen saved version"],
    ];
    for (const [whatChanged, expected] of cases) {
      expect(historyActorLine(version({ whatChanged }))).toBe(expected);
    }
  });

  it("issue #432: names a marker-only act instead of calling it an edit", () => {
    const cases: [string, string][] = [
      ["Commented on plan.md", "Maya Chen commented on plan.md"],
      ["Asked a question on plan.md", "Maya Chen asked a question on plan.md"],
      ["Answered a question on plan.md", "Maya Chen answered a question on plan.md"],
      ["Requested sign-off on plan.md", "Maya Chen requested sign-off on plan.md"],
      ["Signed off on plan.md", "Maya Chen signed off on plan.md"],
      ["Resolved a comment on plan.md", "Maya Chen resolved a comment on plan.md"],
      [
        "Accepted a suggestion from research-agent (agent) on plan.md",
        "Maya Chen accepted a suggestion from research-agent (agent) on plan.md",
      ],
      ["Rejected a suggestion on plan.md", "Maya Chen rejected a suggestion on plan.md"],
      ["Restored plan.md from v3", "Maya Chen restored plan.md from v3"],
    ];
    for (const [whatChanged, expected] of cases) {
      expect(historyActorLine(version({ whatChanged }))).toBe(expected);
    }
  });

  it("issue #1246: a withdrawn reply reads as one sentence, not 'edited Withdrew'", () => {
    // engine/src/history/marker-change-label.ts emits "Withdrew a reply on a
    // <noun> on <path>" (#1188); the verb set lacked it, so History read
    // "Maya Chen edited Withdrew a reply on a suggestion on plan.md".
    const cases: [string, string][] = [
      [
        "Withdrew a reply on a comment on plan.md",
        "Maya Chen withdrew a reply on a comment on plan.md",
      ],
      [
        "Withdrew a reply on a suggestion on plan.md",
        "Maya Chen withdrew a reply on a suggestion on plan.md",
      ],
      [
        "Withdrew a reply on a question on Roadmap Q4.md",
        "Maya Chen withdrew a reply on a question on Roadmap Q4.md",
      ],
    ];
    for (const [whatChanged, expected] of cases) {
      expect(historyActorLine(version({ whatChanged }))).toBe(expected);
    }
  });

  it("re-voices the verbs a later label may use, and nothing else", () => {
    expect(historyActorLine(version({ whatChanged: "Renamed plan.md" }))).toBe(
      "Maya Chen renamed plan.md"
    );
    expect(historyActorLine(version({ whatChanged: "Created plan.md" }))).toBe(
      "Maya Chen created plan.md"
    );
    // Only the FIRST WORD's case moves — a path's capitalisation is the file's.
    expect(historyActorLine(version({ whatChanged: "Edited Roadmap Q4.md" }))).toBe(
      "Maya Chen edited Roadmap Q4.md"
    );
    // A label with no verb of its own keeps the old sentence rather than being
    // mangled into one with no verb at all.
    expect(historyActorLine(version({ whatChanged: "3 lines changed" }))).toBe(
      "Maya Chen edited 3 lines changed"
    );
    // A word that merely starts with a capital is not a verb this knows.
    expect(historyActorLine(version({ whatChanged: "Plan.md touched" }))).toBe(
      "Maya Chen edited Plan.md touched"
    );
  });

  it("keeps the decision, sync and disk forms out of the verb rule", () => {
    // Each of these is decided BEFORE whatChanged is read, and a verb-led
    // label must not pull any of them back into the edit sentence.
    expect(
      historyActorLine(version({ kind: "approval", decision: "approved", whatChanged: "Edited plan.md" }))
    ).toBe("Approved by Maya Chen");
    expect(
      historyActorLine(version({ kind: "approval", decision: "changes_requested", whatChanged: "Edited plan.md" }))
    ).toBe("Changes requested by Maya Chen");
    expect(
      historyActorLine(version({ versionId: "s1", principal: "DraftMesh Sync", attribution: "system", whatChanged: "Updated 3 files" }))
    ).toBe("DraftMesh Sync pulled remote changes");
    expect(
      historyActorLine(version({ attribution: "disk", principal: "Changed on disk", whatChanged: "Edited plan.md" }))
    ).toBe("Changed on disk");
  });
});

describe("historyActorLine — provenance (#765)", () => {
  const line = (id: keyof typeof HISTORY_FIXTURES): string => historyActorLine(HISTORY_FIXTURES[id].item);

  it("names the agent on behalf of the person for evidenced delegation (D1, D3, D5)", () => {
    expect(line("D1")).toBe("Claude on behalf of Sasha Harper suggested an edit to plan.md");
    expect(line("D3")).toBe("Claude on behalf of Sasha Harper accepted a suggestion from Dana on plan.md");
    expect(line("D5")).toBe(
      "Release bot (API token) on behalf of Sasha Harper accepted a suggestion from Dana on plan.md"
    );
  });

  it("names the recorded agent, not the pusher, for a pushed agent act (L2)", () => {
    expect(line("L2")).toBe("Claude Code suggested an edit to plan.md");
  });

  it("local agent, human replies and the agent-commit case keep their committer (L1, P1, P2, M)", () => {
    expect(line("L1")).toBe("Claude Code suggested an edit to plan.md");
    expect(line("P1")).toBe("Sasha Harper replied to a suggestion on plan.md");
    expect(line("P2")).toBe("Sasha Harper answered a question on plan.md");
    expect(line("M")).toBe("Research bot commented on plan.md");
  });

  it("a missing stamp name reads Unattributed (U) and a hand-written claim names the claim (F)", () => {
    expect(line("U")).toBe("Unattributed commented on plan.md");
    expect(line("F")).toBe("Claude commented on plan.md");
  });

  it("a delegated approval keeps the decision sentence", () => {
    const item = { ...HISTORY_FIXTURES.D1.item, kind: "approval" as const, decision: "approved" as const };
    expect(historyActorLine(item)).toBe("Approved by Claude (agent, for Sasha Harper)");
  });

  it("an older host (no actor/onBehalfOf) renders today's sentence", () => {
    const { actor: _a, onBehalfOf: _o, ...older } = HISTORY_FIXTURES.L2.item as typeof HISTORY_FIXTURES.L2.item & {
      actor?: unknown;
      onBehalfOf?: unknown;
    };
    expect(historyActorLine(older)).toBe("Sasha Harper suggested an edit to plan.md");
  });

  it("sync and disk rows ignore provenance", () => {
    expect(historyActorLine({ ...sync("s9"), ...({ onBehalfOf: { name: "X", principalId: "p" } } as object) })).toBe(
      "DraftMesh Sync pulled remote changes"
    );
  });

  it("historySubjectText composes the subject and the delegation", () => {
    expect(historySubjectText(HISTORY_FIXTURES.D1.item)).toBe("Claude on behalf of Sasha Harper");
    expect(historySubjectText(HISTORY_FIXTURES.H.item)).toBe("Dana");
  });

  it("a row with an actor or a delegation never folds into an edit group", () => {
    const withActor = {
      ...edit("e3", "2026-09-20T09:02:00.000Z"),
      actor: { name: "Claude", principalKind: "agent", source: "marker-stamp" },
    } as VersionHistoryItem;
    const withObo = {
      ...edit("e2b", "2026-09-20T09:01:30.000Z"),
      onBehalfOf: { name: "Sasha Harper", principalId: "01HSASHAROW" },
    } as VersionHistoryItem;
    const rows = groupHistoryRows([
      withActor,
      withObo,
      edit("e2", "2026-09-20T09:01:00.000Z"),
      edit("e1", "2026-09-20T09:00:00.000Z"),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["version", "version", "edit-group"]);
  });
});

describe("historyRowTextKind / historyHasTextSplit / filterHistoryRows (#740 D6)", () => {
  const item = (id: string, over: Partial<VersionHistoryItem> = {}): VersionHistoryItem => ({
    versionId: id,
    when: "now",
    whatChanged: "Saved version",
    principal: "Aria",
    ...over,
  });
  const sync = (id: string, textChange: boolean | undefined): VersionHistoryItem =>
    item(id, { principal: "DraftMesh Sync", attribution: "system", ...(textChange === undefined ? {} : { textChange }) });

  it("a sync group of annotations classifies as annotations, and as text if any member changed it", () => {
    const annotations: HistoryRow = { kind: "sync-group", items: [sync("s2", false), sync("s1", false)], firstIndex: 0 };
    const mixed: HistoryRow = { kind: "sync-group", items: [sync("s2", false), sync("s1", true)], firstIndex: 0 };
    const unknown: HistoryRow = { kind: "sync-group", items: [sync("s2", false), sync("s1", undefined)], firstIndex: 0 };
    expect(historyRowTextKind(annotations)).toBe("annotations");
    expect(historyRowTextKind(mixed)).toBe("text");
    expect(historyRowTextKind(unknown)).toBeNull();
  });

  it("an edit group is text, and a version row reads its own flag", () => {
    expect(historyRowTextKind({ kind: "edit-group", items: [item("e2"), item("e1")], firstIndex: 0 })).toBe("text");
    expect(historyRowTextKind({ kind: "version", item: item("v1", { textChange: false }), index: 0 })).toBe("annotations");
    expect(historyRowTextKind({ kind: "version", item: item("v1"), index: 0 })).toBeNull();
  });

  it("splits only a fully flagged list holding both kinds", () => {
    expect(historyHasTextSplit([item("b", { textChange: false }), item("a", { textChange: true })])).toBe(true);
    expect(historyHasTextSplit([item("b", { textChange: true }), item("a", { textChange: true })])).toBe(false);
    expect(historyHasTextSplit([item("b", { textChange: false }), item("a")])).toBe(false);
  });

  it("filters by kind and keeps only decision rows under Decisions", () => {
    const rows: HistoryRow[] = [
      { kind: "version", item: item("d3", { kind: "approval", decision: "approved", textChange: false }), index: 0 },
      { kind: "version", item: item("c2", { textChange: false }), index: 1 },
      { kind: "version", item: item("t1", { textChange: true }), index: 2 },
    ];
    const ids = (filtered: HistoryRow[]): string[] =>
      filtered.map((r) => (r.kind === "version" ? r.item.versionId : "group"));
    expect(ids(filterHistoryRows(rows, "all"))).toEqual(["d3", "c2", "t1"]);
    expect(ids(filterHistoryRows(rows, "text"))).toEqual(["t1"]);
    expect(ids(filterHistoryRows(rows, "annotations"))).toEqual(["d3", "c2"]);
    expect(ids(filterHistoryRows(rows, "decisions"))).toEqual(["d3"]);
  });
});

describe("parseHistoryPurged / purgedRowLine (#1708)", () => {
  it("keeps well-formed records in the host's order and drops the rest", async () => {
    const { parseHistoryPurged } = await import("../src/workspaces/history-rows");
    const good = { at: "2026-11-25T09:30:00.000Z", by: { name: "Dana Whitfield" }, versions: 14, erasureId: "01A" };
    expect(
      parseHistoryPurged([
        good,
        { ...good, erasureId: "01B", by: null },
        { ...good, at: "yesterday" },
        { ...good, versions: 1.5 },
        { ...good, versions: -1 },
        { ...good, erasureId: "" },
        null,
        "purged",
      ])
    ).toEqual([good, { at: good.at, by: { name: "" }, versions: 14, erasureId: "01B" }]);
    expect(parseHistoryPurged(undefined)).toEqual([]);
    expect(parseHistoryPurged({ at: good.at })).toEqual([]);
  });

  it("says who purged the document and how many versions went", async () => {
    const { purgedRowLine } = await import("../src/workspaces/history-rows");
    expect(purgedRowLine({ by: { name: "Dana Whitfield" }, versions: 14 })).toBe("Dana Whitfield purged this document · 14 versions erased");
    expect(purgedRowLine({ by: { name: "Dana Whitfield" }, versions: 1 })).toBe("Dana Whitfield purged this document · 1 version erased");
    expect(purgedRowLine({ by: { name: "  " }, versions: 0 })).toBe("Someone purged this document · 0 versions erased");
  });
});
