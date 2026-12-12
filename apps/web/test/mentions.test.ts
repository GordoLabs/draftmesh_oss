// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  dedupePrincipalRefs,
  deriveParticipants,
  findActiveMentionToken,
  extractMentionRefs,
  resolveTypedRef,
  unlinkedMentionRefs,
  suggestMentionFix,
  replaceMentionToken,
} from "../src/workspaces/mentions";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";

function ann(partial: Partial<Annotation>): Annotation {
  return {
    type: "comment", id: "c-1", author: null, status: "open",
    replies: [], payload: { text: "x" }, spliceByteOffset: 0,
    ...partial,
  };
}

describe("deriveParticipants", () => {
  it("collects self, marker/reply authors, mentions, and assignees, deduped principalId-first", () => {
    const self = { principalId: "01ME", displayName: "Me", email: null, principalKind: "user" as const };
    const markers = [
      ann({ id: "a", author: "Maya", principalId: "01H", principalKind: "user" }),
      ann({ id: "b", author: "Maya", principalId: "01H" }), // dup by principalId
      ann({ id: "c", assignedTo: { name: "review-bot", principalId: "01HBOT", principalKind: "agent" } }),
      ann({ id: "d", mentions: [{ name: "Dana" }], replies: [{ author: "Aria", text: "hi", mentions: [{ name: "dana" }] }] }),
    ];
    const names = deriveParticipants(markers, self).map((p) => p.name);
    expect(names).toEqual(["Aria", "Dana", "Maya", "Me", "review-bot"]); // sorted; "dana" deduped case-insensitively
  });

  it("handles null self and empty markers", () => {
    expect(deriveParticipants([], null)).toEqual([]);
  });

  it("skips group mention refs — a group is not a principal and must not reach the Assign picker", () => {
    const markers = [ann({ id: "g", mentions: [{ name: "Design Team", groupId: "grp-1" }, { name: "Dana" }] })];
    expect(deriveParticipants(markers, null)).toEqual([{ name: "Dana" }]);
  });
});

describe("findActiveMentionToken", () => {
  it("finds @token containing the caret", () => {
    expect(findActiveMentionToken("hi @Ma", 6)).toEqual({ start: 3, query: "Ma" });
    expect(findActiveMentionToken("@", 1)).toEqual({ start: 0, query: "" });
  });
  it("returns null when no active token", () => {
    expect(findActiveMentionToken("hi Ma", 5)).toBeNull();
    expect(findActiveMentionToken("hi @Maya done", 13)).toBeNull(); // whitespace after token
    expect(findActiveMentionToken("a@b", 3)).toBeNull();            // @ not at word start
  });
});

describe("extractMentionRefs — stored name-only fallbacks (#1289)", () => {
  const danaWhitfield: PrincipalRef = { name: "Dana Whitfield" };
  it("keeps a stored multi-word name whole rather than shrinking it to a listed first word", () => {
    const listed: PrincipalRef[] = [{ name: "Dana", principalId: "01D" }, { name: "Dana Smith", principalId: "01DS" }];
    expect(extractMentionRefs("@Dana Whitfield can you check?", listed, [], [danaWhitfield])).toEqual([danaWhitfield]);
  });
  it("a listed person wins over a stored token that only adds punctuation", () => {
    const claude: PrincipalRef = { name: "Claude", principalId: "agent-1", principalKind: "agent" };
    expect(extractMentionRefs("@Claude, please review", [claude], [], [{ name: "Claude," }])).toEqual([claude]);
  });
  it("with nothing listed, the stored ref is used as it was", () => {
    expect(extractMentionRefs("@Dana Whitfield hi", [], [], [danaWhitfield])).toEqual([danaWhitfield]);
  });
});

