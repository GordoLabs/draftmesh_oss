// Issue #765 — suggestion and edit provenance in History (spec
// specs/suggestion-provenance-design.md, §4.1, §4.2 and the §8 fixture matrix).
//
// Every fixture here is a REAL version-store commit (the git-free fixture
// backend, same contract as PostgresVersionBackend), so the author and
// committer fields History reads are the ones the store recorded — including
// the committer that defaults to the author when the write path names none. Each fixture asserts both new fields (`actor`,
// `onBehalfOf`) AND that the existing ones (`principal`, `principalKind`,
// `principalId`, `attribution`) are byte-for-byte what they were before.
//
// Rows with no History outcome (R, X, Z: audit-only) live in the admin-audit
// suite; the History half of X is D1's shape (committer name as recorded).

import { describe, expect, it, vi } from "vitest";
import { parseMarkers, pushClaimsTrailer, serializeMarker, type SyncClaims } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import {
  loadVersionHistory,
  type LoadHistoryOptions,
  type VersionHistoryItem,
} from "@draftmesh/engine/history/version-history";
import { suggestionDecisionCommitMessage } from "@draftmesh/engine/docs/decision-commit-messages";
import { contentHash } from "@draftmesh/engine/docs/content-hash";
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
const NOW = new Date(2026, 9, 2, 12, 0, 0).getTime();
const HOSTED: Pick<LoadHistoryOptions, "delegationEvidence"> = { delegationEvidence: "hosted-committer" };

// --- identities, exactly as each write path mints them (spec §2.1) ---------
type Ident = { name: string; email: string };
const ROBIN: Ident = { name: "Robin Lee", email: "row-robin@draftmesh.internal" };
const ROBIN_INGEST: Ident = { name: "Robin Lee", email: "row-robin@draftmesh.ingest" };
const DANA_HOSTED: Ident = { name: "Dana", email: "row-dana@draftmesh.internal" };
const CLAUDE_CONNECTOR: Ident = { name: "Claude", email: "agent-claude@draftmesh.agent" };
const PAT: Ident = { name: "Release bot (API token)", email: "apitoken-tok1@draftmesh.agent" };
const RESEARCH_BOT: Ident = { name: "Research bot", email: "agent-research@draftmesh.agent" };
const CLAUDE_CODE: Ident = { name: "Claude Code", email: "agent-claude-code@draftmesh.agent" };
const LOCAL_OPERATOR: Ident = { name: "Laptop owner", email: "local-p-op@draftmesh.local" };
const DANA_LOCAL: Ident = { name: "Dana", email: "local-p-dana@draftmesh.local" };
const GUEST_ID = "gl_01LINK00000000000000000000.n0nce";
const GUEST: Ident = { name: "A visitor", email: `local-${GUEST_ID}@draftmesh.local` };
const SEEDER: Ident = { name: "DraftMesh Sync", email: "sync@draftmesh.internal" };

// --- documents ------------------------------------------------------------
const PROSE = "# Plan\n\nThe first paragraph.\n\nThe second paragraph.\n";

type Stamp = Pick<Annotation, "author"> & Partial<Pick<Annotation, "principalId" | "principalKind">>;
const AGENT_CLAUDE_CODE: Stamp = { author: "Claude Code", principalId: "agent-claude-code", principalKind: "agent" };
const AGENT_CLAUDE: Stamp = { author: "Claude", principalId: "agent-claude", principalKind: "agent" };
const HUMAN_DANA: Stamp = { author: "Dana", principalId: "p-dana", principalKind: "user" };
const HUMAN_ROBIN: Stamp = { author: "Robin Lee", principalId: "user_robin", principalKind: "user" };

function marker(over: Partial<Annotation> & Pick<Annotation, "type" | "id" | "payload">): string {
  const a: Annotation = {
    author: "Dana",
    principalId: "p-dana",
    principalKind: "user",
    timestamp: "2026-10-02T10:00:00.000Z",
    status: "open",
    replies: [],
    spliceByteOffset: 0,
    anchor: "first",
    ...over,
  };
  const ser = serializeMarker(a);
  if (!ser.ok) throw new Error(ser.error);
  return ser.marker;
}

