// specs/agent-inbox-on-mcp-design.md unit I1: the pure partition behind
// `read_inbox` — each reason, the precedence, both ids of one person, the
// name-only rules, malformed records, the last-activity gate and the time rules.

import { describe, expect, it } from "vitest";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import {
  AGENT_INBOX_ANSWERED_WINDOW_MS,
  agentInboxMarkerState,
  partitionAgentInbox,
} from "../src/docs/agent-inbox.js";
import type { MatchPrincipal } from "../src/docs/principal-match.js";

const ASOF = Date.parse("2026-11-21T12:00:00.000Z");
const at = (minutesAgo: number): string => new Date(ASOF - minutesAgo * 60_000).toISOString();

/** The agent: its principal id, plus its registry id as an alias. */
const AGENT: MatchPrincipal = {
  principalId: "p-agent",
  displayName: "Jig",
  email: null,
  principalKind: "user",
  aliases: ["agt-1"],
};
/** A person: the WorkOS id they stamp with, and their principal row id. */
const PERSON: MatchPrincipal = {
  principalId: "user_workos_priya",
  displayName: "Priya Shah",
  email: null,
  principalKind: "user",
  aliases: ["p-row-priya"],
};

function marker(overrides: Partial<Annotation> & { id: string }): Annotation {
  return {
    type: "comment",
    author: "Raj Mehta",
    principalId: "p-raj",
    principalKind: "user",
    timestamp: at(60),
    status: "open",
    replies: [],
    payload: { text: "Body" },
    spliceByteOffset: 0,
    ...overrides,
  } as Annotation;
}

const reply = (author: string, principalId: string | undefined, minutesAgo: number, text = "r", mentions?: PrincipalRef[]) => ({
  author,
  ...(principalId !== undefined ? { principalId } : {}),
  principalKind: "user" as const,
  timestamp: at(minutesAgo),
  text,
  ...(mentions !== undefined ? { mentions } : {}),
});

function run(markers: Annotation[], self: MatchPrincipal = AGENT, opts: { answerWindow?: boolean } = {}) {
  return partitionAgentInbox(markers.map((m) => ({ docPath: "a.md", marker: m })), self, { now: ASOF, ...opts });
}

