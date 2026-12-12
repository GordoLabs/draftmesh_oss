// Issue #432: a marker-only write (comment, question, answer, sign-off request,
// suggestion accept/reject) and a restore are each an ordinary version whose
// diff says "Edited <path>". History and `read_history` must name the act.

import { describe, expect, it } from "vitest";
import { pushClaimsTrailer, serializeMarker } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";
import type { FileContent, VersionBackend, VersionEntry } from "@draftmesh/engine/version/backend";
import {
  approvalLabel,
  corroboratedSuggestionDecision,
  describeMarkerAct,
  describeMarkerChange,
  describeSuggestionDecision,
  markerOnlyChangeLabel,
  SUGGESTION_DECISION_WORDING_MAX,
} from "@draftmesh/engine/history/marker-change-label";
import {
  parseRestoreCommitMessage,
  parseSuggestionDecisionCommitMessage,
  restoreCommitMessage,
  suggestionDecisionCommitMessage,
} from "@draftmesh/engine/docs/decision-commit-messages";
import { approvalCommitMessage } from "@draftmesh/engine/docs/approval-commit-message";
import { loadVersionHistory } from "@draftmesh/engine/history/version-history";
import { contentHash } from "@draftmesh/engine/docs/content-hash";

const PATH = "specs/q3-onboarding-prd.md";
const PROSE = "# Q3 onboarding\n\nThe first paragraph.\n\nThe second paragraph.\n";

function marker(over: Partial<Annotation> & Pick<Annotation, "type" | "id" | "payload">): string {
  const a: Annotation = {
    author: "Dana",
    principalId: "p-dana",
    principalKind: "user",
    timestamp: "2026-09-24T10:00:00.000Z",
    status: "open",
    replies: [],
    spliceByteOffset: 0,
    ...over,
  };
  const ser = serializeMarker(a);
  if (!ser.ok) throw new Error(ser.error);
  return ser.marker;
}

/** PROSE with each marker on its own line after the first paragraph. */
function doc(...markers: string[]): string {
  const lines = markers.map((m) => `${m}\n`).join("");
  return `# Q3 onboarding\n\nThe first paragraph.\n${lines}\nThe second paragraph.\n`;
}

const comment = (over: Partial<Annotation> = {}) =>
  marker({ type: "comment", id: "c-1", payload: { text: "Looks thin" }, anchor: "first", ...over });
const question = (over: Partial<Annotation> = {}) =>
  marker({ type: "question", id: "q-1", payload: { prompt: "Which tier?" }, anchor: "first", ...over });
const ask = () =>
  marker({
    type: "approval_request",
    id: "r-1",
    payload: { contentHash: contentHash(PROSE), versionId: "abc" },
    assignedTo: { name: "Maya", principalId: "p-maya" },
  });
const suggestion = () =>
  marker({
    type: "suggestion",
    id: "s-1",
    author: "research-agent",
    principalId: "agent-1",
    principalKind: "agent",
    anchor: "first",
    payload: { op: "replace", replacement: "opening" },
  });