describe("extractMentionRefs", () => {
  const participants: PrincipalRef[] = [
    { name: "Maya", principalId: "01H", principalKind: "user" },
    { name: "Sasha Harper", principalId: "01SG" },
  ];
  it("matches multi-word participant names longest-first", () => {
    expect(extractMentionRefs("cc @Sasha Harper please", participants))
      .toEqual([{ name: "Sasha Harper", principalId: "01SG" }]);
  });
  it("matches case-insensitively and dedupes", () => {
    expect(extractMentionRefs("@maya and @Maya", participants))
      .toEqual([{ name: "Maya", principalId: "01H", principalKind: "user" }]);
  });
  it("free-typed @name becomes a name-only ref", () => {
    expect(extractMentionRefs("ping @unknown-bot now", participants))
      .toEqual([{ name: "unknown-bot" }]);
  });
  it("ignores mid-word @ and bare @", () => {
    expect(extractMentionRefs("a@b and @ alone", participants)).toEqual([]);
  });
  it("requires a word boundary after a matched name", () => {
    expect(extractMentionRefs("@Mayan ruins", participants)).toEqual([{ name: "Mayan" }]);
  });
  it("treats a hyphen as name-continuing, so a hyphenated handle isn't cut short by a shorter registered name", () => {
    expect(extractMentionRefs("ping @review-bot now", [{ name: "review" }]))
      .toEqual([{ name: "review-bot" }]);
  });
  it("treats non-ASCII letters as name-continuing, so a unicode suffix isn't cut short by a shorter registered name", () => {
    expect(extractMentionRefs("cc @Annaïs", [{ name: "Anna" }]))
      .toEqual([{ name: "Annaïs" }]);
  });
});

