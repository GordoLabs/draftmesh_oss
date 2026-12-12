// Pure-logic tests for WEB-012 handoff-prompt.ts.
// Node env (no DOM, no network). Tests:
//   1. isOwnMarker: principalId-first matching; author-string legacy fallback.
//   2. filterInScope: "mine" with matching/non-matching/null principal.
//   3. filterInScope: principalId beats name collision (IDENT-004).
//   4. filterInScope: legacy fallback when marker has no principalId.
//   5. filterInScope: "all_open" excludes resolved annotations.
//   6. buildHandoffPrompt: returns null for empty scope.
//   7. buildHandoffPrompt: "mine" scope — stable labelled format, all fields.
//   8. buildHandoffPrompt: "all_open" scope — author included, resolved excluded.
//   9. Verbatim special chars / markdown in comment text (no escaping).
//  10. Missing optional fields render gracefully (no "undefined").
//  11. Duplicate comments on same passage listed distinctly.
//  12. Orphaned-anchor comment included with its quote.
//  13. Replies included in "all_open"; omitted in "mine" when empty.
//  14. Many comments — all included, no truncation.

import { describe, expect, it } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";
import { isOwnMarker, filterInScope, buildHandoffPrompt } from "../src/workspaces/handoff-prompt";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeComment(over?: Partial<Annotation>): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "maya",
    status: "open",
    replies: [],
    payload: { text: "This needs more detail" },
    spliceByteOffset: 0,
    anchor: "the relevant passage",
    ...over,
  };
}

function makePrincipal(over?: Partial<CurrentPrincipal>): CurrentPrincipal {
  return {
    principalId: "p-maya-001",
    displayName: "maya",
    email: "maya@example.com",
    principalKind: "user",
    ...over,
  };
}

// ---------------------------------------------------------------------------
// isOwnMarker
// ---------------------------------------------------------------------------

