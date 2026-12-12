// Issue #433: the web's "addressed to me" predicate is the door's — a ref
// names the viewer only by a principal id the host knows them by — and a
// name-only person is labelled as not linked to an account.
import { describe, expect, it } from "vitest";
import {
  UNLINKED_ADDRESSEE_SUFFIX,
  addresseeLabel,
  makeIsAddressee,
  makeIsSelf,
  askAlreadyNames,
  nameMatchesPendingGrantee,
  pendingGranteesFrom,
  resendTarget,
  unknownAccountIdsFrom,
  isUnknownAccountAddressee,
  addresseeLabelWithEvidence,
  signoffCandidatesFor,
} from "../src/workspaces/signoff-identity";
import type { ReviewerStatusRow } from "@draftmesh/contracts";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";

const RAJ: CurrentPrincipal = {
  principalId: "user_raj",
  aliases: ["p-raj-row"],
  displayName: "Raj Mehta",
  email: "raj@acme.example",
  principalKind: "user",
};

describe("makeIsAddressee (issue #433)", () => {
  it("matches by id or alias, never by a matching display name", () => {
    const isAddressee = makeIsAddressee(RAJ);
    expect(isAddressee({ name: "anything", principalId: "user_raj" })).toBe(true);
    expect(isAddressee({ name: "anything", principalId: "p-raj-row" })).toBe(true);
    expect(isAddressee({ name: "Raj Mehta" })).toBe(false);
    expect(isAddressee({ name: "Raj" })).toBe(false);
    expect(isAddressee({ name: "Raj Mehta", principalId: "p-someone-else" })).toBe(false);
    // The looser authorship rule still matches the name — which is exactly
    // why it must not be the one that says "asked you".
    expect(makeIsSelf(RAJ)({ name: "Raj Mehta" })).toBe(true);
  });

  it("is constantly false with no identity loaded", () => {
    expect(makeIsAddressee(null)({ name: "x", principalId: "user_raj" })).toBe(false);
  });
});

describe("addresseeLabel (issue #433)", () => {
  it("suffixes a name-only person, and nobody else", () => {
    expect(addresseeLabel({ name: "Raj Mehta" })).toBe(`Raj Mehta ${UNLINKED_ADDRESSEE_SUFFIX}`);
    expect(addresseeLabel({ name: "Raj Mehta", principalId: "p-raj" })).toBe("Raj Mehta");
    expect(addresseeLabel({ name: "Legal", groupId: "g-legal" })).toBe("Legal");
    expect(addresseeLabel({ name: "review-bot", principalKind: "agent" })).toBe("review-bot");
  });
});

// Issue #471 D5: who a name-only addressee can be re-sent to.
describe("resendTarget (#471 D5)", () => {
  const raj = { name: "Raj Mehta", principalId: "user_01RAJ", principalKind: "user" as const };

  it("resolves a name-only addressee to the one listed account it names", () => {
    expect(resendTarget({ name: "Raj" }, [raj, { name: "Priya", principalId: "p-priya" }])).toEqual(raj);
    expect(resendTarget({ name: "raj mehta" }, [raj])).toEqual(raj);
  });

  it("is null for a linked addressee, an ambiguous or unmatched name, an id-less match, or an agent", () => {
    expect(resendTarget({ name: "Raj", principalId: "p-raj" }, [raj])).toBeNull();
    expect(resendTarget(undefined, [raj])).toBeNull();
    expect(
      resendTarget({ name: "Raj" }, [raj, { name: "Raj Patel", principalId: "p-raj-2" }])
    ).toBeNull();
    expect(resendTarget({ name: "Sam" }, [raj])).toBeNull();
    expect(resendTarget({ name: "Raj" }, [{ name: "Raj Mehta" }])).toBeNull();
    expect(
      resendTarget({ name: "Raj" }, [{ name: "raj-bot", principalId: "a-1", principalKind: "agent" }])
    ).toBeNull();
  });

  it("breaks a tie on the exact label, the composer's own rule", () => {
    expect(
      resendTarget({ name: "Raj Mehta" }, [raj, { name: "Raj Mehta", principalId: "p-2" }, { name: "Raj", principalId: "p-3" }])
    ).toBeNull();
    expect(resendTarget({ name: "Raj" }, [raj, { name: "Raj", principalId: "p-3" }])).toEqual({
      name: "Raj",
      principalId: "p-3",
    });
  });

  it("ignores the addressee's own id-less echo, but not other id-less rows", () => {
    expect(resendTarget({ name: "Raj" }, [{ name: "Raj" }, raj])).toEqual(raj);
    expect(resendTarget({ name: "Raj" }, [{ name: "raj " }, raj])).toEqual(raj);
    expect(resendTarget({ name: "Raj" }, [{ name: "Raj" }, { name: "Raj Patel" }, raj])).toBeNull();
  });

  it("never proposes the excluded viewer", () => {
    expect(
      resendTarget({ name: "Raj" }, [raj], { exclude: (r) => r.principalId === "user_01RAJ" })
    ).toBeNull();
  });

  it("on a partial roster, only an exact full-name match to one account qualifies", () => {
    expect(resendTarget({ name: "Raj" }, [raj], { exactOnly: true })).toBeNull();
    expect(resendTarget({ name: "RAJ MEHTA" }, [raj, { name: "Raj Mehta" }], { exactOnly: true })).toEqual(raj);
    expect(
      resendTarget({ name: "Raj Mehta" }, [raj, { name: "Raj Mehta", principalId: "p-2" }], {
        exactOnly: true,
      })
    ).toBeNull();
  });
});