/** PROSE with each marker on its own line; every fixture document must parse cleanly. */
function doc(...markers: string[]): string {
  const out = `# Plan\n\nThe first paragraph.\n${markers.map((m) => `${m}\n`).join("")}\nThe second paragraph.\n`;
  const parsed = parseMarkers(out);
  // A malformed envelope would silently yield no label and no actor, letting a
  // negative fixture pass for the wrong reason.
  expect(parsed.degradedCount).toBe(0);
  expect(parsed.annotations).toHaveLength(markers.length);
  return out;
}

const commentBy = (stamp: Stamp, id = "c-1") =>
  marker({ type: "comment", id, payload: { text: "Looks thin" }, ...stamp });
const suggestionBy = (stamp: Stamp, extra: Partial<Annotation> = {}) =>
  marker({ type: "suggestion", id: "s-1", payload: { op: "replace", replacement: "opening" }, ...stamp, ...extra });
const questionBy = (stamp: Stamp, extra: Partial<Annotation> = {}) =>
  marker({ type: "question", id: "q-1", payload: { prompt: "Which tier?" }, ...stamp, ...extra });
const signOffRequestBy = (stamp: Stamp) =>
  marker({
    type: "approval_request",
    id: "r-1",
    payload: { contentHash: contentHash(PROSE), versionId: "abc" },
    assignedTo: { name: "Maya", principalId: "p-maya" },
    ...stamp,
  });

// --- real version stores --------------------------------------------------
async function repo(): Promise<VersionBackend> {
  return createTestVersionBackend();
}

interface Version {
  before: string;
  after: string;
  author: Ident;
  /** Omitted → git's default, committer = author. */
  committer?: Ident;
  message?: string;
}

/** Seed `before` (by the sync sentinel), then commit the fixture version. */
async function commitFixture(v: Version): Promise<VersionBackend> {
  const backend = await repo();
  await backend.commit({ files: { [PATH]: v.before }, message: "seed", author: SEEDER });
  await backend.commit({
    files: { [PATH]: v.after },
    message: v.message ?? "save",
    author: v.author,
    ...(v.committer !== undefined ? { committer: v.committer } : {}),
  });
  return backend;
}

/**
 * The fixture version's History item, read through BOTH the path-filtered
 * walk and the unfiltered walk, which must agree on every field.
 */
async function newest(backend: VersionBackend, extra: Partial<LoadHistoryOptions> = {}): Promise<VersionHistoryItem> {
  const filtered = await loadVersionHistory(backend, { pageSize: 10, now: NOW, path: PATH, ...extra });
  const unfiltered = await loadVersionHistory(backend, { pageSize: 10, now: NOW, ...extra });
  expect(filtered.items).toHaveLength(2);
  expect(unfiltered.items).toEqual(filtered.items.map(withoutPathFacts));
  // The seed row is the sync sentinel: never an actor, never a delegation.
  expect(filtered.items[1]!.actor).toBeUndefined();
  expect(filtered.items[1]!.onBehalfOf).toBeUndefined();
  return filtered.items[0]!;
}

const ON_BEHALF_OF_ROBIN = { name: "Robin Lee", principalId: "row-robin" };

function ingestMessage(paths: SyncClaims["paths"]): string {
  const trailer = pushClaimsTrailer({ v: 1, paths });
  if (trailer === null) throw new Error("invalid fixture claims");
  return `sync from device\n\n${trailer}`;
}

// ---------------------------------------------------------------------------
// §8 fixture matrix — History outcomes
// ---------------------------------------------------------------------------

