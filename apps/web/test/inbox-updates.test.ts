// Issue #1167 D2–D5: the Updates list — news that concerns me but is not a
// task: an answer to my question, my approval gone out of date, my comment
// whose paragraph changed, and (where listed) a reply to me.

import { describe, expect, it } from "vitest";
import type { Annotation, MarkerReply } from "@draftmesh/contracts";
import {
  ANSWERED_WINDOW_MS,
  partitionInbox,
  partitionUpdates,
  type InboxReason,
  type InboxSource,
  type MarkerUpdateItem,
} from "../src/inbox/inbox-partition";
import { DESKTOP_LISTED_REASONS } from "../src/workspaces/needs-you";
import { updateAct, updateActor, updateLine } from "../src/inbox/inbox-item-view";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";

const DANA: CurrentPrincipal = {
  principalId: "p-dana",
  displayName: "Dana Whitfield",
  email: null,
  principalKind: "user",
};
const NOW = Date.UTC(2026, 9, 20, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const GUEST = "gl_01JGUESTLINK0000000000000_n1";

function marker(over: Partial<Annotation>): Annotation {
  return {
    type: "question",
    id: "q-1",
    author: "Dana Whitfield",
    principalId: "p-dana",
    status: "resolved",
    replies: [],
    payload: { text: "Which host?" },
    spliceByteOffset: 0,
    timestamp: iso(NOW - 10 * DAY),
    ...over,
  } as Annotation;
}

function reply(over: Partial<MarkerReply>): MarkerReply {
  return { author: "Raj Mehta", principalId: "p-raj", text: "Fly.io", ...over } as MarkerReply;
}

const src = (m: Annotation, docPath = "plan.md", stale?: boolean): InboxSource =>
  stale === undefined ? { docPath, marker: m } : { docPath, marker: m, stale };

const OPTS: {
  now: number;
  ownsWorkspace: boolean;
  includeReplied: boolean;
  listedReasons: ReadonlySet<InboxReason> | "all";
} = { now: NOW, ownsWorkspace: true, includeReplied: false, listedReasons: "all" };

function updates(
  input: { open?: InboxSource[]; answered?: InboxSource[] },
  opts: Partial<typeof OPTS> = {},
  self: CurrentPrincipal | null = DANA
): MarkerUpdateItem[] {
  const open = input.open ?? [];
  return partitionUpdates(
    { inbox: partitionInbox(open, self), open, answered: input.answered ?? [] },
    self,
    { ...OPTS, ...opts }
  ) as MarkerUpdateItem[];
}

describe("partitionUpdates — answered (D3)", () => {
  it("an answer within 7 days is one row naming the answerer; 8 days ago is none", () => {
    const fresh = marker({ replies: [reply({ timestamp: iso(NOW - 2 * DAY) })] });
    const rows = updates({ answered: [src(fresh)] });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("answered");
    expect(rows[0]?.id).toBe("plan.md::q-1::answered");
    expect(rows[0]?.subjectReplyIndex).toBe(0);
    expect(rows[0]?.at).toBe(NOW - 2 * DAY);
    expect(updateActor(rows[0]!)?.label).toBe("Raj Mehta");
    expect(updateAct(rows[0]!)).toBe("answered your question");

    const old = marker({ replies: [reply({ timestamp: iso(NOW - 8 * DAY) })] });
    expect(updates({ answered: [src(old)] })).toEqual([]);
    expect(ANSWERED_WINDOW_MS).toBe(7 * DAY);
  });

  it("an answer by me, or a question by someone else, is none", () => {
    const mineAnswer = marker({
      replies: [reply({ author: "Dana Whitfield", principalId: "p-dana", timestamp: iso(NOW - DAY) })],
    });
    const theirs = marker({
      author: "Raj Mehta",
      principalId: "p-raj",
      replies: [reply({ author: "Kenji", principalId: "p-kenji", timestamp: iso(NOW - DAY) })],
    });
    const open = marker({ status: "open", replies: [reply({ timestamp: iso(NOW - DAY) })] });
    expect(updates({ answered: [src(mineAnswer), src(theirs), src(open)] })).toEqual([]);
  });

  it("an answer reply with no timestamp (what answer_question writes today) falls back to the question's time", () => {
    const recent = marker({ timestamp: iso(NOW - 3 * DAY), replies: [reply({})] });
    const rows = updates({ answered: [src(recent)] });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.at).toBe(NOW - 3 * DAY);
    // Asked 10 days ago (the fixture default) and no reply time: outside the window.
    expect(updates({ answered: [src(marker({ replies: [reply({})] }))] })).toEqual([]);
  });

  it("is empty for an unknown viewer", () => {
    const fresh = marker({ replies: [reply({ timestamp: iso(NOW - DAY) })] });
    expect(updates({ answered: [src(fresh)] }, {}, null)).toEqual([]);
  });
});