describe("markerOnlyChangeLabel", () => {
  it("the fixture's strip really is prose-preserving (sanity)", () => {
    expect(contentHash(doc(comment(), ask()))).toBe(contentHash(PROSE));
  });

  it("names a new comment, question, sign-off request and suggestion", () => {
    expect(markerOnlyChangeLabel(PATH, doc(), doc(comment()))).toBe(`Commented on ${PATH}`);
    expect(markerOnlyChangeLabel(PATH, doc(), doc(question()))).toBe(`Asked a question on ${PATH}`);
    expect(markerOnlyChangeLabel(PATH, doc(), doc(ask()))).toBe(`Requested sign-off on ${PATH}`);
    expect(markerOnlyChangeLabel(PATH, doc(), doc(suggestion()))).toBe(`Suggested an edit to ${PATH}`);
  });

  it("names an answer (reply + resolve on a question) and plain resolve / reply / reopen", () => {
    const answered = question({
      status: "resolved",
      replies: [{ author: "Maya", text: "Tier 2" }],
    });
    expect(markerOnlyChangeLabel(PATH, doc(question()), doc(answered))).toBe(`Answered a question on ${PATH}`);
    expect(markerOnlyChangeLabel(PATH, doc(comment()), doc(comment({ status: "resolved" })))).toBe(
      `Resolved a comment on ${PATH}`
    );
    expect(
      markerOnlyChangeLabel(PATH, doc(comment()), doc(comment({ replies: [{ author: "Raj", text: "Agreed" }] })))
    ).toBe(`Replied to a comment on ${PATH}`);
    expect(markerOnlyChangeLabel(PATH, doc(comment({ status: "resolved" })), doc(comment()))).toBe(
      `Reopened a comment on ${PATH}`
    );
    expect(markerOnlyChangeLabel(PATH, doc(comment()), doc())).toBe(`Removed a comment from ${PATH}`);
  });

  it("a sign-off decision outranks the request it closes", () => {
    const approval = marker({
      type: "approval",
      id: "a-1",
      author: "Maya",
      payload: { decision: "approved", contentHash: contentHash(PROSE) },
    });
    const closedAsk = ask().replace('"status":"open"', '"status":"resolved"');
    expect(markerOnlyChangeLabel(PATH, doc(ask()), doc(closedAsk, approval))).toBe(`Signed off on ${PATH}`);
  });

  it("a prose edit is never re-labelled, even when it also adds a marker", () => {
    const edited = doc(comment()).replace("second paragraph", "2nd paragraph");
    expect(markerOnlyChangeLabel(PATH, doc(), edited)).toBeNull();
    expect(markerOnlyChangeLabel(PATH, doc(), doc())).toBeNull();
  });
});

describe("describeMarkerChange — the daemon-stamped message comes first", () => {
  it("names an accepted agent suggestion and who it came from", () => {
    const before = doc(suggestion());
    const after = doc().replace("first", "opening");
    expect(
      describeMarkerChange({
        path: PATH,
        message: suggestionDecisionCommitMessage("accept", "s-1", "Maya"),
        before,
        after,
      })
    ).toBe(`Accepted a suggestion from research-agent (agent) on ${PATH}`);
  });

  it("names a rejected suggestion, and degrades to no author without the parent", () => {
    expect(
      describeMarkerChange({
        path: PATH,
        message: suggestionDecisionCommitMessage("reject", "s-1", "Maya"),
        before: null,
        after: doc(),
      })
    ).toBe(`Rejected a suggestion on ${PATH}`);
  });

  it("names a sign-off decision from its message alone", () => {
    expect(
      describeMarkerChange({
        path: PATH,
        message: approvalCommitMessage("changes_requested", PATH, "ab12cd34", "Raj"),
        before: null,
        after: null,
      })
    ).toBe(`Requested changes on ${PATH}`);
  });

  it("an ordinary save message falls through to the content rule", () => {
    expect(describeMarkerChange({ path: PATH, message: "auto: save", before: doc(), after: doc(comment()) })).toBe(
      `Commented on ${PATH}`
    );
  });
});

