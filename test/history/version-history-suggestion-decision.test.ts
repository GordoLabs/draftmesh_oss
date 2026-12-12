// Issue #1171 (reject-reason slice): a suggestion decision's History row
// carries `suggestionDecision` — the decided wording (read from the parent
// version) and, for a reject, the decider's reason (read from the
// daemon-stamped commit message). Every fixture is a REAL version-store commit
// (the in-memory test backend), read through both the path-filtered and the unfiltered
// walk, which must agree on every field.

import { describe, expect, it } from "vitest";
import { parseMarkers, pushClaimsTrailer, serializeMarker, type SyncClaims } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import {
  loadVersionHistory,
  type LoadHistoryOptions,
  type VersionHistoryItem,
} from "@draftmesh/engine/history/version-history";
import { suggestionDecisionCommitMessage } from "@draftmesh/engine/docs/decision-commit-messages";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";

/**
 * The two facts only a path-filtered page carries (#740 D2/D10): the
 * unfiltered walk has no requested path to judge or number them on.
 */
function withoutPathFacts(item: VersionHistoryItem): VersionHistoryItem {
  const { textChange: _textChange, versionOrdinal: _versionOrdinal, ...rest } = item;
  return rest;
}

const PATH = "doc.md";
const NOW = new Date(2026, 9, 21, 12, 0, 0).getTime();
const HOSTED: Pick<LoadHistoryOptions, "delegationEvidence"> = { delegationEvidence: "hosted-committer" };

type Ident = { name: string; email: string };
const MAYA: Ident = { name: "Maya", email: "local-p-maya@draftmesh.local" };
const DANA: Ident = { name: "Dana Lee", email: "row-dana@draftmesh.internal" };
const DANA_INGEST: Ident = { name: "Dana Lee", email: "row-dana@draftmesh.ingest" };
const SEEDER: Ident = { name: "DraftMesh Sync", email: "sync@draftmesh.internal" };

function suggestion(over: Partial<Annotation> = {}): string {
  const a: Annotation = {
    type: "suggestion",
    id: "s-1",
    author: "research-agent",
    principalId: "agent-research",
    principalKind: "agent",
    timestamp: "2026-10-21T10:00:00.000Z",
    status: "open",
    replies: [],
    spliceByteOffset: 0,
    anchor: "first",
    payload: { op: "replace", replacement: "opening", text: "Tighter lead" },
    ...over,
  };
  const ser = serializeMarker(a);
  if (!ser.ok) throw new Error(ser.error);
  return ser.marker;
}

function doc(...markers: string[]): string {
  const out = `# Plan\n\nThe first paragraph.\n${markers.map((m) => `${m}\n`).join("")}\nThe second paragraph.\n`;
  const parsed = parseMarkers(out);
  expect(parsed.degradedCount).toBe(0);
  expect(parsed.annotations).toHaveLength(markers.length);
  return out;
}

async function commitFixture(v: {
  before: string;
  after: string;
  author: Ident;
  committer?: Ident;
  message: string;
}): Promise<VersionBackend> {
  const backend = createTestVersionBackend();
  await backend.commit({ files: { [PATH]: v.before }, message: "seed", author: SEEDER });
  await backend.commit({
    files: { [PATH]: v.after },
    message: v.message,
    author: v.author,
    ...(v.committer !== undefined ? { committer: v.committer } : {}),
  });
  return backend;
}

async function newest(backend: VersionBackend, extra: Partial<LoadHistoryOptions> = {}): Promise<VersionHistoryItem> {
  const filtered = await loadVersionHistory(backend, { pageSize: 10, now: NOW, path: PATH, ...extra });
  const unfiltered = await loadVersionHistory(backend, { pageSize: 10, now: NOW, ...extra });
  expect(filtered.items).toHaveLength(2);
  expect(unfiltered.items).toEqual(filtered.items.map(withoutPathFacts));
  // The seed row is never a decision.
  expect(filtered.items[1]!.suggestionDecision).toBeUndefined();
  return filtered.items[0]!;
}

function ingestMessage(paths: SyncClaims["paths"]): string {
  const trailer = pushClaimsTrailer({ v: 1, paths });
  if (trailer === null) throw new Error("invalid fixture claims");
  return `sync from device\n\n${trailer}`;
}