describe("askAlreadyNames (#471 D5 duplicate guard)", () => {
  const target = { name: "Raj Mehta", principalId: "user_01RAJ" };
  it("matches by id, or by an id-addressed ref with the same full name", () => {
    expect(askAlreadyNames({ name: "R", principalId: "user_01RAJ" }, target)).toBe(true);
    expect(askAlreadyNames({ name: "raj mehta", principalId: "01RAJROW" }, target)).toBe(true);
    expect(askAlreadyNames({ name: "Raj Mehta" }, target)).toBe(false);
    expect(askAlreadyNames({ name: "Raj", principalId: "01OTHER" }, target)).toBe(false);
    expect(askAlreadyNames(undefined, target)).toBe(false);
  });
});

// Issue #471 D4: pending grantees, read off the reviewer rows.
describe("pendingGranteeLabels (#471 D4)", () => {
  function row(over: Partial<ReviewerStatusRow>): ReviewerStatusRow {
    return {
      key: "k",
      kind: "person",
      name: "x",
      principalId: null,
      email: null,
      reach: ["direct"],
      capability: "comment",
      invitedAt: null,
      request: null,
      opened: null,
      commented: null,
      decided: null,
      status: "invited",
      resolvable: true,
      ...over,
    };
  }

  it("lists only people placed by a grant with no account behind them", () => {
    const pending = pendingGranteesFrom([
      row({ name: "Gil Ortega", email: "gil@partnerco.example" }),
      row({ name: "Raj", principalId: "01RAJ", email: "raj@acme.example" }),
      row({ name: "Sam", resolvable: false }),
    ]);
    expect(pending).toEqual([{ name: "Gil Ortega", email: "gil@partnerco.example" }]);
    expect(nameMatchesPendingGrantee("Gil", pending)).toBe(true);
    expect(nameMatchesPendingGrantee("Ortega", pending)).toBe(true);
    expect(nameMatchesPendingGrantee("Raj", pending)).toBe(false);
    expect(nameMatchesPendingGrantee("  ", pending)).toBe(false);
  });

  it("matches an address by the whole of it or its local part — never the domain", () => {
    const pending = [{ name: "gil.o@partnerco.example", email: "gil.o@partnerco.example" }];
    expect(nameMatchesPendingGrantee("gil.o", pending)).toBe(true);
    expect(nameMatchesPendingGrantee("GIL.O@partnerco.example", pending)).toBe(true);
    expect(nameMatchesPendingGrantee("partnerco.example", pending)).toBe(false);
    expect(nameMatchesPendingGrantee("gil", pending)).toBe(false);
  });

  it("is empty without rows — no evidence, no claim", () => {
    expect(pendingGranteesFrom(null)).toEqual([]);
    expect(pendingGranteesFrom(undefined)).toEqual([]);
  });
});