describe("isOwnMarker — principalId-first", () => {
  it("matches when marker.principalId === principal.principalId", () => {
    const principal = makePrincipal({ principalId: "p-001" });
    const m = makeComment({ principalId: "p-001", author: "someone-else" });
    expect(isOwnMarker(m, principal)).toBe(true);
  });

  it("does NOT match when marker.principalId differs from principal.principalId", () => {
    const principal = makePrincipal({ principalId: "p-001" });
    const m = makeComment({ principalId: "p-999", author: "maya" });
    // author matches displayName but principalId mismatch takes priority
    expect(isOwnMarker(m, principal)).toBe(false);
  });

  it("matches a principalId that is one of the principal's aliases (#944 D3, #1104 P9)", () => {
    // A comment this device synced is stamped with the account's cloud id.
    const principal = makePrincipal({ principalId: "p-001", aliases: ["01CLOUDROW", "user_workos_maya"] });
    expect(isOwnMarker(makeComment({ principalId: "user_workos_maya" }), principal)).toBe(true);
    expect(isOwnMarker(makeComment({ principalId: "user_someone_else" }), principal)).toBe(false);
  });

  it("falls back to author-string when marker has no principalId", () => {
    const principal = makePrincipal({ principalId: "p-001", displayName: "maya" });
    const m = makeComment({ author: "maya" }); // no principalId
    expect(isOwnMarker(m, principal)).toBe(true);
  });

  it("falls back to author-string when marker principalId is empty string", () => {
    const principal = makePrincipal({ principalId: "p-001", displayName: "maya" });
    const m = makeComment({ principalId: "", author: "maya" });
    // empty principalId → treated as legacy, fall back to author-string
    expect(isOwnMarker(m, principal)).toBe(true);
  });

  it("returns false when legacy marker.author !== principal.displayName", () => {
    const principal = makePrincipal({ displayName: "maya" });
    const m = makeComment({ author: "alice" }); // no principalId
    expect(isOwnMarker(m, principal)).toBe(false);
  });

  it("returns false when legacy marker.author is null", () => {
    const principal = makePrincipal({ displayName: "maya" });
    const m = makeComment({ author: null }); // no principalId, no author
    expect(isOwnMarker(m, principal)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// filterInScope — mine (IDENT-004 principal-based)
// ---------------------------------------------------------------------------

describe("filterInScope — mine", () => {
  it("returns only open comments belonging to the principal (by principalId)", () => {
    const principal = makePrincipal({ principalId: "p-maya" });
    const mine = makeComment({ id: "c-1", principalId: "p-maya", status: "open" });
    const other = makeComment({ id: "c-2", principalId: "p-alice", status: "open" });
    const resolved = makeComment({ id: "c-3", principalId: "p-maya", status: "resolved" });
    const result = filterInScope([mine, other, resolved], "mine", principal);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe("c-1");
  });

  it("returns empty array when principal is null", () => {
    const m = makeComment({ author: "maya" });
    expect(filterInScope([m], "mine", null)).toHaveLength(0);
  });

  it("returns empty array when no comment matches the principal", () => {
    const principal = makePrincipal({ principalId: "p-maya", displayName: "maya" });
    const m = makeComment({ principalId: "p-alice", author: "alice" });
    expect(filterInScope([m], "mine", principal)).toHaveLength(0);
  });

  it("includes orphaned comments if they belong to the principal", () => {
    const principal = makePrincipal({ principalId: "p-maya" });
    const m = makeComment({ principalId: "p-maya", orphaned: true });
    const result = filterInScope([m], "mine", principal);
    expect(result).toHaveLength(1);
  });

  it("returns empty when principal exists but there are no matching open markers", () => {
    const principal = makePrincipal({ principalId: "p-maya" });
    const other = makeComment({ id: "c-1", principalId: "p-alice" });
    expect(filterInScope([other], "mine", principal)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// filterInScope — IDENT-004: principalId beats name collision
// ---------------------------------------------------------------------------

describe("filterInScope — principalId beats name collision", () => {
  it("two markers with same author string but different principalId: only own returns", () => {
    const principal = makePrincipal({ principalId: "p-maya-real" });
    // Both markers have author="maya" but only one has the correct principalId
    const ownMarker = makeComment({
      id: "c-own",
      author: "maya",
      principalId: "p-maya-real",
    });
    const collisionMarker = makeComment({
      id: "c-collision",
      author: "maya",                // same display name as principal
      principalId: "p-imposter",     // different principalId
    });
    const result = filterInScope([ownMarker, collisionMarker], "mine", principal);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe("c-own");
  });

  it("marker without principalId but matching displayName is included (legacy fallback)", () => {
    const principal = makePrincipal({ principalId: "p-maya", displayName: "maya" });
    const legacyOwn = makeComment({ id: "c-legacy", author: "maya" }); // no principalId
    const result = filterInScope([legacyOwn], "mine", principal);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe("c-legacy");
  });

  it("marker without principalId and non-matching author is excluded", () => {
    const principal = makePrincipal({ principalId: "p-maya", displayName: "maya" });
    const legacyOther = makeComment({ id: "c-other", author: "alice" }); // no principalId
    expect(filterInScope([legacyOther], "mine", principal)).toHaveLength(0);
  });

  it("marker without principalId AND without author is excluded", () => {
    const principal = makePrincipal({ principalId: "p-maya", displayName: "maya" });
    const noAuthor = makeComment({ author: null }); // neither principalId nor author
    expect(filterInScope([noAuthor], "mine", principal)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// filterInScope — all_open
// ---------------------------------------------------------------------------

describe("filterInScope — all_open", () => {
  it("returns all open comments regardless of author", () => {
    const a = makeComment({ id: "c-1", author: "maya", status: "open" });
    const b = makeComment({ id: "c-2", author: "alice", status: "open" });
    const c = makeComment({ id: "c-3", author: null, status: "open" });
    const result = filterInScope([a, b, c], "all_open", null);
    expect(result).toHaveLength(3);
  });

  it("excludes resolved comments", () => {
    const open = makeComment({ id: "c-1", status: "open" });
    const resolved = makeComment({ id: "c-2", status: "resolved" });
    const result = filterInScope([open, resolved], "all_open", null);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe("c-1");
  });

  it("returns empty array when all are resolved", () => {
    const m = makeComment({ status: "resolved" });
    expect(filterInScope([m], "all_open", null)).toHaveLength(0);
  });

  it("includes orphaned open comments", () => {
    const m = makeComment({ status: "open", orphaned: true });
    const result = filterInScope([m], "all_open", null);
    expect(result).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// buildHandoffPrompt — null for empty
// ---------------------------------------------------------------------------

describe("buildHandoffPrompt — empty scope returns null", () => {
  it("returns null when inScope is empty (mine)", () => {
    expect(buildHandoffPrompt([], "plan.md", "mine")).toBeNull();
  });

  it("returns null when inScope is empty (all_open)", () => {
    expect(buildHandoffPrompt([], "plan.md", "all_open")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// buildHandoffPrompt — format stability
// ---------------------------------------------------------------------------

describe("buildHandoffPrompt — format (mine scope)", () => {
  it("contains the document path in the header", () => {
    const m = makeComment({ anchor: "some text", payload: { text: "a note" } });
    const prompt = buildHandoffPrompt([m], "notes/plan.md", "mine");
    expect(prompt).not.toBeNull();
    expect(prompt).toContain("Document: notes/plan.md");
  });

  it("contains 'My comments' label for mine scope", () => {
    const m = makeComment();
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain("Scope: My comments");
  });

  it("contains 'All open comments' label for all_open scope", () => {
    const m = makeComment();
    const prompt = buildHandoffPrompt([m], "plan.md", "all_open");
    expect(prompt).toContain("Scope: All open comments");
  });

  it("contains the comment count", () => {
    const a = makeComment({ id: "c-1" });
    const b = makeComment({ id: "c-2" });
    const prompt = buildHandoffPrompt([a, b], "plan.md", "mine");
    expect(prompt).toContain("Comments: 2");
  });

  it("contains the anchor quote in the section header", () => {
    const m = makeComment({ anchor: "the relevant passage" });
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain("[the relevant passage]");
  });

  it("contains the note text", () => {
    const m = makeComment({ payload: { text: "This needs more detail" } });
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain("Note: This needs more detail");
  });

  it("does NOT include Author line in mine scope", () => {
    // "mine" scope omits author — it's implied to be the local user.
    const m = makeComment({ author: "maya" });
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).not.toContain("Author:");
  });

  it("ends with the action footer", () => {
    const m = makeComment();
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain("Please review each comment above and take the appropriate action.");
  });

  it("numbers comments sequentially starting at 1", () => {
    const a = makeComment({ id: "c-1" });
    const b = makeComment({ id: "c-2" });
    const prompt = buildHandoffPrompt([a, b], "plan.md", "mine");
    expect(prompt).toContain("## Comment 1:");
    expect(prompt).toContain("## Comment 2:");
  });
});

describe("buildHandoffPrompt — format (all_open scope)", () => {
  it("includes Author line when author is present", () => {
    const m = makeComment({ author: "alice" });
    const prompt = buildHandoffPrompt([m], "plan.md", "all_open");
    expect(prompt).toContain("Author: alice");
  });

  it("omits Author line when author is null", () => {
    const m = makeComment({ author: null });
    const prompt = buildHandoffPrompt([m], "plan.md", "all_open");
    // Must not render "Author: null" or "Author: undefined"
    expect(prompt).not.toMatch(/Author:\s*(null|undefined)/);
  });

  it("includes replies when present", () => {
    const m = makeComment({
      replies: [{ author: "alice", text: "This is a reply" }],
    });
    const prompt = buildHandoffPrompt([m], "plan.md", "all_open");
    expect(prompt).toContain("Replies:");
    expect(prompt).toContain("alice");
    expect(prompt).toContain("This is a reply");
  });

  it("omits Replies section when replies is empty", () => {
    const m = makeComment({ replies: [] });
    const prompt = buildHandoffPrompt([m], "plan.md", "all_open");
    expect(prompt).not.toContain("Replies:");
  });
});

// ---------------------------------------------------------------------------
// Verbatim special chars / markdown (no escaping)
// ---------------------------------------------------------------------------

describe("buildHandoffPrompt — verbatim text (no escaping)", () => {
  it("includes markdown syntax verbatim in note text", () => {
    const text = "**bold** and _italic_ and `code` and # heading";
    const m = makeComment({ payload: { text } });
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain(`Note: ${text}`);
  });

  it("includes special characters verbatim", () => {
    const text = "Line1\nLine2\tTabbed\r\nCRLF and <html> & \"quotes\" 'single'";
    const m = makeComment({ payload: { text } });
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain(text);
  });

  it("includes angle brackets and HTML verbatim in anchor", () => {
    const anchor = "<em>emphasis</em> & more";
    const m = makeComment({ anchor });
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain(anchor);
  });

  it("includes @ symbols verbatim (no @draftmesh expansion)", () => {
    const text = "@mention should be fine";
    const m = makeComment({ payload: { text } });
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain(text);
  });
});

// ---------------------------------------------------------------------------
// Missing optional fields — graceful rendering
// ---------------------------------------------------------------------------

describe("buildHandoffPrompt — missing optional fields", () => {
  it("renders '[no quoted passage]' when anchor is absent", () => {
    const m = makeComment({ anchor: undefined });
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain("[no quoted passage]");
    expect(prompt).not.toContain("undefined");
  });

  it("renders without author line when author is null in all_open", () => {
    const m = makeComment({ author: null });
    const prompt = buildHandoffPrompt([m], "plan.md", "all_open");
    expect(prompt).not.toContain("null");
    expect(prompt).not.toContain("undefined");
  });

  it("renders reply without author when reply.author is null", () => {
    const m = makeComment({
      replies: [{ author: null, text: "A reply without author" }],
    });
    const prompt = buildHandoffPrompt([m], "plan.md", "all_open");
    expect(prompt).toContain("A reply without author");
    expect(prompt).not.toContain("null");
    expect(prompt).not.toContain("undefined");
  });

  it("uses QuestionPayload.prompt field when type is question", () => {
    const m: Annotation = {
      ...makeComment(),
      type: "question",
      payload: { prompt: "What does this section mean?" },
    };
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain("What does this section mean?");
  });
});

// ---------------------------------------------------------------------------
// Duplicate comments on same passage — listed distinctly
// ---------------------------------------------------------------------------

describe("buildHandoffPrompt — duplicate comments", () => {
  it("lists two comments on the same passage as distinct numbered entries", () => {
    const a = makeComment({ id: "c-1", anchor: "same passage", payload: { text: "First note" } });
    const b = makeComment({ id: "c-2", anchor: "same passage", payload: { text: "Second note" } });
    const prompt = buildHandoffPrompt([a, b], "plan.md", "mine");
    expect(prompt).toContain("## Comment 1:");
    expect(prompt).toContain("## Comment 2:");
    expect(prompt).toContain("First note");
    expect(prompt).toContain("Second note");
  });
});

// ---------------------------------------------------------------------------
// Orphaned-anchor comment — included
// ---------------------------------------------------------------------------

describe("buildHandoffPrompt — orphaned annotation", () => {
  it("includes orphaned annotation with its quote", () => {
    const m = makeComment({
      anchor: "the orphaned passage",
      payload: { text: "A note on orphaned text" },
      orphaned: true,
    });
    const prompt = buildHandoffPrompt([m], "plan.md", "mine");
    expect(prompt).toContain("[the orphaned passage]");
    expect(prompt).toContain("A note on orphaned text");
  });
});

// ---------------------------------------------------------------------------
// Many comments — no silent truncation
// ---------------------------------------------------------------------------

describe("buildHandoffPrompt — many comments", () => {
  it("includes all 50 comments without truncation", () => {
    const markers = Array.from({ length: 50 }, (_, i) =>
      makeComment({
        id: `c-${i}`,
        payload: { text: `Note number ${i + 1}` },
      })
    );
    const prompt = buildHandoffPrompt(markers, "plan.md", "mine");
    expect(prompt).toContain("Comments: 50");
    for (let i = 1; i <= 50; i++) {
      expect(prompt).toContain(`Note number ${i}`);
    }
  });
});

// ---------------------------------------------------------------------------
// mine scope includes assignedTo/mentions (threaded-replies spec)
// ---------------------------------------------------------------------------

describe("mine scope includes assignedTo/mentions (threaded-replies spec)", () => {
  const principal = { principalId: "01ME", displayName: "Me", email: null, principalKind: "user" as const };

  it("matches assignedTo by principalId", () => {
    const m = makeComment({ id: "a", author: "Other", principalId: "01OTHER",
      assignedTo: { name: "Someone", principalId: "01ME" } });
    expect(filterInScope([m], "mine", principal)).toHaveLength(1);
  });

  it("matches envelope and reply mentions, name-only fallback by exact displayName", () => {
    const byMention = makeComment({ id: "b", author: "Other", principalId: "01OTHER",
      mentions: [{ name: "Me" }] });
    const byReplyMention = makeComment({ id: "c", author: "Other", principalId: "01OTHER",
      replies: [{ author: "X", text: "cc", mentions: [{ name: "Z", principalId: "01ME" }] }] });
    expect(filterInScope([byMention, byReplyMention], "mine", principal)).toHaveLength(2);
  });

  it("does not match refs pointing elsewhere; resolved markers stay excluded", () => {
    const other = makeComment({ id: "d", author: "Other", principalId: "01OTHER",
      assignedTo: { name: "Me", principalId: "01SOMEONE_ELSE" } }); // id mismatch wins over name
    const resolved = makeComment({ id: "e", author: "Other", principalId: "01OTHER",
      status: "resolved", assignedTo: { name: "X", principalId: "01ME" } });
    expect(filterInScope([other, resolved], "mine", principal)).toHaveLength(0);
  });

  it("does not match an ASSIGNMENT by name alone — nobody can answer it (#433)", () => {
    const nameOnly = makeComment({ id: "f", author: "Other", principalId: "01OTHER",
      assignedTo: { name: "Me" } });
    expect(filterInScope([nameOnly], "mine", principal)).toHaveLength(0);
  });
});
