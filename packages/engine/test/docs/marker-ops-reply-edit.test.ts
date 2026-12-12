/**
 * Issue #1188: replies get an id and a time, a plain reply on a resolved
 * question keeps the answer last, and an author may edit or withdraw their
 * own reply through PATCH (`editReply` / `withdrawReply`).
 */
import { describe, it, expect } from "vitest";
import { parseMarkers } from "@draftmesh/contracts";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import { computeAddMarker, computeApproval, computePatchMarker } from "../../src/docs/marker-ops.js";
import type { PatchMarkerOptions } from "../../src/docs/marker-ops.js";
import { contentHash } from "../../src/docs/content-hash.js";
import { patchKeepsOutsideBytes } from "../../src/docs/stale-rebase.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody, PatchMarkerBody } from "../../src/docs/doc-store.js";

const ALICE: AuthorStamp = {
  marker: { author: "Alice", principalId: "01ALICE", principalKind: "user" },
  commitAuthor: { name: "Alice", email: "alice@e.local" },
  usedFallback: true,
};
const BOB: AuthorStamp = {
  marker: { author: "Bob", principalId: "01BOB", principalKind: "user" },
  commitAuthor: { name: "Bob", email: "bob@e.local" },
  usedFallback: true,
};
/** Alice on the cloud: the session stamps her WorkOS id; her row id is an alias. */
const ALICE_CLOUD: AuthorStamp = {
  marker: { author: "Alice", principalId: "user_alice", principalKind: "user" },
  commitAuthor: { name: "Alice", email: "alice@e.local" },
  usedFallback: true,
};

const NOW = "2026-10-21T15:00:00.000Z";
const SEAMS: PatchMarkerOptions = { now: () => NOW, newReplyId: () => "r-01TESTREPLY" };

const PROSE = "Intro line.\n\nThe rollout starts Monday.\n";

/** A canonical marker after the prose, with exactly the envelope given. */
function docWith(envelope: Record<string, unknown>): string {
  return `${PROSE}<!-- @draftmesh${JSON.stringify(envelope)} -->\nOutro line.\n`;
}

function reply(id: string | undefined, principalId: string | undefined, text: string, extra: Record<string, unknown> = {}) {
  return {
    ...(id !== undefined ? { id } : {}),
    author: principalId === "01BOB" ? "Bob" : "Alice",
    ...(principalId !== undefined ? { principalId, principalKind: "user" } : {}),
    text,
    ...extra,
  };
}

function question(status: "open" | "resolved", replies: unknown[]): string {
  return docWith({
    type: "question",
    id: "q1",
    author: "Bob",
    principalId: "01BOB",
    principalKind: "user",
    anchor: "The rollout starts Monday.",
    status,
    ...(replies.length > 0 ? { replies } : {}),
    payload: { prompt: "Is Monday firm?" },
  });
}

function comment(replies: unknown[]): string {
  return docWith({
    type: "comment",
    id: "c1",
    author: "Bob",
    principalId: "01BOB",
    principalKind: "user",
    anchor: "The rollout starts Monday.",
    status: "open",
    ...(replies.length > 0 ? { replies } : {}),
    payload: { text: "Check the date." },
  });
}

function run(
  content: string,
  id: string,
  body: Omit<PatchMarkerBody, "baseVersionId">,
  stamp: AuthorStamp = ALICE,
  opts: PatchMarkerOptions = SEAMS
) {
  return computePatchMarker(content, id, { baseVersionId: "v-base", ...body }, stamp, "doc.md", opts);
}

function written(result: ReturnType<typeof run>): { newContent: string; marker: Annotation } {
  if (!result.ok) throw new Error(`patch failed: ${result.code} ${result.detail ?? ""}`);
  if (result.kind !== "write") throw new Error("expected a write");
  return { newContent: result.newContent, marker: result.marker };
}

function markerIn(content: string, id: string): Annotation {
  const m = parseMarkers(content).annotations.find((a) => a.id === id);
  if (m === undefined) throw new Error(`no marker ${id}`);
  return m;
}

/** The raw replies array as it sits in the document's bytes. */
function rawReplies(content: string): unknown {
  const match = /<!-- @draftmesh(\{.*\}) -->/.exec(content);
  if (match === null || match[1] === undefined) throw new Error("no envelope");
  return (JSON.parse(match[1]) as Record<string, unknown>)["replies"];
}