// Issue #944 D5: ids the host proved are no account, read off the same rows.
describe("unknownAccountIdsFrom / addresseeLabelWithEvidence (#944 D5)", () => {
  const base: ReviewerStatusRow = {
    key: "k",
    kind: "person",
    name: "x",
    principalId: null,
    email: null,
    reach: ["request"],
    capability: null,
    invitedAt: null,
    request: null,
    opened: null,
    commented: null,
    decided: null,
    status: "invited",
    resolvable: true,
  };

  it("collects only rows with an explicit accountKnown: false", () => {
    const ids = unknownAccountIdsFrom([
      { ...base, principalId: "01LOCAL", accountKnown: false },
      // A known principal with no grant: no flag, never collected.
      { ...base, principalId: "01RAJ" },
      { ...base, principalId: null, resolvable: false },
    ]);
    expect([...ids]).toEqual(["01LOCAL"]);
    expect(unknownAccountIdsFrom(null).size).toBe(0);
  });

  it("matches an addressee by exact id only, and labels only on that evidence", () => {
    const ids = new Set(["01LOCAL"]);
    const dead = { name: "Sasha Harper", principalId: "01LOCAL" };
    expect(isUnknownAccountAddressee(dead, ids)).toBe(true);
    expect(isUnknownAccountAddressee({ name: "Sasha Harper" }, ids)).toBe(false);
    expect(isUnknownAccountAddressee(dead, undefined)).toBe(false);
    expect(addresseeLabelWithEvidence(dead, true)).toBe("Sasha Harper (unknown account)");
    expect(addresseeLabelWithEvidence(dead, false)).toBe("Sasha Harper");
  });

  it("resendTarget opens for an id-addressed ask only with the evidence, and skips the dead id's echo", () => {
    const dead = { name: "Sasha Harper", principalId: "01LOCAL" };
    const real = { name: "Sasha Harper", principalId: "user_01SASHA" };
    expect(resendTarget(dead, [dead, real])).toBeNull();
    expect(resendTarget(dead, [dead, real], { accountUnknown: true })).toEqual(real);
  });
});

// Issue #1175: the Ask for sign-off candidates.
describe("signoffCandidatesFor", () => {
  it("drops agents and guest session stamps, adds the extra addressees, dedupes", () => {
    const raj = { name: "Raj Mehta", principalId: "user_raj", principalKind: "user" as const };
    const priya = { name: "Priya Shah", principalId: "user_priya", principalKind: "user" as const };
    const out = signoffCandidatesFor(
      [
        raj,
        { name: "Claude", principalId: "agent_1", principalKind: "agent" },
        // A guest comment author's session stamp is not addressable.
        { name: "Elena", principalId: "gl_01JGUESTLINKSUGGESTWHOLE01_n0nce" },
      ],
      [priya, raj]
    );
    expect(out.map((r) => r.principalId).sort()).toEqual(["user_priya", "user_raj"]);
    expect(signoffCandidatesFor([raj], [])).toEqual([raj]);
  });
});

describe("typedSignoffPool: a colleague with the viewer's exact name (#1484)", () => {
  const self = { name: "Dana Lee", principalId: "u_a" };
  it("keeps both namesakes in the pool so the typed whole name stays ambiguous", async () => {
    const { typedSignoffPool } = await import("../src/workspaces/signoff-identity");
    const { resolveTypedRef } = await import("../src/workspaces/mentions");
    const others = [
      { name: "Dana Lee", principalId: "u_c" },
      { name: "Raj Mehta", principalId: "u_r" },
    ];
    const pool = typedSignoffPool("Dana Lee", others, self);
    expect(pool.map((p) => p.principalId)).toEqual(["u_a", "u_c"]);
    expect(resolveTypedRef("Dana Lee", pool)).toEqual({ name: "Dana Lee" });
  });
  it("still picks the viewer on a whole-name match with no namesake", async () => {
    const { typedSignoffPool } = await import("../src/workspaces/signoff-identity");
    expect(typedSignoffPool("dana lee", [{ name: "Dana Park", principalId: "u_b" }], self)).toEqual([self]);
  });
});
