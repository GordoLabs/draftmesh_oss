// Epic #406 Phase 0+1: the Comments panel's filters and counts.
//
// The property under test throughout is that a COUNT and the LIST it sits over
// are derived from the same predicate — the phase exists because they were not.
import { describe, expect, it } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { marker } from "./helpers";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";
import {
  filterThreads,
  isOpenThread,
  isThreadMarker,
  openThreadCount,
  splitResolved,
  threadCounts,
  threadIsMine,
  threadNeedsMe,
} from "../src/ui/comments-filters";

const DOC = "plan.md";

const ME: CurrentPrincipal = {
  principalId: "p-me",
  displayName: "Maya",
  email: null,
  principalKind: "user",
};

/** A comment someone else wrote, addressed to nobody — the common case, and
 *  the one that must NOT be "needs you". */
const foreign = marker({ id: "m-foreign", author: "Dana", principalId: "p-dana" });
/** Addressed to me by name and id. */
const assignedToMe = marker({
  id: "m-assigned",
  author: "Dana",
  principalId: "p-dana",
  assignedTo: { name: "Maya", principalId: "p-me" },
});
/** Mine, by stamp. */
const mineStamped = marker({ id: "m-mine", author: "Maya", principalId: "p-me" });
/** Mine, by name only — a legacy or hand-authored marker with no stamp. */
const mineByName = marker({ id: "m-mine-legacy", author: "Maya" });
/** An open question nobody was assigned: the partition's `unanswered` arm. */
const openQuestion = marker({
  id: "m-q",
  type: "question",
  author: "Dana",
  principalId: "p-dana",
  payload: { text: "Which host?" },
});
const resolvedComment = marker({
  id: "m-resolved",
  author: "Dana",
  principalId: "p-dana",
  status: "resolved",
});
const openAsk = marker({
  id: "m-ask",
  type: "approval_request",
  author: "Dana",
  principalId: "p-dana",
  assignedTo: { name: "Maya", principalId: "p-me" },
  payload: { contentHash: "sha256:x" },
});
const decision = marker({
  id: "m-approval",
  type: "approval",
  author: "Maya",
  principalId: "p-me",
  payload: { decision: "approved", contentHash: "sha256:x" },
});

describe("isThreadMarker / isOpenThread", () => {
  it("counts the four conversation types and neither sign-off type", () => {
    for (const type of ["comment", "question", "answer", "suggestion"] as const) {
      expect(isThreadMarker(marker({ type }))).toBe(true);
    }
    expect(isThreadMarker(decision)).toBe(false);
    expect(isThreadMarker(openAsk)).toBe(false);
  });

  it("excludes resolved threads and orphaned non-suggestions, keeps orphaned suggestions", () => {
    expect(isOpenThread(resolvedComment)).toBe(false);
    expect(isOpenThread(marker({ orphaned: true }))).toBe(false);
    expect(isOpenThread(marker({ type: "suggestion", orphaned: true }))).toBe(true);
    expect(isOpenThread(foreign)).toBe(true);
  });
});

describe("filterThreads", () => {
  const markers: Annotation[] = [
    foreign,
    assignedToMe,
    mineStamped,
    openQuestion,
    resolvedComment,
    openAsk,
    decision,
  ];

  it("'open' and 'all' are every open thread, in input order", () => {
    const open = filterThreads(markers, "open", ME, DOC).map((m) => m.id);
    expect(open).toEqual(["m-foreign", "m-assigned", "m-mine", "m-q"]);
    expect(filterThreads(markers, "all", ME, DOC).map((m) => m.id)).toEqual(open);
  });

  it("'needs' is the ones waiting on me", () => {
    // The unassigned question remains under Open, but is not work addressed
    // specifically to this reader.
    expect(filterThreads(markers, "needs", ME, DOC).map((m) => m.id)).toEqual([
      "m-assigned",
    ]);
  });

  it("'mine' is what I wrote, 'questions' is the question type", () => {
    expect(filterThreads(markers, "mine", ME, DOC).map((m) => m.id)).toEqual(["m-mine"]);
    expect(filterThreads(markers, "questions", ME, DOC).map((m) => m.id)).toEqual(["m-q"]);
  });

  it("never returns a sign-off marker under any filter", () => {
    for (const f of ["needs", "open", "mine", "questions", "all"] as const) {
      const ids = filterThreads([openAsk, decision], f, ME, DOC).map((m) => m.id);
      expect(ids).toEqual([]);
    }
  });

  it("agrees with splitResolved about what 'open' means", () => {
    expect(filterThreads(markers, "open", ME, DOC)).toEqual(splitResolved(markers).open);
  });
});

describe("splitResolved", () => {
  it("puts an orphaned comment in NEITHER bucket — not live, and nobody resolved it", () => {
    const orphan = marker({ id: "m-orphan", orphaned: true });
    const { open, resolved } = splitResolved([foreign, orphan, resolvedComment, decision]);
    expect(open.map((m) => m.id)).toEqual(["m-foreign"]);
    expect(resolved.map((m) => m.id)).toEqual(["m-resolved"]);
  });
});