describe("dedupePrincipalRefs (AGENT-008: registry agents merged into the picker)", () => {
  it("keeps the FIRST id-keyed entry, so the authoritative source wins", () => {
    // The registry's entry is the one that knows `principalKind: "agent"` —
    // the marker-derived twin would render the assignee without an AI badge.
    const merged = dedupePrincipalRefs([
      { name: "Reviewer Bot", principalId: "p-agent-1", principalKind: "agent" },
      { name: "Reviewer Bot", principalId: "p-agent-1" },
    ]);
    expect(merged).toEqual([
      { name: "Reviewer Bot", principalId: "p-agent-1", principalKind: "agent" },
    ]);
  });

  it("drops an id-less duplicate of someone already kept by id", () => {
    // One participant seen twice — once with an id, once without — is one row,
    // not two that differ only in whether the badge renders.
    const merged = dedupePrincipalRefs([
      { name: "Reviewer Bot", principalId: "p-agent-1", principalKind: "agent" },
      { name: "reviewer bot" },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.principalKind).toBe("agent");
  });

  it("keeps distinct principals and sorts them by name", () => {
    const merged = dedupePrincipalRefs([
      { name: "Zoe", principalId: "p-z" },
      { name: "Reviewer Bot", principalId: "p-agent-1", principalKind: "agent" },
      { name: "Amir" },
    ]);
    expect(merged.map((p) => p.name)).toEqual(["Amir", "Reviewer Bot", "Zoe"]);
  });

  it("treats an empty-string principalId as no id at all", () => {
    const merged = dedupePrincipalRefs([
      { name: "Amir", principalId: "" },
      { name: "amir" },
    ]);
    expect(merged).toHaveLength(1);
  });

  it("group refs are distinct-by-groupId and never collide with a person of the same name", () => {
    const merged = dedupePrincipalRefs([
      { name: "Design", principalId: "p-1" },
      { name: "Design", groupId: "grp-1" },
      { name: "design", groupId: "grp-1" }, // same group twice → one row
      { name: "Design", groupId: "grp-2" }, // distinct group, same name → kept
    ]);
    // Ties on name keep insertion order (groups pass first): sort is stable.
    expect(merged).toEqual([
      { name: "Design", groupId: "grp-1" },
      { name: "Design", groupId: "grp-2" },
      { name: "Design", principalId: "p-1" },
    ]);
  });
});

describe("resolveTypedRef (the request picker's free-text row, #210)", () => {
  const RAJ: PrincipalRef = { name: "Raj Mehta", principalId: "p-raj" };
  const DANA: PrincipalRef = { name: "Dana Whitfield", principalId: "p-dana" };

  it("resolves a first name to the one listed participant it names — id and all", () => {
    expect(resolveTypedRef("Raj", [DANA, RAJ])).toEqual(RAJ);
    expect(resolveTypedRef("  raj mehta ", [DANA, RAJ])).toEqual(RAJ);
  });

  it("stays name-only when nobody listed answers to it, and null when blank", () => {
    expect(resolveTypedRef("Sam", [DANA, RAJ])).toEqual({ name: "Sam" });
    expect(resolveTypedRef("   ", [DANA, RAJ])).toBeNull();
  });

  it("does not guess between two people who both answer to the name", () => {
    const RAJ2: PrincipalRef = { name: "Raj Kumar", principalId: "p-raj2" };
    expect(resolveTypedRef("Raj", [RAJ, RAJ2])).toEqual({ name: "Raj" });
    // …unless exactly one of them IS the typed label.
    const BARE: PrincipalRef = { name: "Raj", principalId: "p-raj-bare" };
    expect(resolveTypedRef("raj", [RAJ, BARE])).toEqual(BARE);
  });
});

describe("unlinked mentions at compose time (#1168)", () => {
  const roster: PrincipalRef[] = [
    { name: "Raj Mehta", principalId: "01RAJ", principalKind: "user" },
    { name: "review-bot", principalKind: "agent" },
  ];

  it("unlinkedMentionRefs names a typed @-name the roster does not hold", () => {
    expect(unlinkedMentionRefs("hi @Pri", roster)).toEqual([{ name: "Pri" }]);
  });

  it("unlinkedMentionRefs ignores a picked person and an agent", () => {
    expect(unlinkedMentionRefs("@Raj Mehta please", roster)).toEqual([]);
    expect(unlinkedMentionRefs("@review-bot please", roster)).toEqual([]);
    expect(unlinkedMentionRefs("@Raj Mehta and @Pri", roster)).toEqual([{ name: "Pri" }]);
  });

  it("suggestMentionFix resolves one word of a listed name", () => {
    expect(suggestMentionFix("Raj", roster)).toEqual(roster[0]);
  });

  it("suggestMentionFix falls back to a unique prefix", () => {
    const people: PrincipalRef[] = [{ name: "Marisol Vega", principalId: "01MV" }];
    expect(suggestMentionFix("Mari", people)?.name).toBe("Marisol Vega");
    expect(suggestMentionFix("veg", people)?.name).toBe("Marisol Vega");
  });

  it("suggestMentionFix declines two prefix matches", () => {
    const people: PrincipalRef[] = [
      { name: "Marisol Vega", principalId: "01MV" },
      { name: "Marion Cole", principalId: "01MC" },
    ];
    expect(suggestMentionFix("Mari", people)).toBeNull();
  });

  it("suggestMentionFix never returns an id-less participant or an agent", () => {
    expect(suggestMentionFix("Pri", [{ name: "Priya Shah" }])).toBeNull();
    expect(suggestMentionFix("Priya", [{ name: "Priya" }])).toBeNull();
    expect(suggestMentionFix("rev", [{ name: "review-bot", principalId: "01B", principalKind: "agent" }])).toBeNull();
    expect(suggestMentionFix("", roster)).toBeNull();
  });

  it("replaceMentionToken replaces only the first bounded token", () => {
    expect(replaceMentionToken("x@Mari @Marisol @Mari, then @Mari", "Mari", "Marisol Vega")).toBe(
      "x@Mari @Marisol @Marisol Vega, then @Mari"
    );
    expect(replaceMentionToken("@Mari hi", "Mari", "Marisol Vega")).toBe("@Marisol Vega hi");
    expect(replaceMentionToken("no token here", "Mari", "Marisol Vega")).toBe("no token here");
  });

  it("replaceMentionToken skips an earlier linked mention and rewrites only the unlinked token", () => {
    const text = "@Raj Mehta and @Raj ";
    expect(unlinkedMentionRefs(text, roster)).toEqual([{ name: "Raj" }]);
    const fixed = replaceMentionToken(text, "Raj", "Raj Mehta", roster);
    expect(fixed).toBe("@Raj Mehta and @Raj Mehta ");
    expect(unlinkedMentionRefs(fixed, roster)).toEqual([]);
  });

  it("trailing sentence punctuation still offers the fix and survives the rewrite", () => {
    const text = "Thanks @Raj, can you";
    const unlinked = unlinkedMentionRefs(text, roster);
    expect(unlinked).toEqual([{ name: "Raj" }]);
    expect(suggestMentionFix(unlinked[0]!.name, roster)?.name).toBe("Raj Mehta");
    expect(replaceMentionToken(text, "Raj", "Raj Mehta", roster)).toBe("Thanks @Raj Mehta, can you");
    expect(unlinkedMentionRefs("@Pri? and (@Pri)", roster)).toEqual([{ name: "Pri" }]);
  });

  it("an id-less participant from an earlier unlinked post is the token the fix rewrites", () => {
    // deriveParticipants keeps a posted name-only {name:"Raj"} beside the roster's Raj Mehta.
    const withStale = [...roster, { name: "Raj" }];
    const text = "@Raj can you check";
    expect(unlinkedMentionRefs(text, withStale)).toEqual([{ name: "Raj" }]);
    const fixed = replaceMentionToken(text, "Raj", "Raj Mehta", withStale);
    expect(fixed).toBe("@Raj Mehta can you check");
    expect(unlinkedMentionRefs(fixed, withStale)).toEqual([]);
  });
});
