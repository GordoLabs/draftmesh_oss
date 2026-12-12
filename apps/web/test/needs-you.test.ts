import { describe, expect, it } from "vitest";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";
import { docNeedsYou, needsYouItems } from "../src/workspaces/needs-you";
import { marker } from "./helpers";

const DOC = "plans/launch.md";
const ME: CurrentPrincipal = {
  principalId: "p-me",
  displayName: "Maya",
  email: null,
  principalKind: "user",
};

describe("one Needs-you predicate", () => {
  it("keeps only directly addressed reasons from the broader inbox", () => {
    const assigned = marker({
      id: "assigned",
      assignedTo: { name: "Maya", principalId: "p-me" },
    });
    const replied = marker({
      id: "replied",
      author: "Maya",
      principalId: "p-me",
      replies: [{ author: "Dana", principalId: "p-dana", text: "Following up", timestamp: "2026-10-04T12:00:00Z" }],
    });
    const unanswered = marker({ id: "unanswered", type: "question", author: "Dana" });

    expect(
      needsYouItems(
        [assigned, replied, unanswered].map((item) => ({ docPath: DOC, marker: item })),
        ME
      ).map((item) => item.marker.id)
    ).toEqual(["assigned"]);
  });

  it("uses the full approval context so a suggestion that risks my sign-off counts", () => {
    const approval = marker({
      id: "approval",
      type: "approval",
      author: "Maya",
      principalId: "p-me",
      status: "resolved",
      timestamp: "2026-10-04T10:00:00Z",
      payload: { decision: "approved", contentHash: "sha256:old" },
    });
    const suggestion = marker({
      id: "suggestion",
      type: "suggestion",
      author: "Dana",
      principalId: "p-dana",
      timestamp: "2026-10-04T11:00:00Z",
    });

    expect(docNeedsYou([suggestion, approval], DOC, ME).map((item) => item.marker.id)).toEqual([
      "suggestion",
    ]);
  });

  it("retains an addressed open orphan, excludes resolved mentions and name-only asks", () => {
    const orphan = marker({
      id: "orphan",
      orphaned: true,
      assignedTo: { name: "Maya", principalId: "p-me" },
    });
    const resolvedMention = marker({
      id: "resolved",
      status: "resolved",
      mentions: [{ name: "Maya", principalId: "p-me" }],
    });
    const nameOnlyAsk = marker({
      id: "name-only",
      type: "approval_request",
      assignedTo: { name: "Maya" },
      payload: { contentHash: "sha256:x" },
    });

    expect(
      docNeedsYou([orphan, resolvedMention, nameOnlyAsk], DOC, ME).map((item) => item.marker.id)
    ).toEqual(["orphan"]);
  });
});

// Issue #1167 D6: a workspace only the viewer can reach.
describe("solo workspaces (#1167 D6)", () => {
  const agentQuestion = marker({
    id: "agent-q",
    type: "question",
    author: "Gauge AI",
    principalId: "agent-gauge",
    principalKind: "agent",
  });
  const agentSuggestion = marker({
    id: "agent-s",
    type: "suggestion",
    author: "Gauge AI",
    principalId: "agent-gauge",
    principalKind: "agent",
    payload: { op: "replace" },
  });

  it("an agent's unaddressed question or suggestion counts as for-you only with solo", () => {
    const sources = [agentQuestion, agentSuggestion].map((m) => ({ docPath: DOC, marker: m }));
    expect(needsYouItems(sources, ME)).toEqual([]);
    expect(needsYouItems(sources, ME, { solo: false })).toEqual([]);
    const solo = needsYouItems(sources, ME, { solo: true });
    expect(solo.map((item) => [item.marker.id, item.reason]).sort()).toEqual([
      ["agent-q", "for-you"],
      ["agent-s", "for-you"],
    ]);
    expect(docNeedsYou([agentQuestion], DOC, ME, { solo: true }).map((i) => i.reason)).toEqual([
      "for-you",
    ]);
    expect(docNeedsYou([agentQuestion], DOC, ME)).toEqual([]);
  });
});