describe("partitionAgentInbox", () => {
  it("assigned: an open marker assigned to me by id, the marker itself as subject", () => {
    const rows = run([marker({ id: "q1", type: "question", assignedTo: { name: "Jig", principalId: "p-agent" }, payload: { prompt: "Which plan?" } })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: "assigned", at: ASOF - 3_600_000, subject: { author: "Raj Mehta", text: "Which plan?" } });
  });

  it("assigned matches the alias (an agent's registry id; a person's principal row id)", () => {
    expect(run([marker({ id: "c1", assignedTo: { name: "Jig", principalId: "agt-1" } })])[0]?.reason).toBe("assigned");
    expect(run([marker({ id: "c2", assignedTo: { name: "Priya Shah", principalId: "p-row-priya" } })], PERSON)[0]?.reason).toBe("assigned");
    expect(run([marker({ id: "c3", assignedTo: { name: "Priya Shah", principalId: "user_workos_priya" } })], PERSON)[0]?.reason).toBe("assigned");
  });

  it("assigned to another principal, or to my name without an id, is not mine", () => {
    expect(run([marker({ id: "c1", assignedTo: { name: "Jig", principalId: "p-other" } })])).toEqual([]);
    // The door refuses a name-only addressee (`not_addressee`), so no row says it is mine.
    expect(run([marker({ id: "c2", assignedTo: { name: "Jig" } })])).toEqual([]);
  });

  it("a sign-off request is a row only as assigned; a decision record never is", () => {
    const rows = run([
      marker({ id: "r1", type: "approval_request", assignedTo: { name: "Priya Shah", principalId: "p-row-priya" }, payload: { note: "Please" } }),
      marker({ id: "r2", type: "approval_request", mentions: [{ name: "Priya Shah", principalId: "p-row-priya" }] }),
      marker({ id: "a1", type: "approval", assignedTo: { name: "Priya Shah", principalId: "p-row-priya" }, payload: { decision: "approved", contentHash: "h" } }),
    ], PERSON);
    expect(rows.map((r) => [r.marker.id, r.reason, r.subject.text])).toEqual([["r1", "assigned", "Please"]]);
  });

  it("assignment wins over my own last reply; mentioned and replied do not survive it", () => {
    const assigned = marker({ id: "a", assignedTo: { name: "Jig", principalId: "p-agent" }, replies: [reply("Jig", "p-agent", 5)] });
    const mentioned = marker({ id: "m", mentions: [{ name: "Jig", principalId: "p-agent" }], replies: [reply("Jig", "p-agent", 5)] });
    const mine = marker({ id: "r", author: "Jig", principalId: "p-agent", replies: [reply("Raj Mehta", "p-raj", 10), reply("Jig", "agt-1", 5)] });
    expect(run([assigned, mentioned, mine]).map((r) => [r.marker.id, r.reason])).toEqual([["a", "assigned"]]);
  });

  it("mentioned: the row describes the NEWEST record, whichever record mentioned me", () => {
    const viaReply = marker({
      id: "m1",
      replies: [
        reply("Raj Mehta", "p-raj", 30, "first @Jig", [{ name: "Jig", principalId: "p-agent" }]),
        reply("Ada", "p-ada", 20, "second @Jig", [{ name: "Jig", principalId: "agt-1" }]),
        reply("Ada", "p-ada", 10, "unrelated"),
      ],
    });
    const viaEnvelope = marker({ id: "m2", timestamp: at(90), mentions: [{ name: "Jig", principalId: "p-agent" }], payload: { text: "Look" } });
    const rows = run([viaReply, viaEnvelope]);
    expect(rows.map((r) => [r.marker.id, r.reason, r.subject.text, r.subject.replyIndex])).toEqual([
      ["m1", "mentioned", "unrelated", 2],
      ["m2", "mentioned", "Look", undefined],
    ]);
  });

  it("mentioned by name only matches my display name; a group named like me never does", () => {
    expect(run([marker({ id: "n1", mentions: [{ name: "jig" }] })])[0]?.reason).toBe("mentioned");
    expect(run([marker({ id: "n2", mentions: [{ name: "Jig", groupId: "g-1" }] })])).toEqual([]);
    expect(run([marker({ id: "n3", mentions: [{ name: "Jig", principalId: "p-someone-else" }] })])).toEqual([]);
  });

  it("replied: my open thread whose last reply is someone else's; my own reply clears it", () => {
    const waiting = marker({ id: "t1", author: "Jig", principalId: "p-agent", replies: [reply("Raj Mehta", "p-raj", 15, "done?")] });
    const cleared = marker({ id: "t2", author: "Jig", principalId: "p-agent", replies: [reply("Raj Mehta", "p-raj", 15), reply("Jig", "p-agent", 5)] });
    const noReplies = marker({ id: "t3", author: "Jig", principalId: "p-agent" });
    const someoneElses = marker({ id: "t4", replies: [reply("Ada", "p-ada", 5)] });
    const rows = run([waiting, cleared, noReplies, someoneElses]);
    expect(rows.map((r) => [r.marker.id, r.reason, r.subject.text])).toEqual([["t1", "replied", "done?"]]);
  });

  it("answered: my resolved question whose last reply is someone else's", () => {
    const answered = marker({ id: "q1", type: "question", status: "resolved", author: "Jig", principalId: "p-agent", payload: { prompt: "?" }, replies: [reply("Priya Shah", "user_workos_priya", 20, "Pro plan")] });
    const selfAnswered = marker({ id: "q2", type: "question", status: "resolved", author: "Jig", principalId: "p-agent", replies: [reply("Jig", "p-agent", 20)] });
    const notMine = marker({ id: "q3", type: "question", status: "resolved", replies: [reply("Priya Shah", "user_workos_priya", 20)] });
    const resolvedComment = marker({ id: "c1", status: "resolved", author: "Jig", principalId: "p-agent", replies: [reply("Raj Mehta", "p-raj", 20)] });
    const rows = run([answered, selfAnswered, notMine, resolvedComment]);
    expect(rows.map((r) => [r.marker.id, r.reason, r.subject.text, r.subject.author])).toEqual([["q1", "answered", "Pro plan", "Priya Shah"]]);
  });

  it("precedence: assigned wins; otherwise the newest record decides between mentioned and replied", () => {
    const both = marker({ id: "x", author: "Jig", principalId: "p-agent", mentions: [{ name: "Jig", principalId: "p-agent" }], replies: [reply("Raj Mehta", "p-raj", 5)] });
    expect(run([both])[0]?.reason).toBe("replied");
    const mentionLast = marker({ id: "z", author: "Jig", principalId: "p-agent", replies: [reply("Raj Mehta", "p-raj", 5, "@Jig", [{ name: "Jig", principalId: "p-agent" }])] });
    expect(run([mentionLast])[0]?.reason).toBe("mentioned");
    const all = { ...both, id: "y", assignedTo: { name: "Jig", principalId: "p-agent" } } as Annotation;
    expect(run([all])[0]?.reason).toBe("assigned");
  });

  it("the write stamp alias makes my own replies mine (both ids of one person)", () => {
    // The person replied through the web (WorkOS id); the thread was addressed by row id.
    const m = marker({ id: "p1", mentions: [{ name: "Priya Shah", principalId: "p-row-priya" }], replies: [reply("Priya Shah", "user_workos_priya", 5)] });
    expect(run([m], PERSON)).toEqual([]);
  });

  it("skips malformed replies by raw index and malformed markers whole", () => {
    const m = marker({
      id: "bad",
      author: "Jig",
      principalId: "p-agent",
      replies: [reply("Raj Mehta", "p-raj", 15, "real"), null, 7] as unknown as Annotation["replies"],
    });
    const rows = partitionAgentInbox(
      [{ docPath: "a.md", marker: m }, { docPath: "b.md", marker: null as unknown as Annotation }],
      AGENT,
      { now: ASOF }
    );
    expect(rows.map((r) => [r.reason, r.subject.text, r.subject.replyIndex])).toEqual([["replied", "real", 0]]);
  });

  it("answers age out after 14 days with answerWindow, and not without it", () => {
    const stale = marker({
      id: "q",
      type: "question",
      status: "resolved",
      author: "Jig",
      principalId: "p-agent",
      replies: [{ ...reply("Priya Shah", "user_workos_priya", 0), timestamp: new Date(ASOF - AGENT_INBOX_ANSWERED_WINDOW_MS - 1).toISOString() }],
    });
    expect(run([stale], AGENT, { answerWindow: true })).toEqual([]);
    expect(run([stale]).map((r) => r.reason)).toEqual(["answered"]);
  });

  it("a future-dated stamp is never hidden: no row is filtered by a record's own clock", () => {
    const future = marker({ id: "f", assignedTo: { name: "Jig", principalId: "p-agent" }, timestamp: new Date(ASOF + 86_400_000).toISOString() });
    expect(run([future]).map((r) => r.marker.id)).toEqual(["f"]);
  });

  it("review U1: on my own thread, an old mention does not mask a newer reply — the row is the reply", () => {
    const thread = marker({
      id: "c1",
      author: "Jig",
      principalId: "p-agent",
      timestamp: at(60),
      replies: [
        reply("Ann", "u-ann", 50, "@Jig see this", [{ name: "Jig", principalId: "p-agent" }]),
        reply("Jig", "p-agent", 40, "ok"),
        reply("Bob", "u-bob", 10, "NEW: please also do X"),
      ],
    });
    expect(run([thread]).map((r) => [r.reason, r.subject.text, r.subject.author, r.at])).toEqual([
      ["replied", "NEW: please also do X", "Bob", ASOF - 10 * 60_000],
    ]);
  });

  it("review U2: someone else's thread I was mentioned in, a new reply after mine — the row is that reply", () => {
    const thread = marker({
      id: "c2",
      author: "Ann",
      principalId: "u-ann",
      mentions: [{ name: "Jig", principalId: "p-agent" }],
      replies: [reply("Jig", "p-agent", 30, "done"), reply("Ann", "u-ann", 10, "NEW: not quite, redo")],
    });
    expect(run([thread]).map((r) => [r.reason, r.subject.text])).toEqual([["mentioned", "NEW: not quite, redo"]]);
  });

  it("review U3: authorship is by id only — an id-less author named like me is never my thread", () => {
    const dana: MatchPrincipal = { principalId: "u-dana-2", displayName: "Dana Okafor", email: null, principalKind: "user" };
    const theirs = marker({ id: "c3", author: "Dana", principalId: undefined, replies: [reply("Raj", "u-raj", 3, "for the other Dana")] });
    delete (theirs as { principalId?: string }).principalId;
    expect(run([theirs], dana)).toEqual([]);
    // Nor does an id-less reply named like me clear a row that is waiting on me.
    const waiting = marker({ id: "c4", assignedTo: { name: "Dana", principalId: "u-dana-2" }, replies: [reply("Dana", undefined, 3, "not me")] });
    expect(run([waiting], dana).map((r) => [r.reason, r.subject.text])).toEqual([["assigned", "not me"]]);
  });

  it("assigned: the row is the newest record that is not mine, else the marker", () => {
    const m = marker({
      id: "a",
      assignedTo: { name: "Jig", principalId: "p-agent" },
      payload: { text: "Do it" },
      replies: [reply("Raj Mehta", "p-raj", 20, "any news?"), reply("Jig", "p-agent", 5, "soon")],
    });
    expect(run([m]).map((r) => [r.reason, r.subject.text])).toEqual([["assigned", "any news?"]]);
    const fresh = marker({ id: "b", assignedTo: { name: "Jig", principalId: "p-agent" }, payload: { text: "Do it" } });
    expect(run([fresh]).map((r) => r.subject.text)).toEqual(["Do it"]);
  });

  it("the state fingerprint moves on reassign, reopen and a new reply, not on a moved offset", () => {
    const base = marker({ id: "s" });
    const state = agentInboxMarkerState(base);
    expect(agentInboxMarkerState({ ...base, spliceByteOffset: 99 } as Annotation)).toBe(state);
    // A re-serialized envelope (another key order) is the same state.
    const reordered = Object.fromEntries(Object.entries(base).reverse()) as unknown as Annotation;
    expect(agentInboxMarkerState(reordered)).toBe(state);
    expect(agentInboxMarkerState({ ...base, assignedTo: { name: "Jig", principalId: "p-agent" } } as Annotation)).not.toBe(state);
    expect(agentInboxMarkerState({ ...base, status: "resolved" } as Annotation)).not.toBe(state);
    expect(agentInboxMarkerState({ ...base, replies: [reply("Ada", "p-ada", 1)] } as Annotation)).not.toBe(state);
  });

  it("orders newest first, then by path and marker id", () => {
    const rows = partitionAgentInbox(
      [
        { docPath: "b.md", marker: marker({ id: "1", assignedTo: { name: "Jig", principalId: "p-agent" }, timestamp: at(5) }) },
        { docPath: "a.md", marker: marker({ id: "2", assignedTo: { name: "Jig", principalId: "p-agent" }, timestamp: at(5) }) },
        { docPath: "a.md", marker: marker({ id: "1", assignedTo: { name: "Jig", principalId: "p-agent" }, timestamp: at(5) }) },
        { docPath: "c.md", marker: marker({ id: "9", assignedTo: { name: "Jig", principalId: "p-agent" }, timestamp: at(1) }) },
      ],
      AGENT,
      { now: ASOF }
    );
    expect(rows.map((r) => `${r.docPath}#${r.marker.id}`)).toEqual(["c.md#9", "a.md#1", "a.md#2", "b.md#1"]);
  });
});