describe("threadIsMine", () => {
  it("matches by stamp, including an alias the host also knows me by", () => {
    expect(threadIsMine(mineStamped, ME)).toBe(true);
    expect(threadIsMine(foreign, ME)).toBe(false);
    const withAlias: CurrentPrincipal = { ...ME, aliases: ["p-row-7"] };
    expect(threadIsMine(marker({ principalId: "p-row-7", author: "M" }), withAlias)).toBe(true);
  });

  it("falls back to the author name ONLY when the marker carries no stamp", () => {
    expect(threadIsMine(mineByName, ME)).toBe(true);
    // Same display name, someone else's stamp: a name match must never claim
    // another person's marker.
    expect(threadIsMine(marker({ author: "Maya", principalId: "p-dana" }), ME)).toBe(false);
  });

  it("claims nothing with no identity loaded", () => {
    expect(threadIsMine(mineStamped, null)).toBe(false);
    expect(threadNeedsMe(assignedToMe, null, DOC)).toBe(false);
  });
});

describe("threadNeedsMe", () => {
  it("is true for a sign-off ask addressed to me, which no thread filter shows", () => {
    expect(threadNeedsMe(openAsk, ME, DOC)).toBe(true);
    expect(filterThreads([openAsk], "needs", ME, DOC)).toEqual([]);
  });

  it("is false for a comment addressed to nobody in particular", () => {
    expect(threadNeedsMe(foreign, ME, DOC)).toBe(false);
  });

  it("is false for a comment assigned to my NAME only — nobody can answer that ask (#433)", () => {
    // A name-only assignee is refused by the addressee close-right, so "needs
    // you" would be offering Maya a thread she cannot close as its addressee.
    const byName = marker({ id: "m-byname", author: "Dana", assignedTo: { name: "Maya" } });
    expect(threadNeedsMe(byName, ME, DOC)).toBe(false);
  });

  it("uses full-document approval context for suggestions and retains open orphans", () => {
    const approval = marker({
      id: "my-approval",
      type: "approval",
      author: "Maya",
      principalId: "p-me",
      status: "resolved",
      timestamp: "2026-10-04T09:00:00Z",
      payload: { decision: "approved", contentHash: "sha256:x" },
    });
    const suggestion = marker({
      id: "suggestion",
      type: "suggestion",
      author: "Dana",
      principalId: "p-dana",
      timestamp: "2026-10-04T10:00:00Z",
    });
    const orphan = marker({
      id: "orphan",
      orphaned: true,
      assignedTo: { name: "Maya", principalId: "p-me" },
    });
    const all = [suggestion, orphan, approval];

    expect(filterThreads([suggestion, orphan], "needs", ME, DOC, all).map((m) => m.id)).toEqual([
      "suggestion",
      "orphan",
    ]);
    expect(threadCounts([suggestion, orphan], ME, DOC, all).needs).toBe(2);
  });
});

describe("threadCounts / openThreadCount", () => {
  const markers: Annotation[] = [
    foreign,
    assignedToMe,
    mineStamped,
    mineByName,
    openQuestion,
    resolvedComment,
    marker({ id: "m-resolved-q", type: "question", status: "resolved", author: "Dana" }),
    openAsk,
    decision,
  ];

  it("excludes resolved threads from every count and reports them separately", () => {
    expect(threadCounts(markers, ME, DOC)).toEqual({
      needs: 1, // assigned-to-me; the unanswered question is ambient
      open: 5,
      mine: 2, // stamped + the legacy name-only one
      questions: 1, // the resolved question is not counted
      resolved: 2,
    });
  });

  it("gives the header ONE number: open threads plus open sign-off asks", () => {
    expect(openThreadCount(markers)).toBe(6);
    // A resolved ask and a decision record are not live business.
    const answered = marker({
      id: "m-ask-2",
      type: "approval_request",
      author: "Dana",
      status: "resolved",
      payload: { contentHash: "sha256:x" },
    });
    expect(openThreadCount([answered, decision])).toBe(0);
  });

  it("counts nothing as 'needs' or 'mine' with no identity", () => {
    const counts = threadCounts(markers, null, DOC);
    expect(counts.needs).toBe(0);
    expect(counts.mine).toBe(0);
    expect(counts.open).toBe(5);
  });
});

// Issue #1167 D6: the document panel's Needs you passes the same solo flag
// every other needs-you site does, so its count agrees with Home's.
describe("threadCounts / filterThreads with solo (#1167 D6)", () => {
  const agentQuestion = marker({
    id: "m-agent-q",
    type: "question",
    author: "Gauge AI",
    principalId: "agent-gauge",
    principalKind: "agent",
  });

  it("counts an agent's unaddressed question under needs only when solo", () => {
    expect(threadCounts([agentQuestion], ME, DOC).needs).toBe(0);
    expect(threadCounts([agentQuestion], ME, DOC, [agentQuestion], { solo: true }).needs).toBe(1);
    expect(
      filterThreads([agentQuestion], "needs", ME, DOC, [agentQuestion], { solo: true }).map((m) => m.id)
    ).toEqual(["m-agent-q"]);
    expect(threadNeedsMe(agentQuestion, ME, DOC, [agentQuestion], { solo: true })).toBe(true);
    expect(threadNeedsMe(agentQuestion, ME, DOC)).toBe(false);
  });
});