describe("decision commit messages round-trip", () => {
  it("a sync message with a claims trailer matches no client-controlled act pattern", () => {
    const trailer = pushClaimsTrailer({
      v: 1,
      paths: { [PATH]: { k: "agent", n: "Claude", act: { t: "accept", m: "s-1" } } },
    });
    expect(trailer).not.toBeNull();
    const message = `sync from device\n\n${trailer}`;
    expect(parseSuggestionDecisionCommitMessage(message)).toBeNull();
    expect(parseRestoreCommitMessage(message)).toBeNull();
    expect(approvalLabel(PATH, message)).toBeNull();
  });

  it("suggestion decisions", () => {
    expect(
      parseSuggestionDecisionCommitMessage(suggestionDecisionCommitMessage("accept", "c-123", "X by Y"))
    ).toEqual({ action: "accept", markerId: "c-123" });
    expect(parseSuggestionDecisionCommitMessage("reject suggestion s-1 by Bob")).toEqual({
      action: "reject",
      markerId: "s-1",
    });
    expect(parseSuggestionDecisionCommitMessage("auto: save")).toBeNull();
    expect(parseSuggestionDecisionCommitMessage(null)).toBeNull();
  });

  it("restores, including a path that contains the separator", () => {
    expect(parseRestoreCommitMessage(restoreCommitMessage("notes/a from b.md", "deadbeef"))).toEqual({
      path: "notes/a from b.md",
      versionId: "deadbeef",
    });
    expect(parseRestoreCommitMessage("auto: save")).toBeNull();
    expect(parseRestoreCommitMessage(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// loadVersionHistory end to end over a fake backend holding real bytes.
// ---------------------------------------------------------------------------

const NOW = new Date(2026, 8, 24, 12, 0, 0).getTime();

function historyBackend(versions: Array<{ id: string; message: string; author: string; content: string }>): VersionBackend {
  // Newest first, as `log` returns them.
  const entries: VersionEntry[] = versions.map((v) => ({
    id: v.id,
    message: v.message,
    createdAt: new Date(NOW).toISOString(),
    authorName: v.author,
  }));
  const contentOf = (ref: string): string | undefined => versions.find((v) => v.id === ref)?.content;
  return {
    async log(opts) {
      const start = opts?.cursor ? entries.findIndex((e) => e.id === opts.cursor) + 1 : 0;
      const limit = opts?.limit ?? entries.length;
      return { entries: entries.slice(start, start + limit), nextCursor: null };
    },
    async diff(a, b) {
      return contentOf(a) === contentOf(b) ? [] : [{ path: PATH, status: "modified" as const }];
    },
    async readFile(ref, path): Promise<FileContent | null> {
      return path === PATH ? (contentOf(ref) ?? null) : null;
    },
    async snapshot(ref): Promise<Record<string, FileContent>> {
      const c = contentOf(ref);
      return c === undefined ? {} : { [PATH]: c };
    },
    async commit() {
      return "x";
    },
    async head() {
      return entries[0]?.id ?? null;
    },
    async parentOf() {
      return null;
    },
  };
}

describe("loadVersionHistory names marker-only acts and restores (issue #432)", () => {
  const v1 = doc();
  const v2 = doc(ask());
  const v3 = doc(ask(), comment());
  const v4 = doc(ask(), comment()).replace("second paragraph", "2nd paragraph");
  const v5 = v1; // restored from v1

  const backend = historyBackend([
    { id: "v5", message: restoreCommitMessage(PATH, "v1"), author: "Maya", content: v5 },
    { id: "v4", message: "auto: save", author: "Raj", content: v4 },
    { id: "v3", message: "auto: save", author: "Elena", content: v3 },
    { id: "v2", message: "auto: save", author: "Dana", content: v2 },
    { id: "v1", message: "auto: save", author: "Dana", content: v1 },
  ]);

  it("labels each row by its act, on the path-filtered walk", async () => {
    const page = await loadVersionHistory(backend, { pageSize: 10, now: NOW, path: PATH });
    expect(page.items.map((i) => i.whatChanged)).toEqual([
      `Restored ${PATH} from v1`,
      `Edited ${PATH}`,
      `Commented on ${PATH}`,
      `Requested sign-off on ${PATH}`,
      "Saved version",
    ]);
  });

  it("labels the unfiltered walk the same way", async () => {
    const page = await loadVersionHistory(backend, { pageSize: 10, now: NOW });
    expect(page.items.map((i) => i.whatChanged)).toEqual([
      `Restored ${PATH} from v1`,
      `Edited ${PATH}`,
      `Commented on ${PATH}`,
      `Requested sign-off on ${PATH}`,
      "Saved version",
    ]);
  });

  it("a restore whose source cannot be numbered names no id", async () => {
    const lone = historyBackend([
      { id: "w2", message: restoreCommitMessage(PATH, "gone"), author: "Maya", content: v1 },
      { id: "w1", message: "auto: save", author: "Dana", content: v2 },
    ]);
    const page = await loadVersionHistory(lone, { pageSize: 10, now: NOW, path: PATH });
    expect(page.items[0]!.whatChanged).toBe(`Restored ${PATH} from an earlier version`);
  });

  it("an unreadable blob keeps the diff label rather than failing the page", async () => {
    const broken: VersionBackend = {
      ...backend,
      async readFile() {
        throw new Error("boom");
      },
    };
    const page = await loadVersionHistory(broken, { pageSize: 10, now: NOW, path: PATH });
    expect(page.items[2]!.whatChanged).toBe(`Edited ${PATH}`);
  });
});

describe("a restore commit that also carried another file (review of #432)", () => {
  // A local restore captures the whole working tree: a disk edit to another
  // document still inside the debounce window lands in the same commit. That
  // document's History row must not read as a restore of the first one.
  const OTHER = "notes/other.md";
  const files: Record<string, Record<string, string>> = {
    r2: { [PATH]: doc(), [OTHER]: "changed on disk\n" },
    r1: { [PATH]: doc(comment()), [OTHER]: "original\n" },
  };
  const entries: VersionEntry[] = [
    { id: "r2", message: restoreCommitMessage(PATH, "r1"), createdAt: new Date(NOW).toISOString(), authorName: "Maya" },
    { id: "r1", message: "auto: save", createdAt: new Date(NOW).toISOString(), authorName: "Dana" },
  ];
  const backend: VersionBackend = {
    ...historyBackend([]),
    async log(opts) {
      const start = opts?.cursor ? entries.findIndex((e) => e.id === opts.cursor) + 1 : 0;
      return { entries: entries.slice(start, start + (opts?.limit ?? entries.length)), nextCursor: null };
    },
    async diff(a, b) {
      const before = files[a] ?? {};
      const after = files[b] ?? {};
      return [PATH, OTHER]
        .filter((p) => before[p] !== after[p])
        .map((p) => ({ path: p, status: "modified" as const }));
    },
    async readFile(ref, path): Promise<FileContent | null> {
      return files[ref]?.[path] ?? null;
    },
    async snapshot(ref): Promise<Record<string, FileContent>> {
      return { ...(files[ref] ?? {}) };
    },
    async head() {
      return "r2";
    },
  };

  it("keeps the whole-commit diff label on either document's history", async () => {
    for (const path of [PATH, OTHER]) {
      const page = await loadVersionHistory(backend, { pageSize: 10, now: NOW, path });
      expect(page.items[0]!.whatChanged).toBe("Updated 2 files");
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #765 (spec §4.2): `describeMarkerAct` reports the stamp of the object
// the winning act ADDED — the added marker's own, or the newest added reply's,
// never a reply's parent — and no stamp for any other act.
// ---------------------------------------------------------------------------

describe("describeMarkerAct — the added object's stamp (issue #765)", () => {
  const act = (before: string | null, after: string | null, message: string | null = "auto: save") =>
    describeMarkerAct({ path: PATH, message, before, after });

  it("an added marker reports its own stamp, label unchanged", () => {
    expect(act(doc(), doc(comment()))).toEqual({
      label: `Commented on ${PATH}`,
      stamp: { author: "Dana", principalId: "p-dana", principalKind: "user" },
    });
    expect(act(doc(), doc(suggestion()))).toEqual({
      label: `Suggested an edit to ${PATH}`,
      stamp: { author: "research-agent", principalId: "agent-1", principalKind: "agent" },
    });
    expect(act(doc(), doc(question()))?.stamp?.author).toBe("Dana");
    expect(act(doc(), doc(ask()))?.label).toBe(`Requested sign-off on ${PATH}`);
    expect(act(doc(), doc(ask()))?.stamp).toEqual({ author: "Dana", principalId: "p-dana", principalKind: "user" });
  });

  it("an added marker with no author reports author null (and keeps a recorded id)", () => {
    const anon = comment({ author: null, principalId: "p_old", principalKind: undefined });
    expect(act(doc(), doc(anon))).toEqual({
      label: `Commented on ${PATH}`,
      stamp: { author: null, principalId: "p_old" },
    });
  });

  it("P1: a human reply to an agent suggestion reports the REPLY's stamp, never the parent's", () => {
    const parent = suggestion();
    const replied = marker({
      type: "suggestion",
      id: "s-1",
      author: "research-agent",
      principalId: "agent-1",
      principalKind: "agent",
      anchor: "first",
      payload: { op: "replace", replacement: "opening" },
      replies: [{ author: "Robin Lee", principalId: "p-robin", principalKind: "user", text: "Why?" }],
    });
    expect(act(doc(parent), doc(replied))).toEqual({
      label: `Replied to a suggestion on ${PATH}`,
      stamp: { author: "Robin Lee", principalId: "p-robin", principalKind: "user" },
    });
  });

  it("P2: a human answer to an agent question reports the answer's stamp", () => {
    const agentQ = question({ author: "Claude", principalId: "agent-claude", principalKind: "agent" });
    const answered = question({
      author: "Claude",
      principalId: "agent-claude",
      principalKind: "agent",
      status: "resolved",
      replies: [{ author: "Robin Lee", principalId: "p-robin", principalKind: "user", text: "Tier 2" }],
    });
    expect(act(doc(agentQ), doc(answered))).toEqual({
      label: `Answered a question on ${PATH}`,
      stamp: { author: "Robin Lee", principalId: "p-robin", principalKind: "user" },
    });
  });

  it("with several new replies, the NEWEST (last) reply's stamp is reported", () => {
    const before = comment({ replies: [{ author: "Raj", text: "first" }] });
    const after = comment({
      replies: [
        { author: "Raj", text: "first" },
        { author: "Maya", principalKind: "user", text: "second" },
        { author: "Claude", principalId: "agent-claude", principalKind: "agent", text: "third" },
      ],
    });
    expect(act(doc(before), doc(after))?.stamp).toEqual({
      author: "Claude",
      principalId: "agent-claude",
      principalKind: "agent",
    });
  });

  it("a reply-plus-resolve carries the reply's stamp; a bare resolve carries none", () => {
    const replyResolve = comment({
      status: "resolved",
      replies: [{ author: "Claude", principalKind: "agent", text: "Done." }],
    });
    expect(act(doc(comment()), doc(replyResolve))).toEqual({
      label: `Resolved a comment on ${PATH}`,
      stamp: { author: "Claude", principalKind: "agent" },
    });
    expect(act(doc(comment()), doc(comment({ status: "resolved" })))).toEqual({
      label: `Resolved a comment on ${PATH}`,
    });
  });

  it("reopen, update and removal carry no stamp", () => {
    expect(act(doc(comment({ status: "resolved" })), doc(comment()))).toEqual({
      label: `Reopened a comment on ${PATH}`,
    });
    expect(act(doc(comment()), doc(comment({ payload: { text: "Edited" } })))).toEqual({
      label: `Updated a comment on ${PATH}`,
    });
    expect(act(doc(comment()), doc())).toEqual({ label: `Removed a comment from ${PATH}` });
  });

  it("a sign-off (added approval) carries no stamp, even when it outranks a request it closes", () => {
    const approval = marker({
      type: "approval",
      id: "a-1",
      author: "Maya",
      payload: { decision: "approved", contentHash: contentHash(PROSE) },
    });
    const closedAsk = ask().replace('"status":"open"', '"status":"resolved"');
    expect(act(doc(ask()), doc(closedAsk, approval))).toEqual({ label: `Signed off on ${PATH}` });
  });

  it("the stamp is the WINNING act's: an added comment outranks a reply elsewhere", () => {
    const before = doc(question({ author: "Maya" }));
    const after = doc(
      question({ author: "Maya", replies: [{ author: "Raj", principalKind: "user", text: "Hm" }] }),
      comment({ id: "c-2", author: "Claude", principalId: "agent-claude", principalKind: "agent" })
    );
    // Comment (rank 5) beats a reply (rank 7); its stamp rides with it.
    expect(act(before, after)).toEqual({
      label: `Commented on ${PATH}`,
      stamp: { author: "Claude", principalId: "agent-claude", principalKind: "agent" },
    });
  });

  it("decisions and sign-offs named by their commit message carry no stamp", () => {
    expect(
      act(doc(suggestion()), doc().replace("first", "opening"), suggestionDecisionCommitMessage("accept", "s-1", "Maya"))
    ).toEqual({ label: `Accepted a suggestion from research-agent (agent) on ${PATH}` });
    expect(act(null, null, approvalCommitMessage("approved", PATH, "ab12cd34", "Raj"))).toEqual({
      label: `Signed off on ${PATH}`,
    });
  });

  it("a prose edit or an unreadable side is null, exactly as describeMarkerChange", () => {
    const edited = doc(comment()).replace("second paragraph", "2nd paragraph");
    expect(act(doc(), edited)).toBeNull();
    expect(act(null, doc(comment()))).toBeNull();
    expect(describeMarkerChange({ path: PATH, message: null, before: doc(), after: edited })).toBeNull();
  });

  it("describeMarkerChange and markerOnlyChangeLabel still return the bare label", () => {
    expect(describeMarkerChange({ path: PATH, message: null, before: doc(), after: doc(comment()) })).toBe(
      `Commented on ${PATH}`
    );
    expect(markerOnlyChangeLabel(PATH, doc(), doc(suggestion()))).toBe(`Suggested an edit to ${PATH}`);
  });
});

// ---------------------------------------------------------------------------
// #1188: replies are no longer append-only. A reply on a resolved question is
// inserted before the answer, and an author may edit or withdraw their own.
// ---------------------------------------------------------------------------

describe("describeMarkerAct — edited, withdrawn and inserted replies (issue #1188)", () => {
  const act = (before: string, after: string) => describeMarkerAct({ path: PATH, message: "auto: save", before, after });
  const raj = { id: "r-RAJ", author: "Raj", principalId: "p-raj", principalKind: "user" as const, text: "Tier 2." };
  const maya = { id: "r-MAYA", author: "Maya", principalId: "p-maya", principalKind: "user" as const, text: "Thanks!" };

  it("an edited reply is named, with the edited reply's stamp", () => {
    const before = comment({ replies: [raj, maya] });
    const after = comment({ replies: [raj, { ...maya, text: "Thanks, Raj!" }] });
    expect(act(doc(before), doc(after))).toEqual({
      label: `Edited a reply on a comment on ${PATH}`,
      stamp: { author: "Maya", principalId: "p-maya", principalKind: "user" },
    });
  });

  it("a legacy id-less reply reworded by a whole save keeps the Updated label", () => {
    const before = comment({ replies: [{ author: "Raj", text: "old" }] });
    const after = comment({ replies: [{ author: "Raj", text: "new" }] });
    expect(act(doc(before), doc(after))).toEqual({ label: `Updated a comment on ${PATH}` });
  });

  it("a withdrawn reply is named, with no stamp", () => {
    const before = comment({ replies: [raj, maya] });
    const after = comment({ replies: [raj] });
    expect(act(doc(before), doc(after))).toEqual({ label: `Withdrew a reply on a comment on ${PATH}` });
  });

  it("withdrawing a resolved question's answer is a withdraw, not a reopen", () => {
    const before = question({ status: "resolved", replies: [maya, raj] });
    const after = question({ status: "open", replies: [maya] });
    expect(act(doc(before), doc(after))).toEqual({ label: `Withdrew a reply on a question on ${PATH}` });
  });

  it("a reply inserted before the answer is stamped with the INSERTED reply's author", () => {
    const before = question({ status: "resolved", replies: [raj] });
    const after = question({ status: "resolved", replies: [maya, raj] });
    expect(act(doc(before), doc(after))).toEqual({
      label: `Replied to a question on ${PATH}`,
      stamp: { author: "Maya", principalId: "p-maya", principalKind: "user" },
    });
    // The same with a legacy, id-less answer that the insertion moved down.
    const legacyAnswer = { author: "Raj", principalId: "p-raj", text: "Tier 2." };
    expect(
      act(
        doc(question({ status: "resolved", replies: [legacyAnswer] })),
        doc(question({ status: "resolved", replies: [maya, legacyAnswer] }))
      )?.stamp
    ).toEqual({ author: "Maya", principalId: "p-maya", principalKind: "user" });
  });
});

// ---------------------------------------------------------------------------
// #1171: a reject reason rides the decision commit message; History reports
// the decided wording beside it.
// ---------------------------------------------------------------------------

describe("reject reason trailer (#1171)", () => {
  it("round-trips a reject reason, JSON-encoded on one trailing line", () => {
    const message = suggestionDecisionCommitMessage("reject", "s-1", "Maya", "Out of scope\nfor v1 \"really\"");
    expect(message).toBe(
      'reject suggestion s-1 by Maya\n\nDraftMesh-Reject-Reason: "Out of scope\\nfor v1 \\"really\\""'
    );
    expect(parseSuggestionDecisionCommitMessage(message)).toEqual({
      action: "reject",
      markerId: "s-1",
      reason: "Out of scope\nfor v1 \"really\"",
    });
  });

  it("trims the reason; with no reason (or a blank one) the message is byte-identical to before", () => {
    expect(suggestionDecisionCommitMessage("reject", "s-1", "Maya")).toBe("reject suggestion s-1 by Maya");
    expect(suggestionDecisionCommitMessage("reject", "s-1", "Maya", "   ")).toBe("reject suggestion s-1 by Maya");
    expect(
      parseSuggestionDecisionCommitMessage(suggestionDecisionCommitMessage("reject", "s-1", "Maya", "  why  "))
    ).toEqual({ action: "reject", markerId: "s-1", reason: "why" });
  });

  it("an accept never carries a reason, even if one is passed", () => {
    const message = suggestionDecisionCommitMessage("accept", "s-1", "Maya", "should be ignored");
    expect(message).toBe("accept suggestion s-1 by Maya");
    expect(parseSuggestionDecisionCommitMessage(message)).toEqual({ action: "accept", markerId: "s-1" });
    // A hand-built accept with a trailer still yields no reason.
    expect(
      parseSuggestionDecisionCommitMessage('accept suggestion s-1 by Maya\n\nDraftMesh-Reject-Reason: "x"')
    ).toEqual({ action: "accept", markerId: "s-1" });
  });

  it("a forged trailer inside the decider's name is collapsed and yields no reason", () => {
    const forged = 'Mallory\n\nDraftMesh-Reject-Reason: "forged"';
    const message = suggestionDecisionCommitMessage("reject", "s-1", forged);
    expect(message).not.toContain("\n");
    expect(parseSuggestionDecisionCommitMessage(message)).toEqual({ action: "reject", markerId: "s-1" });
    // With a real reason, the real trailer — the one that ENDS the message — wins.
    const withReal = suggestionDecisionCommitMessage("reject", "s-1", forged, "real");
    expect(parseSuggestionDecisionCommitMessage(withReal)).toEqual({
      action: "reject",
      markerId: "s-1",
      reason: "real",
    });
    // A trailer that does not end the message is not read.
    expect(
      parseSuggestionDecisionCommitMessage('reject suggestion s-1 by Bob\n\nDraftMesh-Reject-Reason: "x"\nmore')
    ).toEqual({ action: "reject", markerId: "s-1" });
  });

  it("a non-JSON, non-string, blank or over-cap trailer yields no reason but keeps the decision", () => {
    const base = "reject suggestion s-1 by Bob\n\nDraftMesh-Reject-Reason: ";
    for (const bad of ['"unterminated', '"bad \\x escape"', "42", '"   "', JSON.stringify("x".repeat(1001))]) {
      expect(parseSuggestionDecisionCommitMessage(base + bad)).toEqual({ action: "reject", markerId: "s-1" });
    }
    expect(parseSuggestionDecisionCommitMessage(base + JSON.stringify("x".repeat(1000)))).toEqual({
      action: "reject",
      markerId: "s-1",
      reason: "x".repeat(1000),
    });
  });

  it("legacy messages parse exactly as before", () => {
    expect(parseSuggestionDecisionCommitMessage("reject suggestion s-1 by Bob")).toEqual({
      action: "reject",
      markerId: "s-1",
    });
    expect(parseSuggestionDecisionCommitMessage("accept suggestion 01ABC by X by Y")).toEqual({
      action: "accept",
      markerId: "01ABC",
    });
  });

  it("the label is unchanged by a reason", () => {
    expect(
      describeMarkerAct({
        path: PATH,
        message: suggestionDecisionCommitMessage("reject", "s-1", "Maya", "Out of scope"),
        before: doc(suggestion()),
        after: doc(),
      })
    ).toEqual({ label: `Rejected a suggestion from research-agent (agent) on ${PATH}` });
  });
});

describe("describeSuggestionDecision (#1171)", () => {
  const sug = (over: Partial<Annotation> = {}) =>
    marker({
      type: "suggestion",
      id: "s-1",
      author: "research-agent",
      principalId: "agent-1",
      principalKind: "agent",
      anchor: "first",
      payload: { op: "replace", replacement: "opening", text: "Tighter" },
      ...over,
    });

  it("null for a message that is not a suggestion decision", () => {
    expect(describeSuggestionDecision("auto: save", doc(sug()))).toBeNull();
    expect(describeSuggestionDecision(null, doc(sug()))).toBeNull();
  });

  it("a replace reject reports reason, wording, note and author", () => {
    const message = suggestionDecisionCommitMessage("reject", "s-1", "Maya", "Out of scope for v1");
    expect(describeSuggestionDecision(message, doc(sug()))).toEqual({
      action: "reject",
      markerId: "s-1",
      reason: "Out of scope for v1",
      suggestion: {
        op: "replace",
        quote: "first",
        replacement: "opening",
        note: "Tighter",
        author: "research-agent",
        principalId: "agent-1",
        principalKind: "agent",
      },
    });
  });

  it("an insert keeps its replacement; a delete drops any replacement", () => {
    const message = suggestionDecisionCommitMessage("reject", "s-1", "Maya");
    expect(
      describeSuggestionDecision(message, doc(sug({ payload: { op: "insert", replacement: " more" } })))
    ).toEqual({
      action: "reject",
      markerId: "s-1",
      suggestion: {
        op: "insert",
        quote: "first",
        replacement: " more",
        author: "research-agent",
        principalId: "agent-1",
        principalKind: "agent",
      },
    });
    expect(
      describeSuggestionDecision(message, doc(sug({ author: "Dana", principalId: "p-dana", principalKind: "user", payload: { op: "delete", replacement: "ignored" } })))
    ).toEqual({
      action: "reject",
      markerId: "s-1",
      suggestion: { op: "delete", quote: "first", author: "Dana", principalId: "p-dana", principalKind: "user" },
    });
  });

  it("an accept carries the wording and no reason", () => {
    const out = describeSuggestionDecision(suggestionDecisionCommitMessage("accept", "s-1", "Maya"), doc(sug()));
    expect(out?.action).toBe("accept");
    expect(out).not.toHaveProperty("reason");
    expect(out?.suggestion?.replacement).toBe("opening");
  });

  it("caps quote, replacement and note at 1000 characters and marks truncation", () => {
    const long = "y".repeat(SUGGESTION_DECISION_WORDING_MAX + 50);
    const before = `# T\n\n${long}\n${sug({ anchor: long, payload: { op: "replace", replacement: long, text: long } })}\n`;
    const out = describeSuggestionDecision(suggestionDecisionCommitMessage("reject", "s-1", "Maya"), before);
    expect(out?.suggestion?.quote.length).toBe(SUGGESTION_DECISION_WORDING_MAX);
    expect(out?.suggestion?.replacement?.length).toBe(SUGGESTION_DECISION_WORDING_MAX);
    expect(out?.suggestion?.note?.length).toBe(SUGGESTION_DECISION_WORDING_MAX);
    expect(out?.suggestion?.truncated).toBe(true);
    // Within the cap: no truncated key.
    const short = describeSuggestionDecision(suggestionDecisionCommitMessage("reject", "s-1", "Maya"), doc(sug()));
    expect(short?.suggestion).not.toHaveProperty("truncated");
  });

  it("never splits a surrogate pair at the cap", () => {
    const quote = "a".repeat(SUGGESTION_DECISION_WORDING_MAX - 1) + "😀tail";
    const before = `# T\n\n${quote}\n${sug({ anchor: quote, payload: { op: "delete" } })}\n`;
    const out = describeSuggestionDecision(suggestionDecisionCommitMessage("reject", "s-1", "Maya"), before);
    expect(out?.suggestion?.quote).toBe("a".repeat(SUGGESTION_DECISION_WORDING_MAX - 1));
    expect(out?.suggestion?.truncated).toBe(true);
  });

  it("omits suggestion when before is null, the marker is missing, or it is not a suggestion", () => {
    const message = suggestionDecisionCommitMessage("reject", "s-1", "Maya", "why");
    expect(describeSuggestionDecision(message, null)).toEqual({ action: "reject", markerId: "s-1", reason: "why" });
    expect(describeSuggestionDecision(message, doc())).toEqual({ action: "reject", markerId: "s-1", reason: "why" });
    expect(describeSuggestionDecision(message, doc(comment({ id: "s-1" })))).toEqual({
      action: "reject",
      markerId: "s-1",
      reason: "why",
    });
  });

  it("the corroborated variant carries the wording and never a reason", () => {
    expect(corroboratedSuggestionDecision({ action: "reject", markerId: "s-1" }, doc(sug()))).toEqual({
      action: "reject",
      markerId: "s-1",
      suggestion: {
        op: "replace",
        quote: "first",
        replacement: "opening",
        note: "Tighter",
        author: "research-agent",
        principalId: "agent-1",
        principalKind: "agent",
      },
    });
    expect(corroboratedSuggestionDecision({ action: "accept", markerId: "s-9" }, doc(sug()))).toEqual({
      action: "accept",
      markerId: "s-9",
    });
  });
});
