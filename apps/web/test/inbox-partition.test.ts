// Mobile inbox partition rules (pure — no daemon, no DOM).

import { describe, expect, it } from "vitest";
import type { Annotation, MarkerReply, PrincipalRef } from "@draftmesh/contracts";
import {
  partitionInbox,
  partitionWaitingOnOthers,
  isApprovalRequest,
  replyDischarges,
  type InboxSource,
} from "../src/inbox/inbox-partition";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";
import { callerCanEdit } from "../src/workspaces/needs-you";

const ME: CurrentPrincipal = {
  principalId: "p-me",
  displayName: "Ada Lovelace",
  email: null,
  principalKind: "user",
};

function marker(over: Partial<Annotation> & Pick<Annotation, "type" | "id">): Annotation {
  return {
    author: "Grace Hopper",
    principalId: "p-other",
    status: "open",
    replies: [],
    payload: { text: "x" },
    spliceByteOffset: 0,
    timestamp: "2026-08-01T00:00:00.000Z",
    ...over,
  } as Annotation;
}

function reply(over: Partial<MarkerReply>): MarkerReply {
  return { author: "Grace Hopper", principalId: "p-other", text: "r", ...over };
}

const meRef: PrincipalRef = { name: "Ada Lovelace", principalId: "p-me" };
const otherRef: PrincipalRef = { name: "Grace Hopper", principalId: "p-other" };

function src(docPath: string, m: Annotation): InboxSource {
  return { docPath, marker: m };
}