describe("partitionUpdates — guest activity is no Updates row of its own", () => {
  // An open question by a guest, addressed to nobody: the partition calls it
  // `unanswered`. The guest-comment Updates kind is gone, so it is no row.
  const guestQuestion = marker({
    type: "question",
    id: "gq-1",
    status: "open",
    author: "Elena Park",
    principalId: GUEST,
    payload: { prompt: "Is clause 4 final?" },
    timestamp: iso(NOW - DAY),
  });

  it("a guest's unaddressed question or comment is no Updates row", () => {
    const comment = { ...guestQuestion, type: "comment", id: "gc-1" } as Annotation;
    const open = [src(guestQuestion, "msa.md"), src(comment, "msa.md")];
    const inbox = partitionInbox(open, DANA);
    expect(
      partitionUpdates({ inbox, open, answered: [] }, DANA, {
        ...OPTS,
        includeReplied: true,
        listedReasons: DESKTOP_LISTED_REASONS,
      })
    ).toEqual([]);
  });

  it("desktop: a guest reply on my own comment is one replied row", () => {
    const mine = marker({
      type: "comment",
      id: "c-mine",
      status: "open",
      replies: [reply({ author: "Elena Park", principalId: GUEST, timestamp: iso(NOW - DAY) })],
    });
    const open = [src(mine)];
    const rows = partitionUpdates({ inbox: partitionInbox(open, DANA), open, answered: [] }, DANA, {
      ...OPTS,
      includeReplied: true,
      listedReasons: DESKTOP_LISTED_REASONS,
    });
    expect(rows.map((r) => r.kind)).toEqual(["replied"]);
  });
});

describe("partitionUpdates — approval outdated (D5)", () => {
  const approval = (id: string, at: number, over: Partial<Annotation> = {}) =>
    marker({
      type: "approval",
      id,
      status: "resolved",
      timestamp: iso(at),
      payload: { decision: "approved", contentHash: "sha256:x" },
      ...over,
    });

  it("one row per document — the newest — for my stale approval", () => {
    const rows = updates({
      open: [
        src(approval("a-old", NOW - 3 * DAY), "a.md", true),
        src(approval("a-new", NOW - DAY), "a.md", true),
        src(
          approval("b", NOW - 2 * DAY, {
            payload: { decision: "changes_requested", contentHash: "sha256:y" },
          }),
          "b.md",
          true
        ),
      ],
    });
    expect(rows.map((r) => r.id)).toEqual([
      "a.md::a-new::approval-outdated",
      "b.md::b::approval-outdated",
    ]);
    expect(rows[0]?.decision).toBe("approved");
    expect(rows[1]?.decision).toBe("changes_requested");
    expect(updateActor(rows[0]!)).toBeNull();
    expect(updateAct(rows[0]!)).toBe("");
    expect(updateLine(rows[0]!, NOW)).toBe("Your approval from Oct 19 is out of date");
    expect(updateLine(rows[1]!, NOW)).toBe(
      "The version you requested changes on (Oct 18) has been edited"
    );
  });

  it("is none when fresh, when another person's, or when the decision is garbage", () => {
    expect(
      updates({
        open: [
          src(approval("fresh", NOW - DAY), "a.md", false),
          src(approval("unknown", NOW - DAY), "b.md"),
          src(approval("theirs", NOW - DAY, { author: "Kenji", principalId: "p-kenji" }), "c.md", true),
          src(approval("junk", NOW - DAY, { payload: { decision: "maybe" } as unknown as Annotation["payload"] }), "d.md", true),
        ],
      })
    ).toEqual([]);
  });
});

describe("partitionUpdates — replied (D2)", () => {
  it("includeReplied:false omits replied rows; true lists each once, with its subject", () => {
    const mine = marker({
      type: "comment",
      id: "c-mine",
      status: "open",
      timestamp: iso(NOW - 2 * DAY),
      replies: [reply({ text: "Done", timestamp: iso(NOW - DAY) })],
    });
    expect(updates({ open: [src(mine)] })).toEqual([]);
    const rows = updates({ open: [src(mine)] }, { includeReplied: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "replied", id: "plan.md::c-mine::replied", subjectReplyIndex: 0 });
    expect(updateActor(rows[0]!)?.label).toBe("Raj Mehta");
    expect(updateAct(rows[0]!)).toBe("replied to you");
    expect(updateLine(rows[0]!, NOW)).toBeNull();
  });

  it("sorts newest first across kinds", () => {
    const mine = marker({
      type: "comment",
      id: "c-mine",
      status: "open",
      replies: [reply({ timestamp: iso(NOW - 3 * DAY) })],
    });
    const answered = marker({ replies: [reply({ timestamp: iso(NOW - DAY) })] });
    const rows = updates({ open: [src(mine)], answered: [src(answered)] }, { includeReplied: true });
    expect(rows.map((r) => r.kind)).toEqual(["answered", "replied"]);
  });
});