const WORDING = {
  op: "replace" as const,
  quote: "first",
  replacement: "opening",
  note: "Tighter lead",
  author: "research-agent",
  principalId: "agent-research",
  principalKind: "agent" as const,
};

describe("History suggestionDecision on real commits (#1171)", () => {
  it("a reject with a reason reports the reason and the rejected wording; the label is unchanged", async () => {
    const item = await newest(
      await commitFixture({
        before: doc(suggestion()),
        after: doc(),
        author: MAYA,
        message: suggestionDecisionCommitMessage("reject", "s-1", "Maya", "Out of scope for v1"),
      })
    );
    expect(item.whatChanged).toBe(`Rejected a suggestion from research-agent (agent) on ${PATH}`);
    expect(item.principal).toBe("Maya");
    expect(item.suggestionDecision).toEqual({
      action: "reject",
      markerId: "s-1",
      reason: "Out of scope for v1",
      suggestion: WORDING,
    });
  });

  it("a reject without a reason still reports the wording", async () => {
    const item = await newest(
      await commitFixture({
        before: doc(suggestion({ payload: { op: "delete" } })),
        after: doc(),
        author: MAYA,
        message: suggestionDecisionCommitMessage("reject", "s-1", "Maya"),
      })
    );
    expect(item.suggestionDecision).toEqual({
      action: "reject",
      markerId: "s-1",
      suggestion: { op: "delete", quote: "first", author: "research-agent", principalId: "agent-research", principalKind: "agent" },
    });
  });

  it("an accept carries the wording and no reason", async () => {
    const item = await newest(
      await commitFixture({
        before: doc(suggestion()),
        after: doc().replace("first", "opening"),
        author: MAYA,
        message: suggestionDecisionCommitMessage("accept", "s-1", "Maya"),
      })
    );
    expect(item.whatChanged).toBe(`Accepted a suggestion from research-agent (agent) on ${PATH}`);
    expect(item.suggestionDecision).toEqual({ action: "accept", markerId: "s-1", suggestion: WORDING });
  });

  it("an unreadable parent (over the label size cap) gives the decision and reason, no wording", async () => {
    const huge = "x".repeat(1_000_001);
    const item = await newest(
      await commitFixture({
        before: `${doc(suggestion())}\n${huge}\n`,
        after: `${doc()}\n${huge}\n`,
        author: MAYA,
        message: suggestionDecisionCommitMessage("reject", "s-1", "Maya", "why"),
      })
    );
    expect(item.suggestionDecision).toEqual({ action: "reject", markerId: "s-1", reason: "why" });
  });

  it("an ordinary edit carries no suggestionDecision", async () => {
    const item = await newest(
      await commitFixture({
        before: doc(),
        after: doc().replace("second paragraph", "2nd paragraph"),
        author: MAYA,
        message: "save",
      })
    );
    expect(item.suggestionDecision).toBeUndefined();
  });

  it("a host-corroborated device reject reports the wording and never a reason", async () => {
    const item = await newest(
      await commitFixture({
        before: doc(suggestion()),
        after: doc(),
        author: DANA,
        committer: DANA_INGEST,
        message: ingestMessage({
          [PATH]: { k: "user", act: { t: "reject", m: "s-1" } },
        }),
      }),
      HOSTED
    );
    expect(item.whatChanged).toBe(`Rejected a suggestion from research-agent (agent) on ${PATH}`);
    expect(item.deviceRecorded).toBe(true);
    expect(item.suggestionDecision).toEqual({ action: "reject", markerId: "s-1", suggestion: WORDING });
  });

  it("an uncorroborated device claim carries no suggestionDecision", async () => {
    const item = await newest(
      await commitFixture({
        before: doc(suggestion()),
        after: doc(suggestion()).replace("second paragraph", "changed"),
        author: DANA,
        committer: DANA_INGEST,
        message: ingestMessage({ [PATH]: { k: "user", act: { t: "accept", m: "s-1" } } }),
      }),
      HOSTED
    );
    expect(item.whatChanged).toBe(`Edited ${PATH}`);
    expect(item.suggestionDecision).toBeUndefined();
  });
});