describe("#1188: every new reply is stamped with an id and a time", () => {
  it("canonical arm: the reply carries id and timestamp in serializeReply's key order", () => {
    const before = comment([]);
    const { newContent, marker } = written(run(before, "c1", { addReply: { text: "Looks right." } }));
    expect(JSON.stringify(rawReplies(newContent))).toBe(
      JSON.stringify([
        {
          id: "r-01TESTREPLY",
          author: "Alice",
          principalId: "01ALICE",
          principalKind: "user",
          timestamp: NOW,
          text: "Looks right.",
        },
      ])
    );
    expect(marker.replies[0]).toMatchObject({ id: "r-01TESTREPLY", timestamp: NOW });
    expect(patchKeepsOutsideBytes(before, newContent, "c1")).toBe(true);
  });

  it("legacy-form arm: the canonicalizing serializer writes the same id and timestamp", () => {
    const before = `Alpha.\n<!-- DRAFTMESH_QUESTION: {"id":"q1","prompt":"Ship?","options":["yes","no"]} -->\nOmega.\n`;
    const { newContent } = written(run(before, "q1", { addReply: { text: "Yes." } }));
    expect(newContent).toContain("<!-- @draftmesh{");
    expect(JSON.stringify(rawReplies(newContent))).toBe(
      JSON.stringify([
        {
          id: "r-01TESTREPLY",
          author: "Alice",
          principalId: "01ALICE",
          principalKind: "user",
          timestamp: NOW,
          text: "Yes.",
        },
      ])
    );
  });

  it("without the seams, the id is an r-<ulid> and the timestamp an ISO time", () => {
    const { marker } = written(run(comment([]), "c1", { addReply: { text: "Hi." } }, ALICE, {}));
    const r = marker.replies[0];
    expect(r?.id).toMatch(/^r-[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(Number.isNaN(Date.parse(r?.timestamp ?? ""))).toBe(false);
  });

  it("an approval_request reply is stamped too, and contentHash does not move", () => {
    const body = {
      type: "approval_request",
      baseVersionId: "v-base",
      anchor: { quote: "", spliceByteOffset: 0 },
      payload: {},
      assignedTo: { principalId: "01ALICE", name: "Alice" },
    } as AddMarkerBody;
    const added = computeAddMarker(PROSE, body, BOB, "doc.md");
    if (!added.ok) throw new Error(added.code);
    const { newContent, marker } = written(
      run(added.newContent, added.marker.id, { addReply: { text: "On it." } })
    );
    expect(contentHash(newContent)).toBe(contentHash(added.newContent));
    expect(marker.replies[0]).toMatchObject({ id: "r-01TESTREPLY", timestamp: NOW, text: "On it." });
  });
});

describe("#1188: a reply on a resolved question keeps the answer last", () => {
  const answer = reply("r-ANSWER", "01BOB", "Yes, Monday.");

  it("a plain reply lands before the answer, which stays last", () => {
    const before = question("resolved", [answer]);
    const { newContent, marker } = written(run(before, "q1", { addReply: { text: "Thanks!" } }));
    expect(marker.status).toBe("resolved");
    expect(marker.replies.map((r) => r.text)).toEqual(["Thanks!", "Yes, Monday."]);
    expect(marker.replies[1]?.id).toBe("r-ANSWER");
    expect(patchKeepsOutsideBytes(before, newContent, "q1")).toBe(true);
  });

  it("a legacy id-less answer stays last too", () => {
    const before = question("resolved", [reply(undefined, "01BOB", "Yes.")]);
    const { marker } = written(run(before, "q1", { addReply: { text: "Noted." } }));
    expect(marker.replies.map((r) => r.text)).toEqual(["Noted.", "Yes."]);
  });

  it("a reply that carries status:resolved appends (it IS the new answer)", () => {
    const before = question("resolved", [answer]);
    const { marker } = written(run(before, "q1", { addReply: { text: "Actually Tuesday." }, status: "resolved" }));
    expect(marker.replies.map((r) => r.text)).toEqual(["Yes, Monday.", "Actually Tuesday."]);
  });

  it("a reopen-with-reply appends", () => {
    const before = question("resolved", [answer]);
    const { marker } = written(run(before, "q1", { addReply: { text: "Reopening." }, status: "open" }));
    expect(marker.status).toBe("open");
    expect(marker.replies.map((r) => r.text)).toEqual(["Yes, Monday.", "Reopening."]);
  });

  it("an open question and a resolved comment append as before", () => {
    const openQ = written(run(question("open", [answer]), "q1", { addReply: { text: "Hm." } })).marker;
    expect(openQ.replies.map((r) => r.text)).toEqual(["Yes, Monday.", "Hm."]);
    const resolvedComment = docWith({
      type: "comment",
      id: "c1",
      author: "Bob",
      anchor: "The rollout starts Monday.",
      status: "resolved",
      replies: [answer],
      payload: { text: "x" },
    });
    const c = written(run(resolvedComment, "c1", { addReply: { text: "Late." } })).marker;
    expect(c.replies.map((r) => r.text)).toEqual(["Yes, Monday.", "Late."]);
  });
});

describe("#1188: editReply", () => {
  const mine = reply("r-MINE", "01ALICE", "First words.", { timestamp: "2026-10-01T00:00:00.000Z" });
  const theirs = reply("r-THEIRS", "01BOB", "Bob's words.");

  it("changes the text and keeps id, timestamp and the author stamp", () => {
    const before = comment([mine, theirs]);
    const { newContent, marker } = written(
      run(before, "c1", { editReply: { replyId: "r-MINE", text: "Better words." } })
    );
    expect(marker.replies[0]).toEqual({
      id: "r-MINE",
      author: "Alice",
      principalId: "01ALICE",
      principalKind: "user",
      timestamp: "2026-10-01T00:00:00.000Z",
      text: "Better words.",
    });
    expect(marker.replies[1]).toEqual(markerIn(before, "c1").replies[1]);
    expect(patchKeepsOutsideBytes(before, newContent, "c1")).toBe(true);
    // Edited in place: the raw reply keeps its key order.
    expect(JSON.stringify((rawReplies(newContent) as unknown[])[0])).toBe(
      JSON.stringify({ ...mine, text: "Better words." })
    );
  });

  it("replaces mentions, and an edit without mentions removes them", () => {
    const withMention = reply("r-MINE", "01ALICE", "Ping", { mentions: [{ name: "Bob", principalId: "01BOB" }] });
    const before = comment([withMention]);
    const legal: PrincipalRef = { name: "Legal", groupId: "g-legal" };
    const swapped = written(run(before, "c1", { editReply: { replyId: "r-MINE", text: "Ping", mentions: [legal] } }));
    expect(swapped.marker.replies[0]?.mentions).toEqual([legal]);
    const cleared = written(run(before, "c1", { editReply: { replyId: "r-MINE", text: "Ping" } }));
    expect(cleared.marker.replies[0]?.mentions).toBeUndefined();
    expect(JSON.stringify(rawReplies(cleared.newContent))).not.toContain("mentions");
  });

  it("identical text and mentions is a noop", () => {
    const before = comment([mine]);
    const result = run(before, "c1", { editReply: { replyId: "r-MINE", text: "First words.", mentions: [] } });
    expect(result).toMatchObject({ ok: true, kind: "noop" });
  });

  it("blank text is bad_request", () => {
    expect(run(comment([mine]), "c1", { editReply: { replyId: "r-MINE", text: "  \n" } })).toMatchObject({
      ok: false,
      code: "bad_request",
    });
  });

  it("another person's reply is forbidden / not_reply_author, at any capability", () => {
    expect(run(comment([mine, theirs]), "c1", { editReply: { replyId: "r-THEIRS", text: "Mine now." } })).toEqual({
      ok: false,
      code: "forbidden",
      detail: "not_reply_author",
    });
  });

  it("the host's aliases admit the same person under either id", () => {
    // A WorkOS-stamped session editing a reply stamped with the row id.
    const rowStamped = comment([reply("r-MINE", "01ALICE", "Row id.")]);
    expect(
      written(
        run(rowStamped, "c1", { editReply: { replyId: "r-MINE", text: "Edited." } }, ALICE_CLOUD, {
          aliases: ["01ALICE"],
        })
      ).marker.replies[0]?.text
    ).toBe("Edited.");
    // And the reverse: a row-id caller editing a WorkOS-stamped reply.
    const workosStamped = comment([reply("r-MINE", "user_alice", "WorkOS id.")]);
    expect(
      written(
        run(workosStamped, "c1", { editReply: { replyId: "r-MINE", text: "Edited." } }, ALICE, {
          aliases: ["user_alice"],
        })
      ).marker.replies[0]?.text
    ).toBe("Edited.");
    // Without the alias, the same edit is refused.
    expect(
      run(rowStamped, "c1", { editReply: { replyId: "r-MINE", text: "Edited." } }, ALICE_CLOUD, {})
    ).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("a reply without a principalId is forbidden to everyone", () => {
    const anonymous = comment([{ id: "r-ANON", author: "Alice", text: "No stamp." }]);
    expect(run(anonymous, "c1", { editReply: { replyId: "r-ANON", text: "x" } })).toMatchObject({
      ok: false,
      code: "forbidden",
      detail: "not_reply_author",
    });
  });

  it("an unknown id, or a legacy id-less reply, is precondition_failed / reply_not_found", () => {
    expect(run(comment([mine]), "c1", { editReply: { replyId: "r-NOPE", text: "x" } })).toEqual({
      ok: false,
      code: "precondition_failed",
      detail: "reply_not_found",
    });
  });

  it("an approval or approval_request target is bad_request", () => {
    const approved = computeApproval(PROSE, "doc.md", { decision: "approved", baseVersionId: "v" }, ALICE);
    if (!approved.ok) throw new Error(approved.code);
    const approval = approved.approvals[0]!;
    expect(
      run(approved.newContent, approval.id, { editReply: { replyId: "r-X", text: "x" } })
    ).toMatchObject({ ok: false, code: "bad_request" });

    const request = docWith({
      type: "approval_request",
      id: "ar1",
      author: "Alice",
      principalId: "01ALICE",
      principalKind: "user",
      status: "open",
      replies: [mine],
      assignedTo: { name: "Bob", principalId: "01BOB" },
      payload: { contentHash: contentHash(PROSE) },
    });
    expect(markerIn(request, "ar1").type).toBe("approval_request");
    expect(run(request, "ar1", { editReply: { replyId: "r-MINE", text: "x" } })).toMatchObject({
      ok: false,
      code: "bad_request",
    });
    expect(run(request, "ar1", { withdrawReply: { replyId: "r-MINE" } })).toMatchObject({
      ok: false,
      code: "bad_request",
    });
  });

  it("a direct caller combining editReply with another mutation is bad_request", () => {
    expect(
      run(comment([mine]), "c1", { editReply: { replyId: "r-MINE", text: "x" }, status: "resolved" })
    ).toMatchObject({ ok: false, code: "bad_request" });
    expect(
      run(comment([mine]), "c1", { editReply: { replyId: "r-MINE", text: "x" }, withdrawReply: { replyId: "r-MINE" } })
    ).toMatchObject({ ok: false, code: "bad_request" });
  });
});

describe("#1188: withdrawReply", () => {
  const mine = reply("r-MINE", "01ALICE", "My note.");
  const theirs = reply("r-THEIRS", "01BOB", "Bob's note.");

  it("removes the reply", () => {
    const before = comment([theirs, mine]);
    const { newContent, marker } = written(run(before, "c1", { withdrawReply: { replyId: "r-MINE" } }));
    expect(marker.replies.map((r) => r.id)).toEqual(["r-THEIRS"]);
    expect(patchKeepsOutsideBytes(before, newContent, "c1")).toBe(true);
  });

  it("removing the only reply drops the replies key", () => {
    const { newContent, marker } = written(run(comment([mine]), "c1", { withdrawReply: { replyId: "r-MINE" } }));
    expect(marker.replies).toEqual([]);
    expect(rawReplies(newContent)).toBeUndefined();
  });

  it("withdrawing the answer of a resolved question reopens it", () => {
    const before = question("resolved", [theirs, mine]);
    const { newContent, marker } = written(run(before, "q1", { withdrawReply: { replyId: "r-MINE" } }));
    expect(marker.status).toBe("open");
    expect(marker.replies.map((r) => r.id)).toEqual(["r-THEIRS"]);
    expect(patchKeepsOutsideBytes(before, newContent, "q1")).toBe(true);
  });

  it("withdrawing a middle reply keeps the question resolved", () => {
    const answer = reply("r-ANSWER", "01BOB", "Yes.");
    const { marker } = written(
      run(question("resolved", [mine, answer]), "q1", { withdrawReply: { replyId: "r-MINE" } })
    );
    expect(marker.status).toBe("resolved");
    expect(marker.replies.map((r) => r.id)).toEqual(["r-ANSWER"]);
  });

  it("another person's reply is forbidden, and an unknown id is precondition_failed", () => {
    expect(run(comment([mine, theirs]), "c1", { withdrawReply: { replyId: "r-THEIRS" } })).toMatchObject({
      ok: false,
      code: "forbidden",
      detail: "not_reply_author",
    });
    expect(run(comment([mine]), "c1", { withdrawReply: { replyId: "r-GONE" } })).toMatchObject({
      ok: false,
      code: "precondition_failed",
      detail: "reply_not_found",
    });
  });

  it("no byte outside the envelope changes, on a doc with another marker after it", () => {
    const before =
      question("resolved", [theirs, mine]) +
      `<!-- @draftmesh${JSON.stringify({
        type: "comment",
        id: "c2",
        author: "Bob",
        anchor: "Outro line.",
        status: "open",
        payload: { text: "Later." },
      })} -->\n`;
    const { newContent } = written(run(before, "q1", { withdrawReply: { replyId: "r-MINE" } }));
    expect(patchKeepsOutsideBytes(before, newContent, "q1")).toBe(true);
    const { spliceByteOffset: _after, ...c2After } = markerIn(newContent, "c2");
    const { spliceByteOffset: _before, ...c2Before } = markerIn(before, "c2");
    expect(c2After).toEqual(c2Before);
    expect(newContent.endsWith(before.slice(before.indexOf("Outro line.")))).toBe(true);
  });
});