describe("partitionUpdates — comment context changed (#741 D13)", () => {
  const mine = (over: Partial<Annotation> = {}) =>
    marker({
      type: "comment",
      id: "c-mine",
      status: "open",
      payload: { text: "Is 3 final?" },
      timestamp: iso(NOW - 2 * DAY),
      contextChanged: true,
      ...over,
    });

  it("my own comment with contextChanged yields one comment-context-changed row", () => {
    const rows = updates({ open: [src(mine(), "msa.md")] });
    expect(rows.map((r) => r.id)).toEqual(["msa.md::c-mine::comment-context-changed"]);
    expect(rows[0]?.at).toBe(NOW - 2 * DAY);
    expect(updateActor(rows[0]!)).toBeNull();
    expect(updateAct(rows[0]!)).toBe("");
    expect(updateLine(rows[0]!, NOW)).toBe("The paragraph you commented on was edited");
  });

  it("a question counts; someone else's comment, an orphaned one, a resolved one, or no flag do not", () => {
    expect(updates({ open: [src(mine({ type: "question", id: "q-mine", payload: { prompt: "?" } }))] })).toHaveLength(1);
    expect(
      updates({
        open: [
          src(mine({ id: "theirs", author: "Kenji", principalId: "p-kenji" }), "a.md"),
          src(mine({ id: "orphan", orphaned: true }), "b.md"),
          src(mine({ id: "done", status: "resolved" }), "c.md"),
          src(mine({ id: "fresh", contextChanged: undefined }), "d.md"),
        ],
      }).filter((r) => r.kind === "comment-context-changed")
    ).toEqual([]);
  });
});

describe("partitionUpdates — answered, for a question my agent asked (#1166)", () => {
  // Tomasz's personal API token Jig asked; Raj answered. The cloud host tags
  // the sweep row `askedForCaller`, because the client cannot tell which
  // stamps are its own agents' without widening `aliases`.
  const JIG = "apitoken-01JIGTOKEN00000000000000000";
  const asked = (over: Partial<Annotation> = {}): Annotation =>
    marker({
      author: "Jig (API token)",
      principalId: JIG,
      principalKind: "agent",
      replies: [reply({ timestamp: iso(NOW - DAY) })],
      ...over,
    });
  const tagged = (m: Annotation, docPath = "plan.md"): InboxSource => ({ docPath, marker: m, askedForCaller: true });

  it("a tagged question is one answered row naming the answerer and the agent that asked", () => {
    const rows = updates({ answered: [tagged(asked())] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "answered",
      id: "plan.md::q-1::answered",
      subjectReplyIndex: 0,
      at: NOW - DAY,
      askedBy: "Jig (API token)",
    });
    expect(updateActor(rows[0]!)?.label).toBe("Raj Mehta");
    expect(updateAct(rows[0]!)).toBe("answered the question Jig (API token) asked for you");
  });

  it("untagged, an agent's question is nobody's news; my own question tagged or not carries no askedBy", () => {
    expect(updates({ answered: [src(asked())] })).toEqual([]);
    const mine = marker({ replies: [reply({ timestamp: iso(NOW - DAY) })] });
    for (const row of [...updates({ answered: [tagged(mine)] }), ...updates({ answered: [src(mine)] })]) {
      expect(row.askedBy).toBeUndefined();
      expect(updateAct(row)).toBe("answered your question");
    }
    expect(updates({ answered: [tagged(mine)] })).toHaveLength(1);
  });

  it("the agent answering its own question — by id, or by name alone — or me closing it, is no row", () => {
    const byId = asked({
      replies: [reply({ timestamp: iso(NOW - DAY) }), reply({ author: "Jig (API token)", principalId: JIG, timestamp: iso(NOW - DAY) })],
    });
    // Id-less, so only the name can match — and it does, by the whole label.
    const byName = asked({
      replies: [{ author: "Jig (API token)", text: "ok", timestamp: iso(NOW - DAY) } as MarkerReply],
    });
    const closedByMe = asked({
      replies: [reply({ author: "Dana Whitfield", principalId: "p-dana", timestamp: iso(NOW - DAY) })],
    });
    expect(updates({ answered: [tagged(byId), tagged(byName), tagged(closedByMe)] })).toEqual([]);
  });

  it("a nameless agent reads as 'an agent'; the window, status and type gates still apply", () => {
    const nameless = updates({ answered: [tagged(asked({ author: null }))] });
    expect(nameless.map((r) => r.askedBy)).toEqual(["an agent"]);
    expect(updateAct(nameless[0]!)).toBe("answered the question an agent asked for you");

    const old = asked({ replies: [reply({ timestamp: iso(NOW - 8 * DAY) })] });
    const open = asked({ status: "open" });
    const comment = asked({ type: "comment" });
    expect(updates({ answered: [tagged(old), tagged(open), tagged(comment)] })).toEqual([]);
  });

  it("is empty for an unknown viewer, tag or no tag", () => {
    expect(updates({ answered: [tagged(asked())] }, {}, null)).toEqual([]);
  });
});