describe("partitionInbox", () => {
  it("returns nothing when the principal is unknown", () => {
    expect(partitionInbox([src("a.md", marker({ type: "comment", id: "1" }))], null)).toEqual([]);
  });

  it("puts a comment assigned to me in the comment lane as 'assigned'", () => {
    const items = partitionInbox(
      [src("a.md", marker({ type: "comment", id: "1", assignedTo: meRef }))],
      ME
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.lane).toBe("comment");
    expect(items[0]?.reason).toBe("assigned");
    expect(items[0]?.id).toBe("a.md::1");
    expect(items[0]?.docPath).toBe("a.md");
  });

  it("prefers 'asked' over 'assigned' for an assigned question", () => {
    const items = partitionInbox(
      [src("a.md", marker({ type: "question", id: "q", assignedTo: meRef }))],
      ME
    );
    expect(items[0]?.reason).toBe("asked");
    expect(items[0]?.lane).toBe("question");
  });

  it("matches mentions on the marker and on replies", () => {
    const onMarker = marker({ type: "answer", id: "m1", mentions: [meRef] });
    const onReply = marker({
      type: "comment",
      id: "m2",
      replies: [reply({ mentions: [meRef] })],
    });
    const items = partitionInbox([src("a.md", onMarker), src("a.md", onReply)], ME);
    expect(items.map((i) => i.reason)).toEqual(["mentioned", "mentioned"]);
  });

  it("an ASSIGNMENT is mine only by id; a MENTION still falls back to the display name (#433)", () => {
    // Issue #433: a name-only assignee is refused by the addressee rights
    // (not_addressee), so no lane may call it mine — however well it matches.
    const nameOnly = marker({ type: "comment", id: "n", assignedTo: { name: "ada lovelace" } });
    const firstName = marker({
      type: "approval_request" as Annotation["type"],
      id: "ar",
      assignedTo: { name: "Ada" },
      payload: { contentHash: "h" },
    });
    const bySurname = marker({ type: "question", id: "qs", assignedTo: { name: "LOVELACE" } });
    expect(
      partitionInbox([src("a.md", nameOnly), src("a.md", firstName), src("a.md", bySurname)], ME)
    ).toEqual([]);

    // A mention claims no right, only that my name came up: the engine's
    // display rule (a single word of the label) still reaches me there.
    const mentionedByFirstName = marker({ type: "comment", id: "mf", mentions: [{ name: "ada" }] });
    expect(partitionInbox([src("a.md", mentionedByFirstName)], ME).map((i) => i.reason)).toEqual([
      "mentioned",
    ]);

    // By id it is mine in every lane.
    const byId = (id: string, type: string) =>
      marker({
        type: type as Annotation["type"],
        id,
        assignedTo: { name: "whoever", principalId: "p-me" },
        payload: { contentHash: "h" },
      });
    expect(
      partitionInbox(
        [src("a.md", byId("ar2", "approval_request")), src("a.md", byId("q2", "question"))],
        ME
      ).map((i) => [i.lane, i.reason])
    ).toEqual([
      ["approval", "signoff-requested"],
      ["question", "asked"],
    ]);

    // Same name, but an explicit foreign principalId wins outright.
    const idWins = marker({
      type: "comment",
      id: "n2",
      assignedTo: { name: "Ada Lovelace", principalId: "p-someone-else" },
    });
    expect(partitionInbox([src("a.md", idWins)], ME)).toEqual([]);
  });

  it("surfaces my own marker once someone else replies ('replied')", () => {
    const mine = marker({
      type: "comment",
      id: "mine",
      author: "Ada Lovelace",
      principalId: "p-me",
      replies: [reply({ text: "what about this?" })],
    });
    const items = partitionInbox([src("a.md", mine)], ME);
    expect(items[0]?.reason).toBe("replied");
  });

  it("excludes my own marker with no foreign reply", () => {
    const mine = marker({ type: "comment", id: "mine", author: "Ada Lovelace", principalId: "p-me" });
    expect(partitionInbox([src("a.md", mine)], ME)).toEqual([]);
  });

  it("KEEPS a comment assigned to me even when my own reply is the last word", () => {
    // Assignment wins. Replying is talking about the task, not doing it — a
    // queue that empties because I typed is a queue that loses work.
    const assignedAndAnswered = marker({
      type: "comment",
      id: "1",
      assignedTo: meRef,
      replies: [reply({}), reply({ author: "Ada Lovelace", principalId: "p-me" })],
    });
    const items = partitionInbox([src("a.md", assignedAndAnswered)], ME);
    expect(items).toHaveLength(1);
    expect(items[0]?.reason).toBe("assigned");
  });

  it("KEEPS an approval_request assigned to me after I reply to it", () => {
    // Only a recorded decision discharges a sign-off request; a reply never
    // does, however many times I send one.
    const req = marker({
      type: "approval_request" as Annotation["type"],
      id: "rq",
      assignedTo: meRef,
      payload: { contentHash: "abc" } as never,
      replies: [reply({ author: "Ada Lovelace", principalId: "p-me", text: "looking now" })],
    });
    const items = partitionInbox([src("a.md", req)], ME);
    expect(items).toHaveLength(1);
    expect(items[0]?.lane).toBe("approval");
    expect(items[0]?.reason).toBe("signoff-requested");
  });

  it("KEEPS a suggestion assigned to me after I reply to it", () => {
    const assigned = marker({
      type: "suggestion",
      id: "s-assigned",
      assignedTo: meRef,
      payload: { op: "replace" },
      replies: [reply({ author: "Ada Lovelace", principalId: "p-me" })],
    });
    const items = partitionInbox([src("a.md", assigned)], ME);
    expect(items).toHaveLength(1);
    expect(items[0]?.reason).toBe("assigned");
  });

  it("still excludes an UNASSIGNED mention where I spoke last", () => {
    // The last-activity gate survives — it just no longer outranks assignment.
    const mentioned = marker({
      type: "comment",
      id: "m",
      mentions: [meRef],
      replies: [reply({}), reply({ author: "Ada Lovelace", principalId: "p-me" })],
    });
    const suggestion = marker({
      type: "suggestion",
      id: "sm",
      mentions: [meRef],
      payload: { op: "insert" },
      replies: [reply({ author: "Ada Lovelace", principalId: "p-me" })],
    });
    expect(partitionInbox([src("a.md", mentioned), src("a.md", suggestion)], ME)).toEqual([]);
  });

  it("never emits approval decision records", () => {
    const decision = marker({
      type: "approval",
      id: "ap",
      assignedTo: meRef,
      mentions: [meRef],
      payload: { decision: "approved", contentHash: "h" },
    });
    expect(partitionInbox([src("a.md", decision)], ME)).toEqual([]);
  });

  it("leaves the approval lane empty when no approval_request marker exists", () => {
    const items = partitionInbox(
      [
        src("a.md", marker({ type: "comment", id: "1", assignedTo: meRef })),
        src("a.md", marker({ type: "suggestion", id: "2", assignedTo: meRef })),
      ],
      ME
    );
    expect(items.some((i) => i.lane === "approval")).toBe(false);
  });

  it("routes an approval_request assigned to me into the approval lane with its request payload", () => {
    const req = marker({
      type: "approval_request" as Annotation["type"],
      id: "rq",
      assignedTo: meRef,
      payload: { contentHash: "abc", versionId: "v1", note: "please sign" } as never,
    });
    const items = partitionInbox([src("a.md", req)], ME);
    expect(items[0]?.lane).toBe("approval");
    expect(items[0]?.reason).toBe("signoff-requested");
    expect(items[0]?.request).toEqual({ contentHash: "abc", versionId: "v1", note: "please sign" });
    expect(isApprovalRequest(req)).toBe(true);
  });

  it("keeps an approval_request with a garbage payload, just without `request`", () => {
    const req = marker({
      type: "approval_request" as Annotation["type"],
      id: "rq",
      assignedTo: meRef,
      payload: { nonsense: 7 } as never,
    });
    const items = partitionInbox([src("a.md", req)], ME);
    expect(items).toHaveLength(1);
    expect(items[0]?.request).toBeUndefined();
  });

  it("drops an approval_request addressed to someone else", () => {
    const req = marker({
      type: "approval_request" as Annotation["type"],
      id: "rq",
      assignedTo: otherRef,
      payload: { contentHash: "abc" } as never,
    });
    expect(partitionInbox([src("a.md", req)], ME)).toEqual([]);
  });

  it("surfaces a suggestion on a doc whose LATEST approval is mine", () => {
    const olderApproval = marker({
      type: "approval",
      id: "ap-old",
      author: "Grace Hopper",
      principalId: "p-other",
      timestamp: "2026-07-01T00:00:00.000Z",
      payload: { decision: "approved", contentHash: "h1" },
    });
    const myApproval = marker({
      type: "approval",
      id: "ap-new",
      author: "Ada Lovelace",
      principalId: "p-me",
      timestamp: "2026-07-20T00:00:00.000Z",
      payload: { decision: "approved", contentHash: "h2" },
    });
    const suggestion = marker({ type: "suggestion", id: "s1", payload: { op: "replace" } });
    const items = partitionInbox(
      [src("a.md", olderApproval), src("a.md", myApproval), src("a.md", suggestion)],
      ME
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.lane).toBe("suggestion");
    expect(items[0]?.reason).toBe("signoff-requested");
  });

  it("ignores a suggestion when the doc's latest approval is someone else's", () => {
    const myApproval = marker({
      type: "approval",
      id: "ap-old",
      author: "Ada Lovelace",
      principalId: "p-me",
      timestamp: "2026-07-01T00:00:00.000Z",
      payload: { decision: "approved", contentHash: "h1" },
    });
    const theirApproval = marker({
      type: "approval",
      id: "ap-new",
      timestamp: "2026-07-20T00:00:00.000Z",
      payload: { decision: "approved", contentHash: "h2" },
    });
    const suggestion = marker({ type: "suggestion", id: "s1", payload: { op: "replace" } });
    expect(
      partitionInbox(
        [src("a.md", myApproval), src("a.md", theirApproval), src("a.md", suggestion)],
        ME
      )
    ).toEqual([]);
  });

  it("scopes the latest-approval rule to its own document", () => {
    const myApproval = marker({
      type: "approval",
      id: "ap",
      author: "Ada Lovelace",
      principalId: "p-me",
      payload: { decision: "approved", contentHash: "h" },
    });
    const suggestion = marker({ type: "suggestion", id: "s1", payload: { op: "replace" } });
    expect(partitionInbox([src("a.md", myApproval), src("b.md", suggestion)], ME)).toEqual([]);
  });

  it("routes an assigned or mentioned suggestion with those reasons", () => {
    const assigned = marker({
      type: "suggestion",
      id: "s1",
      assignedTo: meRef,
      payload: { op: "replace" },
    });
    const mentioned = marker({
      type: "suggestion",
      id: "s2",
      mentions: [meRef],
      payload: { op: "insert" },
    });
    const items = partitionInbox([src("a.md", assigned), src("a.md", mentioned)], ME);
    expect(items.map((i) => i.reason).sort()).toEqual(["assigned", "mentioned"]);
    expect(items.every((i) => i.lane === "suggestion")).toBe(true);
  });

  it("dates an item from the newest of the marker and its last reply, and sorts desc", () => {
    const old = marker({
      type: "comment",
      id: "old",
      assignedTo: meRef,
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    const bumped = marker({
      type: "comment",
      id: "bumped",
      assignedTo: meRef,
      timestamp: "2026-01-02T00:00:00.000Z",
      replies: [reply({ timestamp: "2026-06-01T00:00:00.000Z" })],
    });
    const undated = marker({ type: "comment", id: "undated", assignedTo: meRef, timestamp: undefined });
    const items = partitionInbox(
      [src("a.md", old), src("a.md", bumped), src("a.md", undated)],
      ME
    );
    expect(items.map((i) => i.marker.id)).toEqual(["bumped", "old", "undated"]);
    expect(items[0]?.at).toBe(Date.parse("2026-06-01T00:00:00.000Z"));
    expect(items[2]?.at).toBe(0);
  });
});

describe("partitionInbox — a label that is still an address (issue #210)", () => {
  it("reaches a principal whose displayName is their email when addressed by the local part", () => {
    const RAJ_BY_EMAIL: CurrentPrincipal = {
      principalId: "p-raj",
      displayName: "raj@acme.example",
      email: "raj@acme.example",
      principalKind: "user",
    };
    const request = marker({
      type: "approval_request" as Annotation["type"],
      id: "ar",
      author: "Dana Whitfield",
      principalId: "p-dana",
      assignedTo: { name: "Raj" },
      payload: { contentHash: "h", note: "especially R3" },
    });
    // Issue #433: addressed by the local part ALONE, the ask has no account
    // behind it and the door refuses Raj's answer — so it is not in his queue.
    expect(partitionInbox([src("requirements.md", request)], RAJ_BY_EMAIL)).toEqual([]);
    // Picked from the roster, it carries his id and is his to answer.
    const picked = marker({ ...request, assignedTo: { name: "Raj", principalId: "p-raj" } });
    const items = partitionInbox([src("requirements.md", picked)], RAJ_BY_EMAIL);
    expect(items).toHaveLength(1);
    expect(items[0]?.reason).toBe("signoff-requested");
    expect(items[0]?.request?.note).toBe("especially R3");
  });
});

// ---------------------------------------------------------------------------
// #250 D6 — the question lane and the `unanswered` reason
// ---------------------------------------------------------------------------

describe("partitionInbox — questions", () => {
  it("puts an OPEN, UNASSIGNED question by someone else in the question lane as 'unanswered'", () => {
    const items = partitionInbox(
      [src("specs/x.md", marker({ type: "question", id: "q", payload: { prompt: "Ship Friday?" } }))],
      ME
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.lane).toBe("question");
    expect(items[0]?.reason).toBe("unanswered");
  });

  it("keeps 'asked' for a question assigned to me — assignment still wins", () => {
    const assigned = marker({
      type: "question",
      id: "q",
      assignedTo: meRef,
      // Even with my own reply as the newest activity: saying something is not
      // answering what was asked of me.
      replies: [reply({ author: "Ada Lovelace", principalId: "p-me" })],
    });
    const items = partitionInbox([src("a.md", assigned)], ME);
    expect(items.map((i) => [i.lane, i.reason])).toEqual([["question", "asked"]]);
  });

  it("never shows me a question I asked myself", () => {
    const mine = marker({ type: "question", id: "q", author: "Ada Lovelace", principalId: "p-me" });
    expect(partitionInbox([src("a.md", mine)], ME)).toEqual([]);
  });

  it("drops a question whose LAST activity is mine", () => {
    const answeredByMe = marker({
      type: "question",
      id: "q",
      replies: [reply({ author: "Ada Lovelace", principalId: "p-me", text: "Yes." })],
    });
    expect(partitionInbox([src("a.md", answeredByMe)], ME)).toEqual([]);
  });

  it("does not claim a question assigned to SOMEONE ELSE is unanswered", () => {
    const theirs = marker({ type: "question", id: "q", assignedTo: otherRef });
    expect(partitionInbox([src("a.md", theirs)], ME)).toEqual([]);
  });

  it("still prefers the specific reasons over 'unanswered'", () => {
    const mentioned = marker({ type: "question", id: "q1", mentions: [meRef] });
    const replied = marker({
      type: "question",
      id: "q2",
      author: "Ada Lovelace",
      principalId: "p-me",
      replies: [reply({ text: "I'd say no." })],
    });
    const items = partitionInbox([src("a.md", mentioned), src("a.md", replied)], ME);
    expect(items.map((i) => [i.id, i.reason]).sort()).toEqual([
      ["a.md::q1", "mentioned"],
      ["a.md::q2", "replied"],
    ]);
    expect(items.every((i) => i.lane === "question")).toBe(true);
  });

  it("never dresses an explicitly resolved question up as unanswered", () => {
    const resolved = marker({ type: "question", id: "q", status: "resolved" });
    expect(partitionInbox([src("a.md", resolved)], ME)).toEqual([]);
  });

  // Spec D2: nothing writes `answer` markers any more, but a file can carry
  // one, and it is a thread — not a question waiting on me.
  it("leaves the legacy `answer` type in the comment lane and never calls it unanswered", () => {
    const legacy = marker({ type: "answer", id: "a1" });
    expect(partitionInbox([src("a.md", legacy)], ME)).toEqual([]);
    const addressed = marker({ type: "answer", id: "a2", assignedTo: meRef });
    expect(partitionInbox([src("a.md", addressed)], ME).map((i) => [i.lane, i.reason])).toEqual([
      ["comment", "assigned"],
    ]);
  });

  // The widening the spec calls out by name: an agent that leaves twenty
  // unassigned questions puts twenty rows in the phone inbox. That IS the
  // feature — the lane filter is the relief valve.
  it("widens the inbox: an unassigned comment stays out, an unassigned question comes in", () => {
    const comment = marker({ type: "comment", id: "c" });
    const question = marker({ type: "question", id: "q" });
    const items = partitionInbox([src("a.md", comment), src("a.md", question)], ME);
    expect(items.map((i) => i.id)).toEqual(["a.md::q"]);
  });
});

// Issue #448: the phone's optimistic clear on a plain Reply must predict what
// the NEXT sweep says — otherwise the phone reads "1 waiting" while the
// desktop, partitioning the same sweep, reads "2 waiting". So the predicate is
// checked against the partition itself: append my reply, re-partition, and
// the row must be gone exactly when `replyDischarges` said it would be.
describe("replyDischarges agrees with the partition after my reply (#448)", () => {
  const mine = reply({ author: "Ada Lovelace", principalId: "p-me", timestamp: "2026-08-02T00:00:00.000Z" });
  const cases: Array<[string, Annotation, InboxSource[]]> = [
    ["an assigned question", marker({ type: "question", id: "q-asked", assignedTo: meRef }), []],
    ["an unassigned question", marker({ type: "question", id: "q-open" }), []],
    ["a question that mentions me", marker({ type: "question", id: "q-men", assignedTo: otherRef, mentions: [meRef] }), []],
    ["an assigned comment", marker({ type: "comment", id: "c-asg", assignedTo: meRef }), []],
    ["a comment that mentions me", marker({ type: "comment", id: "c-men", mentions: [meRef] }), []],
    [
      "my comment someone replied to",
      marker({ type: "comment", id: "c-rep", author: "Ada Lovelace", principalId: "p-me", replies: [reply({})] }),
      [],
    ],
    [
      "an approval_request assigned to me",
      marker({ type: "approval_request" as Annotation["type"], id: "ar", assignedTo: meRef, payload: { contentHash: "h" } }),
      [],
    ],
    ["an assigned suggestion", marker({ type: "suggestion", id: "s-asg", assignedTo: meRef }), []],
    [
      "a suggestion on a doc I last approved",
      marker({ type: "suggestion", id: "s-appr" }),
      [src("a.md", marker({ type: "approval", id: "ap", author: "Ada Lovelace", principalId: "p-me" }))],
    ],
  ];

  it.each(cases)("%s", (_label, m, extra) => {
    const before = partitionInbox([src("a.md", m), ...extra], ME);
    const row = before.find((i) => i.marker.id === m.id);
    expect(row).toBeDefined();
    const replied = { ...m, replies: [...(m.replies ?? []), mine] } as Annotation;
    const after = partitionInbox([src("a.md", replied), ...extra], ME);
    const stillThere = after.some((i) => i.id === row!.id);
    expect(replyDischarges(row!)).toBe(!stillThere);
  });
});

// ---------------------------------------------------------------------------
// Issue #469: due dates on sign-off rows, and "Waiting on others"
// ---------------------------------------------------------------------------

describe("partitionInbox — sign-off due date (#469)", () => {
  it("carries a real due date onto the approval row and drops a malformed one", () => {
    const items = partitionInbox(
      [
        src(
          "a.md",
          marker({
            type: "approval_request" as Annotation["type"],
            id: "due",
            assignedTo: meRef,
            payload: { contentHash: "h", dueDate: "2026-10-01" },
          })
        ),
        src(
          "b.md",
          marker({
            type: "approval_request" as Annotation["type"],
            id: "junk",
            assignedTo: meRef,
            payload: { contentHash: "h", dueDate: "Thursday" },
          })
        ),
      ],
      ME
    );
    expect(items.find((i) => i.marker.id === "due")?.dueDate).toBe("2026-10-01");
    expect(items.find((i) => i.marker.id === "junk")?.dueDate).toBeUndefined();
  });
});

describe("partitionWaitingOnOthers (#469)", () => {
  const mine = { author: "Ada Lovelace", principalId: "p-me" };

  it("returns nothing when the principal is unknown", () => {
    expect(
      partitionWaitingOnOthers(
        [src("a.md", marker({ type: "question", id: "q", ...mine }))],
        null
      )
    ).toEqual([]);
  });

  it("lists my open asks, questions and suggestions — and nothing of anyone else's", () => {
    const rows = partitionWaitingOnOthers(
      [
        src(
          "a.md",
          marker({
            type: "approval_request" as Annotation["type"],
            id: "ask",
            ...mine,
            assignedTo: otherRef,
            payload: { contentHash: "h" },
            timestamp: "2026-08-03T00:00:00.000Z",
          })
        ),
        src(
          "a.md",
          marker({
            type: "question",
            id: "q",
            ...mine,
            payload: { prompt: "Which?" },
            timestamp: "2026-08-02T00:00:00.000Z",
          })
        ),
        src(
          "b.md",
          marker({
            type: "suggestion",
            id: "s",
            ...mine,
            payload: { op: "replace", replacement: "x" },
            timestamp: "2026-08-01T00:00:00.000Z",
          })
        ),
        // Someone else's ask, a comment of mine, and a question assigned to
        // ME (that one is waiting on me, not on others).
        src("a.md", marker({ type: "question", id: "theirs", payload: { prompt: "?" } })),
        src("a.md", marker({ type: "comment", id: "c", ...mine })),
        src("a.md", marker({ type: "question", id: "self", ...mine, assignedTo: meRef })),
        // Closed is never waiting — belt-and-braces over the open sweep.
        src("a.md", marker({ type: "question", id: "done", ...mine, status: "resolved" })),
      ],
      ME
    );
    expect(rows.map((r) => [r.marker.id, r.lane, r.waitingOn])).toEqual([
      ["ask", "approval", "Grace Hopper"],
      ["q", "question", null],
      ["s", "suggestion", null],
    ]);
    expect(rows[0]?.id).toBe("a.md::ask");
  });

  it("sorts dated asks first by due day, ahead of newer undated rows", () => {
    const ask = (id: string, dueDate: string | undefined, timestamp: string) =>
      src(
        "a.md",
        marker({
          type: "approval_request" as Annotation["type"],
          id,
          ...mine,
          assignedTo: otherRef,
          payload: { contentHash: "h", ...(dueDate === undefined ? {} : { dueDate }) },
          timestamp,
        })
      );
    const rows = partitionWaitingOnOthers(
      [
        ask("newest-undated", undefined, "2026-08-09T00:00:00.000Z"),
        ask("later", "2026-10-09", "2026-08-05T00:00:00.000Z"),
        ask("sooner", "2026-09-01", "2026-08-01T00:00:00.000Z"),
      ],
      ME
    );
    expect(rows.map((r) => [r.marker.id, r.dueDate])).toEqual([
      ["sooner", "2026-09-01"],
      ["later", "2026-10-09"],
      ["newest-undated", undefined],
    ]);
  });
});

// #741 D9: whose sign-off a suggestion puts at risk.
describe("partitionInbox — atRisk (#741)", () => {
  it.each([true, false])("carries the newest decision's server freshness (%s)", stale => {
    const decision = marker({
      type: "approval", id: "newest", author: ME.displayName, principalId: ME.principalId,
      timestamp: "2026-09-28T12:00:00.000Z", payload: { decision: "changes_requested", contentHash: "newest-hash" },
    });
    const old = marker({
      ...decision, id: "older", timestamp: "2026-09-27T12:00:00.000Z", payload: { decision: "approved", contentHash: "older-hash" },
    });
    const suggestion = marker({ type: "suggestion", id: "suggested", payload: { op: "replace" } });
    const result = partitionInbox([
      { docPath: "a.md", marker: decision, stale },
      { docPath: "a.md", marker: old, stale: !stale },
      src("a.md", suggestion),
    ], ME);
    expect(result[0]?.atRisk).toEqual({
      decision: "changes_requested", decidedAt: decision.timestamp, stale,
    });
  });

  it("signoff-requested carries atRisk with the approver's decision and time", () => {
    const mine = marker({
      type: "approval",
      id: "ap-me",
      author: "Ada Lovelace",
      principalId: "p-me",
      timestamp: "2026-09-28T09:00:00.000Z",
      payload: { decision: "changes_requested", contentHash: "h2" },
    });
    const suggestion = marker({ type: "suggestion", id: "s1", payload: { op: "replace" } });
    const items = partitionInbox([src("a.md", mine), src("a.md", suggestion)], ME);
    expect(items).toHaveLength(1);
    expect(items[0]?.reason).toBe("signoff-requested");
    expect(items[0]?.atRisk).toEqual({
      decision: "changes_requested",
      decidedAt: "2026-09-28T09:00:00.000Z",
    });
    // Phase 1: no staleness is claimed either way.
    expect(items[0]?.atRisk?.stale).toBeUndefined();

    // A row that is not here for my sign-off carries none.
    const mention = marker({
      type: "suggestion",
      id: "s2",
      payload: { op: "replace" },
      mentions: [{ name: "Ada Lovelace", principalId: "p-me" }],
    } as never);
    const other = partitionInbox([src("b.md", mention)], ME);
    expect(other[0]?.atRisk).toBeUndefined();
  });

  // #1320: the version the decision pinned rides along, so the phone can
  // number it; a decision that pins none (or a malformed one) carries none.
  it.each([
    ["V-18", "V-18"],
    [undefined, undefined],
    ["", undefined],
    [42, undefined],
  ] as const)("carries the decision's pinned versionId (%s)", (pinned, expected) => {
    const mine = marker({
      type: "approval", id: "ap-me", author: "Ada Lovelace", principalId: "p-me",
      timestamp: "2026-09-28T09:00:00.000Z",
      // Cast: the malformed pin (a number) is exactly what the read must survive.
      payload: { decision: "approved", contentHash: "h2", ...(pinned === undefined ? {} : { versionId: pinned }) } as never,
    });
    const suggestion = marker({ type: "suggestion", id: "s1", payload: { op: "replace" } });
    const items = partitionInbox([{ docPath: "a.md", marker: mine, stale: false }, src("a.md", suggestion)], ME);
    expect(items[0]?.atRisk?.versionId).toBe(expected);
    expect(items[0]?.atRisk?.stale).toBe(false);
  });
});

// Issue #1167 D1 + D6, and #1168's `answerable`.
describe("partitionInbox — subject reply, solo, answerable (#1167, #1168)", () => {
  const agent = { author: "Gauge AI", principalId: "agent-gauge", principalKind: "agent" as const };

  it("solo:true — an agent's unaddressed question is for-you; solo:false → unanswered", () => {
    const q = marker({ type: "question", id: "q", ...agent });
    expect(partitionInbox([src("a.md", q)], ME, { solo: true })[0]?.reason).toBe("for-you");
    expect(partitionInbox([src("a.md", q)], ME, { solo: false })[0]?.reason).toBe("unanswered");
    expect(partitionInbox([src("a.md", q)], ME)[0]?.reason).toBe("unanswered");
  });

  it("solo:true — an agent's unaddressed suggestion is for-you; absent otherwise; assigned-to-other never", () => {
    const s = marker({ type: "suggestion", id: "s", payload: { op: "replace" }, ...agent });
    expect(partitionInbox([src("a.md", s)], ME, { solo: true }).map((i) => i.reason)).toEqual([
      "for-you",
    ]);
    expect(partitionInbox([src("a.md", s)], ME, { solo: false })).toEqual([]);

    const toOther = marker({
      type: "suggestion",
      id: "s2",
      payload: { op: "replace" },
      assignedTo: otherRef,
      ...agent,
    });
    expect(partitionInbox([src("a.md", toOther)], ME, { solo: true })).toEqual([]);
    expect(partitionInbox([src("a.md", toOther)], ME, { solo: false })).toEqual([]);

    // My own suggestion is never waiting on me, solo or not.
    const mine = marker({
      type: "suggestion",
      id: "s3",
      payload: { op: "replace" },
      author: "Ada Lovelace",
      principalId: "p-me",
    });
    expect(partitionInbox([src("a.md", mine)], ME, { solo: true })).toEqual([]);
  });

  it("mentioned via the second of three replies → subjectReplyIndex 1", () => {
    const m = marker({
      type: "comment",
      id: "c",
      ...agent,
      replies: [
        reply({ author: "Marisol Vega", principalId: "p-marisol" }),
        reply({ author: "Marisol Vega", principalId: "p-marisol", mentions: [meRef] }),
        reply({ author: "Raj", principalId: "p-raj" }),
      ],
    });
    const [item] = partitionInbox([src("a.md", m)], ME);
    expect(item?.reason).toBe("mentioned");
    expect(item?.subjectReplyIndex).toBe(1);
  });

  it("takes the NEWEST mentioning reply, by raw index, skipping malformed entries", () => {
    const m = marker({
      type: "comment",
      id: "c",
      replies: [
        reply({ mentions: [meRef] }),
        null as unknown as MarkerReply,
        reply({ author: "Raj", principalId: "p-raj", mentions: [meRef] }),
      ],
    });
    expect(partitionInbox([src("a.md", m)], ME)[0]?.subjectReplyIndex).toBe(2);
  });

  it("an envelope-only mention leaves subjectReplyIndex absent; replied names the last reply", () => {
    const envelope = marker({ type: "comment", id: "e", mentions: [meRef], replies: [reply({})] });
    const [mentioned] = partitionInbox([src("a.md", envelope)], ME);
    expect(mentioned?.reason).toBe("mentioned");
    expect(mentioned).not.toHaveProperty("subjectReplyIndex");

    const mine = marker({
      type: "comment",
      id: "r",
      author: "Ada Lovelace",
      principalId: "p-me",
      replies: [reply({}), reply({ author: "Raj", principalId: "p-raj" }), 7 as unknown as MarkerReply],
    });
    const [replied] = partitionInbox([src("a.md", mine)], ME);
    expect(replied?.reason).toBe("replied");
    expect(replied?.subjectReplyIndex).toBe(1);
  });

  it("answerable: name-only mention → mentioned + false; asked by id → true; unanswered → true; comments carry none", () => {
    const nameOnly = marker({
      type: "question",
      id: "q1",
      mentions: [{ name: "Ada Lovelace" }],
    });
    const asked = marker({ type: "question", id: "q2", assignedTo: meRef });
    const open = marker({ type: "question", id: "q3" });
    const comment = marker({ type: "comment", id: "c1", assignedTo: meRef });
    const items = partitionInbox(
      [src("a.md", nameOnly), src("a.md", asked), src("a.md", open), src("a.md", comment)],
      ME
    );
    const byId = new Map(items.map((i) => [i.marker.id, i]));
    expect(byId.get("q1")?.reason).toBe("mentioned");
    expect(byId.get("q1")?.answerable).toBe(false);
    expect(byId.get("q2")?.reason).toBe("asked");
    expect(byId.get("q2")?.answerable).toBe(true);
    expect(byId.get("q3")?.reason).toBe("unanswered");
    expect(byId.get("q3")?.answerable).toBe(true);
    expect(byId.get("c1")).not.toHaveProperty("answerable");
  });

  it("canEdit: an editor's question addressed to someone else, reached by a reply mention, is answerable", () => {
    // Dana owns the workspace; Gauge's question is assigned to Raj by id and
    // Marisol's reply @-mentions Dana. The door admits an editor to answer.
    const q = marker({
      type: "question",
      id: "q",
      ...agent,
      assignedTo: otherRef,
      replies: [reply({ author: "Marisol Vega", principalId: "p-marisol", mentions: [meRef] })],
    });
    const [plain] = partitionInbox([src("a.md", q)], ME);
    expect(plain?.reason).toBe("mentioned");
    expect(plain?.answerable).toBe(false);
    const [editor] = partitionInbox([src("a.md", q)], ME, { canEdit: true });
    expect(editor?.reason).toBe("mentioned");
    expect(editor?.answerable).not.toBe(false);
    // Unknown standing: the party rule alone decides.
    expect(partitionInbox([src("a.md", q)], ME, { canEdit: false })[0]?.answerable).toBe(false);
  });

  it("callerCanEdit: an owned workspace is edit; shared or unknown is not", () => {
    expect(callerCanEdit({})).toBe(true);
    expect(callerCanEdit({ access: "owner" })).toBe(true);
    expect(callerCanEdit({ access: "shared" })).toBe(false);
    expect(callerCanEdit(undefined)).toBe(false);
  });

  it("callerCanEdit: a shared workspace is edit where the host says the caller edits every document (#1583)", () => {
    expect(callerCanEdit({ access: "shared", workspaceCapability: "edit" })).toBe(true);
    for (const below of ["view", "comment", "suggest"] as const) {
      expect(callerCanEdit({ access: "shared", workspaceCapability: below })).toBe(false);
    }
    expect(callerCanEdit(null)).toBe(false);
  });

  it("answerable survives a malformed mentions value without throwing", () => {
    const q = marker({ type: "question", id: "q", mentions: "garbage" as unknown as PrincipalRef[] });
    expect(() => partitionInbox([src("a.md", q)], ME)).not.toThrow();
  });
});