describe("§8 fixtures: History provenance on real commits (issue #765)", () => {
  it("H — hosted human: Dana, verified account, no actor, no delegation", async () => {
    const b = await commitFixture({ before: doc(), after: doc(commentBy(HUMAN_DANA)), author: DANA_HOSTED });
    const item = await newest(b, HOSTED);
    expect(item).toMatchObject({
      whatChanged: `Commented on ${PATH}`,
      principal: "Dana",
      principalKind: "user",
      principalId: "row-dana",
      attribution: "account",
    });
    expect(item.actor).toBeUndefined();
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("A — hosted registered agent (committer = author): the agent alone", async () => {
    const b = await commitFixture({
      before: doc(),
      after: doc(commentBy({ author: "Research bot", principalId: "agent-research", principalKind: "agent" })),
      author: RESEARCH_BOT,
    });
    const item = await newest(b, HOSTED);
    expect(item).toMatchObject({
      whatChanged: `Commented on ${PATH}`,
      principal: "Research bot",
      principalKind: "agent",
      principalId: "agent-research",
      attribution: "agent",
    });
    expect(item.actor).toBeUndefined();
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("D1 — OAuth connector: Claude on behalf of Robin Lee", async () => {
    const b = await commitFixture({
      before: doc(),
      after: doc(suggestionBy(AGENT_CLAUDE)),
      author: CLAUDE_CONNECTOR,
      committer: ROBIN,
    });
    const item = await newest(b, HOSTED);
    expect(item).toMatchObject({
      whatChanged: `Suggested an edit to ${PATH}`,
      principal: "Claude",
      principalKind: "agent",
      principalId: "agent-claude",
      attribution: "agent",
    });
    expect(item.onBehalfOf).toEqual(ON_BEHALF_OF_ROBIN);
    // Mutually exclusive with §4.2: the author is an agent, so no actor.
    expect(item.actor).toBeUndefined();
  });

  it("D1 (prose save) — delegation does not depend on a marker act", async () => {
    const b = await commitFixture({
      before: doc(),
      after: doc().replace("second paragraph", "2nd paragraph"),
      author: CLAUDE_CONNECTOR,
      committer: ROBIN,
    });
    const item = await newest(b, HOSTED);
    expect(item.whatChanged).toBe(`Edited ${PATH}`);
    expect(item.onBehalfOf).toEqual(ON_BEHALF_OF_ROBIN);
  });

  it("D1 (root version) — the first version of a document carries delegation too", async () => {
    const b = await repo();
    await b.commit({ files: { [PATH]: doc() }, message: "create", author: CLAUDE_CONNECTOR, committer: ROBIN });
    const filtered = await loadVersionHistory(b, { pageSize: 10, now: NOW, path: PATH, ...HOSTED });
    const unfiltered = await loadVersionHistory(b, { pageSize: 10, now: NOW, ...HOSTED });
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]!.whatChanged).toBe("Saved version");
    expect(filtered.items[0]!.onBehalfOf).toEqual(ON_BEHALF_OF_ROBIN);
    expect(unfiltered.items).toEqual(filtered.items.map(withoutPathFacts));
  });

  it("D2 — personal API token: '<token> (API token)' on behalf of Robin Lee", async () => {
    const b = await commitFixture({
      before: doc(),
      after: doc(commentBy({ author: "Release bot (API token)", principalId: "apitoken-tok1", principalKind: "agent" })),
      author: PAT,
      committer: ROBIN,
    });
    const item = await newest(b, HOSTED);
    expect(item).toMatchObject({
      principal: "Release bot (API token)",
      principalKind: "agent",
      principalId: "apitoken-tok1",
      attribution: "agent",
    });
    expect(item.onBehalfOf).toEqual(ON_BEHALF_OF_ROBIN);
    expect(item.actor).toBeUndefined();
  });

  it("D3 — connector decide-as-me: the decision label, on behalf of Robin Lee", async () => {
    const before = doc(suggestionBy(HUMAN_DANA));
    const after = doc().replace("first", "opening");
    const b = await commitFixture({
      before,
      after,
      author: CLAUDE_CONNECTOR,
      committer: ROBIN,
      message: suggestionDecisionCommitMessage("accept", "s-1", "Claude"),
    });
    const item = await newest(b, HOSTED);
    expect(item.whatChanged).toBe(`Accepted a suggestion from Dana on ${PATH}`);
    expect(item).toMatchObject({ principal: "Claude", principalKind: "agent", attribution: "agent" });
    expect(item.onBehalfOf).toEqual(ON_BEHALF_OF_ROBIN);
    expect(item.actor).toBeUndefined();
  });

  it("D5 — a token decides: the token on behalf of Robin Lee", async () => {
    const b = await commitFixture({
      before: doc(suggestionBy(HUMAN_DANA)),
      after: doc().replace("first", "opening"),
      author: PAT,
      committer: ROBIN,
      message: suggestionDecisionCommitMessage("accept", "s-1", "Release bot (API token)"),
    });
    const item = await newest(b, HOSTED);
    expect(item.whatChanged).toBe(`Accepted a suggestion from Dana on ${PATH}`);
    expect(item.principal).toBe("Release bot (API token)");
    expect(item.onBehalfOf).toEqual(ON_BEHALF_OF_ROBIN);
    expect(item.actor).toBeUndefined();
  });

  it("L1 — local agent on the local host: agent, no delegation from the operator committer", async () => {
    const v: Version = {
      before: doc(),
      after: doc(suggestionBy(AGENT_CLAUDE_CODE)),
      author: CLAUDE_CODE,
      committer: LOCAL_OPERATOR,
    };
    const item = await newest(await commitFixture(v));
    expect(item).toMatchObject({
      whatChanged: `Suggested an edit to ${PATH}`,
      principal: "Claude Code",
      principalKind: "agent",
      principalId: "agent-claude-code",
      attribution: "agent",
    });
    expect(item.actor).toBeUndefined();
    expect(item.onBehalfOf).toBeUndefined();
    // Even a host that vouches for committers gets nothing from a local one.
    const vouched = await newest(await commitFixture(v), HOSTED);
    expect(vouched.onBehalfOf).toBeUndefined();
  });

  it("L2 — the repro: a pushed local agent suggestion names the agent, via the pusher", async () => {
    const b = await commitFixture({
      before: doc(),
      after: doc(suggestionBy(AGENT_CLAUDE_CODE)),
      author: ROBIN, // the hosted ingest commits as the pushing account
      message: "sync from device",
    });
    const item = await newest(b, HOSTED);
    // `principal` keeps its meaning: the commit author, the pusher.
    expect(item).toMatchObject({
      whatChanged: `Suggested an edit to ${PATH}`,
      principal: "Robin Lee",
      principalKind: "user",
      principalId: "row-robin",
      attribution: "account",
    });
    expect(item.actor).toEqual({
      name: "Claude Code",
      principalId: "agent-claude-code",
      principalKind: "agent",
      source: "marker-stamp",
    });
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("L4 — a pushed local accept reads as the pusher's ordinary edit (known gap)", async () => {
    const b = await commitFixture({
      before: doc(suggestionBy(AGENT_CLAUDE_CODE)),
      after: doc().replace("first", "opening"),
      author: ROBIN,
      message: "sync from device",
    });
    const item = await newest(b, HOSTED);
    expect(item.whatChanged).toBe(`Edited ${PATH}`);
    expect(item).toMatchObject({ principal: "Robin Lee", attribution: "account" });
    expect(item.actor).toBeUndefined();
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("D4 — a token's sign-off request falls back to the person (known gap): no actor, no delegation", async () => {
    // `markerAuthorInput` empties the token stamp, so the request carries the
    // person's own stamp AND the person's own commit author.
    const b = await commitFixture({
      before: doc(),
      after: doc(signOffRequestBy(HUMAN_ROBIN)),
      author: ROBIN,
      committer: ROBIN,
    });
    const item = await newest(b, HOSTED);
    expect(item.whatChanged).toBe(`Requested sign-off on ${PATH}`);
    expect(item).toMatchObject({ principal: "Robin Lee", attribution: "account" });
    expect(item.actor).toBeUndefined();
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("L3 — local human: self-asserted Dana, nothing new", async () => {
    const b = await commitFixture({ before: doc(), after: doc(commentBy(HUMAN_DANA)), author: DANA_LOCAL });
    const item = await newest(b);
    expect(item).toMatchObject({
      whatChanged: `Commented on ${PATH}`,
      principal: "Dana",
      principalKind: "user",
      principalId: "p-dana",
      attribution: "self-asserted",
    });
    expect(item.actor).toBeUndefined();
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("G — guest: guest attribution, never an actor (even with an agent-stamped marker)", async () => {
    const guestStamp: Stamp = { author: "A visitor", principalId: GUEST_ID, principalKind: "user" };
    const own = await newest(
      await commitFixture({ before: doc(), after: doc(commentBy(guestStamp)), author: GUEST }),
      HOSTED
    );
    expect(own).toMatchObject({ principal: "A visitor", principalId: GUEST_ID, attribution: "guest" });
    expect(own.actor).toBeUndefined();
    const claimed = await newest(
      await commitFixture({ before: doc(), after: doc(commentBy(AGENT_CLAUDE)), author: GUEST }),
      HOSTED
    );
    expect(claimed.attribution).toBe("guest");
    expect(claimed.actor).toBeUndefined();
  });

  it("U — unknown/legacy stamp on a human commit: an unattributed actor with its recorded id", async () => {
    const b = await commitFixture({
      before: doc(),
      after: doc(commentBy({ author: null, principalId: "p_old", principalKind: undefined })),
      author: ROBIN,
    });
    const item = await newest(b, HOSTED);
    expect(item.whatChanged).toBe(`Commented on ${PATH}`);
    expect(item).toMatchObject({ principal: "Robin Lee", attribution: "account" });
    expect(item.actor).toEqual({ name: null, principalId: "p_old", source: "marker-stamp" });
    // A real-email (legacy, self-asserted) commit author qualifies too.
    const legacy = await newest(
      await commitFixture({
        before: doc(),
        after: doc(commentBy({ author: null, principalId: "p_old", principalKind: "user" })),
        author: { name: "Someone", email: "someone@example.com" },
      })
    );
    expect(legacy.attribution).toBe("self-asserted");
    expect(legacy.principalKind).toBeUndefined();
    // "No author" qualifies whatever kind the stamp claims; the kind is reported as recorded.
    expect(legacy.actor).toEqual({ name: null, principalId: "p_old", principalKind: "user", source: "marker-stamp" });
  });

  it("P1 — a human reply to an agent suggestion stays the human's (reply stamp, not parent)", async () => {
    const b = await commitFixture({
      before: doc(suggestionBy(AGENT_CLAUDE_CODE)),
      after: doc(
        suggestionBy(AGENT_CLAUDE_CODE, {
          replies: [{ author: "Robin Lee", principalId: "user_robin", principalKind: "user", text: "Why?" }],
        })
      ),
      author: ROBIN,
    });
    const item = await newest(b, HOSTED);
    expect(item.whatChanged).toBe(`Replied to a suggestion on ${PATH}`);
    expect(item).toMatchObject({ principal: "Robin Lee", principalKind: "user", attribution: "account" });
    expect(item.actor).toBeUndefined();
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("P2 — a human answer to an agent question stays the human's", async () => {
    const b = await commitFixture({
      before: doc(questionBy(AGENT_CLAUDE)),
      after: doc(
        questionBy(AGENT_CLAUDE, {
          status: "resolved",
          replies: [{ author: "Robin Lee", principalId: "user_robin", principalKind: "user", text: "Tier 2" }],
        })
      ),
      author: ROBIN,
    });
    const item = await newest(b, HOSTED);
    expect(item.whatChanged).toBe(`Answered a question on ${PATH}`);
    expect(item).toMatchObject({ principal: "Robin Lee", attribution: "account" });
    expect(item.actor).toBeUndefined();
  });

  it("an agent's pushed REPLY to a human comment names the agent (reply stamp)", async () => {
    const b = await commitFixture({
      before: doc(commentBy(HUMAN_DANA)),
      after: doc(
        marker({
          type: "comment",
          id: "c-1",
          payload: { text: "Looks thin" },
          ...HUMAN_DANA,
          replies: [{ author: "Claude Code", principalId: "agent-claude-code", principalKind: "agent", text: "Fixed" }],
        })
      ),
      author: ROBIN,
      message: "sync from device",
    });
    const item = await newest(b, HOSTED);
    expect(item.whatChanged).toBe(`Replied to a comment on ${PATH}`);
    expect(item.actor).toEqual({
      name: "Claude Code",
      principalId: "agent-claude-code",
      principalKind: "agent",
      source: "marker-stamp",
    });
  });

  it("F — a member's plain save of a hand-written agent-stamped comment: the claim, via the member", async () => {
    const b = await commitFixture({
      before: doc(),
      after: doc(commentBy({ author: "Totally Claude", principalId: "agent-fake", principalKind: "agent" })),
      author: DANA_HOSTED,
    });
    const item = await newest(b, HOSTED);
    // The verified account stays on the row as `principal` (rendered as "via").
    expect(item).toMatchObject({ principal: "Dana", principalId: "row-dana", attribution: "account" });
    expect(item.actor).toEqual({
      name: "Totally Claude",
      principalId: "agent-fake",
      principalKind: "agent",
      source: "marker-stamp",
    });
  });

  it("N — a forged @draftmesh.internal committer is ignored without the host option", async () => {
    const v: Version = {
      before: doc(),
      after: doc(commentBy(AGENT_CLAUDE_CODE)),
      author: CLAUDE_CODE,
      committer: ROBIN,
    };
    const local = await newest(await commitFixture(v));
    expect(local.onBehalfOf).toBeUndefined();
    expect(local).toMatchObject({ principal: "Claude Code", attribution: "agent" });
    // The option alone is the gate: the very same commit shape on a host that
    // vouches for its committers reads as delegated.
    const hosted = await newest(await commitFixture(v), HOSTED);
    expect(hosted.onBehalfOf).toEqual(ON_BEHALF_OF_ROBIN);
  });

  it("M — an agent commit carrying a human-stamped marker keeps the agent (no promotion)", async () => {
    const b = await commitFixture({ before: doc(), after: doc(commentBy(HUMAN_DANA)), author: CLAUDE_CODE });
    const item = await newest(b, HOSTED);
    expect(item).toMatchObject({
      whatChanged: `Commented on ${PATH}`,
      principal: "Claude Code",
      principalKind: "agent",
      attribution: "agent",
    });
    expect(item.actor).toBeUndefined();
  });
});

describe("hosted ingest device claims (#812)", () => {
  it("derives a root actor from metadata without reading a workspace snapshot", async () => {
    const b = await repo();
    await b.commit({
      files: { [PATH]: doc() },
      author: ROBIN,
      committer: ROBIN_INGEST,
      message: ingestMessage({ [PATH]: { k: "agent", n: "Claude", id: "agent-claude" } }),
    });
    const snapshot = vi.spyOn(b, "snapshot");
    const page = await loadVersionHistory(b, { pageSize: 10, now: NOW, ...HOSTED });
    expect(snapshot).not.toHaveBeenCalled();
    expect(page.items[0]?.actor).toEqual({
      name: "Claude",
      principalId: "agent-claude",
      principalKind: "agent",
      source: "device-claim",
      claim: "agent",
    });
  });

  it("I1 / I2: a complete same-agent claim moves the subject; an all-disk claim is unattributed", async () => {
    const agent = await newest(await commitFixture({
      before: doc(),
      after: doc().replace("second paragraph", "agent edit"),
      author: ROBIN,
      committer: ROBIN_INGEST,
      message: ingestMessage({ [PATH]: { k: "agent", n: "Claude Code", id: "agent-claude-code" } }),
    }), HOSTED);
    expect(agent.actor).toEqual({
      name: "Claude Code",
      principalId: "agent-claude-code",
      principalKind: "agent",
      source: "device-claim",
      claim: "agent",
    });
    expect(agent.onBehalfOf).toBeUndefined();

    const disk = await newest(await commitFixture({
      before: doc(),
      after: doc().replace("second paragraph", "disk edit"),
      author: ROBIN,
      committer: ROBIN_INGEST,
      message: ingestMessage({ [PATH]: { k: "disk" } }),
    }), HOSTED);
    expect(disk.actor).toEqual({ name: null, source: "device-claim", claim: "disk" });
  });

  it("I3: mixed claims keep the verified pusher as the subject", async () => {
    const b = await repo();
    await b.commit({ files: { [PATH]: "old", "other.md": "old" }, message: "seed", author: SEEDER });
    await b.commit({
      files: { [PATH]: "new", "other.md": "new" },
      message: ingestMessage({
        [PATH]: { k: "agent", n: "Claude", id: "agent-claude" },
        "other.md": { k: "disk" },
      }),
      author: ROBIN,
      committer: ROBIN_INGEST,
    });
    const item = await newest(b, HOSTED);
    expect(item.whatChanged).toBe("Updated 2 files");
    expect(item.actor).toBeUndefined();
    expect(item.principal).toBe("Robin Lee");
  });

  it("I4-I6: equal committer, forged old-client trailer and a local read ignore claims", async () => {
    const shape: Version = {
      before: doc(),
      after: doc().replace("second paragraph", "agent edit"),
      author: ROBIN,
      message: ingestMessage({ [PATH]: { k: "agent", n: "Claude", id: "agent-claude" } }),
    };
    expect((await newest(await commitFixture(shape), HOSTED)).actor).toBeUndefined();
    const vouchedIngest = { ...shape, committer: ROBIN_INGEST };
    expect((await newest(await commitFixture(vouchedIngest))).actor).toBeUndefined();
  });

  it("I7: corroborates an accept from removed marker plus changed prose", async () => {
    const item = await newest(await commitFixture({
      before: doc(suggestionBy(HUMAN_DANA)),
      after: doc().replace("first", "opening"),
      author: ROBIN,
      committer: ROBIN_INGEST,
      message: ingestMessage({
        [PATH]: {
          k: "agent",
          n: "Claude Code",
          id: "agent-claude-code",
          act: { t: "accept", m: "s-1" },
        },
      }),
    }), HOSTED);
    expect(item.whatChanged).toBe(`Accepted a suggestion from Dana on ${PATH}`);
    expect(item.deviceRecorded).toBe(true);
    expect(item.kind).toBeUndefined();
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("I8 / I9: uncorroborated decisions and pushed approval wording stay ordinary edits", async () => {
    const stillPresent = await newest(await commitFixture({
      before: doc(suggestionBy(HUMAN_DANA)),
      after: doc(suggestionBy(HUMAN_DANA)).replace("second paragraph", "changed"),
      author: ROBIN,
      committer: ROBIN_INGEST,
      message: ingestMessage({ [PATH]: { k: "user", act: { t: "accept", m: "s-1" } } }),
    }), HOSTED);
    expect(stillPresent.whatChanged).toBe(`Edited ${PATH}`);
    expect(stillPresent.deviceRecorded).toBeUndefined();

    const approvalWords = await newest(await commitFixture({
      before: doc(),
      after: doc().replace("second paragraph", "changed"),
      author: ROBIN,
      committer: ROBIN_INGEST,
      message: ingestMessage({ [PATH]: { k: "user" } }),
    }), HOSTED);
    expect(approvalWords.kind).toBeUndefined();
    expect(approvalWords.whatChanged).toBe(`Edited ${PATH}`);
  });

  it("I10: an added marker stamp wins over a conflicting device claim", async () => {
    const item = await newest(await commitFixture({
      before: doc(),
      after: doc(commentBy(AGENT_CLAUDE)),
      author: ROBIN,
      committer: ROBIN_INGEST,
      message: ingestMessage({
        [PATH]: { k: "agent", n: "Research bot", id: "agent-research" },
      }),
    }), HOSTED);
    expect(item.actor).toEqual({
      name: "Claude",
      principalId: "agent-claude",
      principalKind: "agent",
      source: "marker-stamp",
    });

    const humanStamp = await newest(await commitFixture({
      before: doc(),
      after: doc(commentBy(HUMAN_DANA)),
      author: ROBIN,
      committer: ROBIN_INGEST,
      message: ingestMessage({ [PATH]: { k: "disk" } }),
    }), HOSTED);
    // A named human stamp is not eligible for #765 actor promotion. Preserve
    // the corroborated device actor so the pusher is not credited instead.
    expect(humanStamp.actor).toEqual({ name: null, source: "device-claim", claim: "disk" });
  });
});

// ---------------------------------------------------------------------------
// §4.1 — every clause of the delegation rule is load-bearing
// ---------------------------------------------------------------------------

describe("§4.1 delegation evidence: each clause refuses on its own (hosted option ON)", () => {
  const prose = { before: doc(), after: doc().replace("second paragraph", "2nd paragraph") };

  it.each<[string, Ident, Ident | undefined]>([
    ["committer == author (registered agent)", CLAUDE_CONNECTOR, undefined],
    ["committer is the sync sentinel", CLAUDE_CONNECTOR, { name: "DraftMesh Sync", email: "sync@draftmesh.internal" }],
    ["committer is the system sentinel", CLAUDE_CONNECTOR, { name: "system", email: "system@draftmesh.internal" }],
    ["committer name is whitespace", CLAUDE_CONNECTOR, { name: "   ", email: "row-robin@draftmesh.internal" }],
    ["committer is a local principal", CLAUDE_CONNECTOR, LOCAL_OPERATOR],
    ["committer is a real email", CLAUDE_CONNECTOR, { name: "Robin", email: "robin@example.com" }],
    ["committer domain only resembles internal", CLAUDE_CONNECTOR, { name: "Robin", email: "row@draftmesh.internal.evil" }],
    ["author is a local human, not an agent", DANA_LOCAL, ROBIN],
    ["author is a hosted human, not an agent", DANA_HOSTED, ROBIN],
    ["author is a real email", { name: "Bot", email: "bot@example.com" }, ROBIN],
    ["author is a bare @draftmesh.agent (no local part)", { name: "Nobody", email: "@draftmesh.agent" }, ROBIN],
  ])("%s → no onBehalfOf", async (_name, author, committer) => {
    const item = await newest(
      await commitFixture({ ...prose, author, ...(committer !== undefined ? { committer } : {}) }),
      HOSTED
    );
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("actor and onBehalfOf never co-occur, even for a degenerate agent address", async () => {
    const item = await newest(
      await commitFixture({
        before: doc(),
        after: doc(commentBy(AGENT_CLAUDE)),
        author: { name: "Nobody", email: "@draftmesh.agent" },
        committer: ROBIN,
      }),
      HOSTED
    );
    expect(item.attribution).toBe("self-asserted");
    expect(item.actor).toBeDefined();
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("the committer name is reported as recorded, not trimmed or rewritten", async () => {
    const item = await newest(
      await commitFixture({
        ...prose,
        author: CLAUDE_CONNECTOR,
        committer: { name: "Robin  Lee", email: "01JROWID@draftmesh.internal" },
      }),
      HOSTED
    );
    expect(item.onBehalfOf).toEqual({ name: "Robin  Lee", principalId: "01JROWID" });
    // A committer is never used as the author.
    expect(item.principal).toBe("Claude");
  });
});
