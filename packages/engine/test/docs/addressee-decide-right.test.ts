/**
 * The ONE "may this caller decide because someone asked them?" rule
 * (docs/addressee-decide-right.ts) — ADR-008 Amendment §A.2 as narrowed by
 * issues #274 and #269. The daemon door, the desktop Approve control and the
 * phone's sign-off route all read it, so its shape is pinned here rather than
 * inferred from any one of them.
 */
import { describe, expect, it } from "vitest";
import {
  addresseeDecideRight,
  closeRightAdmitsCaller,
  isAddressedThread,
  isUnlinkedAddressee,
  refNamesCaller,
  requestAdmitsCaller,
  type DecideRightMarker,
} from "../../src/docs/addressee-decide-right.js";

const RAJ = { principalId: "p-raj" };

function request(over: Partial<DecideRightMarker> = {}): DecideRightMarker {
  return {
    type: "approval_request",
    id: "ar-1",
    status: "open",
    principalId: "p-dana",
    assignedTo: { name: "Raj Mehta", principalId: "p-raj" },
    ...over,
  };
}

describe("addresseeDecideRight", () => {
  it("admits the addressee of an open request that names them by id and was sent by someone else", () => {
    expect(addresseeDecideRight([request()], RAJ)).toEqual({ allowed: true, requestId: "ar-1" });
  });

  it("names the FIRST admitting request when several do", () => {
    expect(addresseeDecideRight([request({ id: "ar-0" }), request({ id: "ar-1" })], RAJ).requestId).toBe("ar-0");
  });

  it("#274: a NAME-ONLY addressee confers nothing — even one whose word matches the display name", () => {
    // Dana typed "Raj"; the picker warned her it matched nobody with access.
    // The sticky note still displays, still reaches an inbox by the looser
    // markers-query rule — but it is not a permission.
    expect(addresseeDecideRight([request({ assignedTo: { name: "Raj" } })], RAJ)).toEqual({
      allowed: false,
      requestId: null,
    });
    expect(addresseeDecideRight([request({ assignedTo: { name: "Raj Mehta" } })], RAJ).allowed).toBe(false);
    expect(addresseeDecideRight([request({ assignedTo: { name: "Raj", principalId: "" } })], RAJ).allowed).toBe(
      false
    );
  });

  it("refuses a request addressed to someone else's id, whatever the name says", () => {
    expect(
      addresseeDecideRight([request({ assignedTo: { name: "Raj Mehta", principalId: "p-other" } })], RAJ).allowed
    ).toBe(false);
  });

  it("#269: a request the caller created themselves does not admit them", () => {
    expect(addresseeDecideRight([request({ principalId: "p-raj" })], RAJ)).toEqual({
      allowed: false,
      requestId: null,
    });
  });

  it("#269: a request with NO creator stamp admits nobody — the record cannot say it was not the caller's", () => {
    expect(addresseeDecideRight([request({ principalId: undefined })], RAJ).allowed).toBe(false);
    expect(addresseeDecideRight([request({ principalId: "" })], RAJ).allowed).toBe(false);
  });

  it("only an OPEN approval_request counts — resolved ones and other types are ignored", () => {
    expect(addresseeDecideRight([request({ status: "resolved" })], RAJ).allowed).toBe(false);
    expect(addresseeDecideRight([request({ type: "comment" })], RAJ).allowed).toBe(false);
    expect(addresseeDecideRight([request({ assignedTo: undefined })], RAJ).allowed).toBe(false);
    expect(addresseeDecideRight([], RAJ).allowed).toBe(false);
  });

  it("treats the caller's aliases as the same person, on BOTH halves of the rule", () => {
    // The cloud host: the session stamps the WorkOS user id, the picker's
    // roster addresses by the principal row id.
    const cloudRaj = { principalId: "user_raj", aliases: ["01RAJROW"] };
    expect(
      addresseeDecideRight([request({ assignedTo: { name: "Raj Mehta", principalId: "01RAJROW" } })], cloudRaj)
        .allowed
    ).toBe(true);
    expect(
      addresseeDecideRight([request({ assignedTo: { name: "Raj Mehta", principalId: "user_raj" } })], cloudRaj)
        .allowed
    ).toBe(true);
    // ...and a self-ask under either id is still a self-ask.
    expect(
      addresseeDecideRight(
        [request({ principalId: "01RAJROW", assignedTo: { name: "Raj Mehta", principalId: "user_raj" } })],
        cloudRaj
      ).allowed
    ).toBe(false);
  });

  it("a caller with no usable id is admitted by nothing", () => {
    expect(addresseeDecideRight([request({ assignedTo: { name: "x", principalId: "" } })], { principalId: "" }).allowed).toBe(
      false
    );
    expect(addresseeDecideRight([request()], { principalId: "", aliases: [""] }).allowed).toBe(false);
  });

  it("requestAdmitsCaller is the per-marker half, and answers the same", () => {
    expect(requestAdmitsCaller(request(), RAJ)).toBe(true);
    expect(requestAdmitsCaller(request({ assignedTo: { name: "Raj" } }), RAJ)).toBe(false);
    expect(requestAdmitsCaller(request({ principalId: "p-raj" }), RAJ)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The CLOSE-right (issue #290): the same family, generalised to `question`
// and `comment`, and admitting the creator where the decide-right excludes
// them. The pinned store's gate reads exactly these two functions, so the
// rule is pinned here rather than inferred from the store test.
// ---------------------------------------------------------------------------

const STRANGER = { principalId: "p-stranger" };

describe("closeRightAdmitsCaller (issue #290)", () => {
  it("does not govern an UNADDRESSED comment or question — the plain `comment` rule stands", () => {
    for (const type of ["comment", "question"] as const) {
      const open = request({ type, assignedTo: undefined });
      expect(isAddressedThread(open)).toBe(false);
      expect(closeRightAdmitsCaller(open, STRANGER)).toBe(true);
      // ...and not even a caller with no usable id is refused by THIS rule.
      expect(closeRightAdmitsCaller(open, { principalId: "" })).toBe(true);
    }
  });

  it("does not govern a suggestion or an approval — those keep their own ratings", () => {
    for (const type of ["suggestion", "approval"] as const) {
      const assigned = request({ type });
      expect(isAddressedThread(assigned)).toBe(false);
      expect(closeRightAdmitsCaller(assigned, STRANGER)).toBe(true);
    }
  });

  it("admits the CREATOR of an addressed question", () => {
    const asked = request({ type: "question", principalId: "p-dana" });
    expect(closeRightAdmitsCaller(asked, { principalId: "p-dana" })).toBe(true);
  });

  it("admits the RESOLVED addressee of an addressed question", () => {
    expect(closeRightAdmitsCaller(request({ type: "question" }), RAJ)).toBe(true);
  });

  it("admits the addressee through an ALIAS id — the cloud shape", () => {
    // The session stamps the WorkOS user id; the picker addressed the
    // principal ROW id. Same person, and the id that matches is the alias.
    const cloudRaj = { principalId: "user_raj", aliases: ["01RAJROW"] };
    const asked = request({ type: "question", assignedTo: { name: "Raj Mehta", principalId: "01RAJROW" } });
    expect(closeRightAdmitsCaller(asked, cloudRaj)).toBe(true);
    // ...and a creator stamp under the alias is the caller's own thread too.
    expect(
      closeRightAdmitsCaller(
        request({ type: "question", principalId: "01RAJROW", assignedTo: { name: "Ann", principalId: "p-ann" } }),
        cloudRaj
      )
    ).toBe(true);
  });

  it("refuses a stranger — neither party to the thread", () => {
    expect(closeRightAdmitsCaller(request({ type: "question" }), STRANGER)).toBe(false);
    expect(closeRightAdmitsCaller(request({ type: "comment" }), STRANGER)).toBe(false);
  });

  it("a NAME-ONLY addressee confers nothing — not even to the person whose display name matches", () => {
    // Dana typed "Raj"; the picker warned her it matched nobody with access.
    // The note still displays; it is not a permission (#274, carried over).
    const sticky = request({ type: "question", assignedTo: { name: "Raj Mehta" } });
    expect(isAddressedThread(sticky)).toBe(true);
    expect(closeRightAdmitsCaller(sticky, RAJ)).toBe(false);
    expect(closeRightAdmitsCaller(request({ type: "question", assignedTo: { name: "Raj", principalId: "" } }), RAJ)).toBe(
      false
    );
    // Its CREATOR still closes it — a name-only ask is still the sender's own.
    expect(closeRightAdmitsCaller(sticky, { principalId: "p-dana" })).toBe(true);
  });

  it("refuses a caller with no usable id on an addressed thread", () => {
    expect(closeRightAdmitsCaller(request({ type: "question" }), { principalId: "" })).toBe(false);
    expect(closeRightAdmitsCaller(request({ type: "question" }), { principalId: "", aliases: [""] })).toBe(false);
  });

  it("ignores EMPTY-STRING ids on both sides — they match nobody", () => {
    // An unstamped creator and an unresolved addressee are absences, not keys.
    const unstamped = request({ type: "question", principalId: "", assignedTo: { name: "Raj", principalId: "" } });
    expect(closeRightAdmitsCaller(unstamped, { principalId: "", aliases: ["p-raj"] })).toBe(false);
    expect(closeRightAdmitsCaller(unstamped, RAJ)).toBe(false);
  });

  it("#269/#290 contrast: the SAME self-sent request is refused the decide-right and admitted the close", () => {
    // Raj asked himself. He may not mint a verified approval on it; he may
    // certainly close the ask he opened.
    const selfSent = request({ principalId: "p-raj" });
    expect(requestAdmitsCaller(selfSent, RAJ)).toBe(false);
    expect(closeRightAdmitsCaller(selfSent, RAJ)).toBe(true);
  });

  it("admits the creator of an addressed approval_request, and refuses a non-party", () => {
    const sent = request({ principalId: "p-dana" });
    expect(closeRightAdmitsCaller(sent, { principalId: "p-dana" })).toBe(true);
    expect(closeRightAdmitsCaller(sent, RAJ)).toBe(true); // the addressee, by id
    expect(closeRightAdmitsCaller(sent, STRANGER)).toBe(false);
  });

  it("reads no STATUS — a resolved addressed thread answers the same as an open one", () => {
    // Unlike requestAdmitsCaller, which is an OPEN-request rule.
    const closed = request({ type: "question", status: "resolved" });
    expect(closeRightAdmitsCaller(closed, RAJ)).toBe(true);
    expect(closeRightAdmitsCaller(closed, STRANGER)).toBe(false);
  });
});

describe("isAddressedThread (issue #290)", () => {
  it("is true for a comment, question or approval_request carrying assignedTo — by id OR by name", () => {
    for (const type of ["comment", "question", "approval_request"] as const) {
      expect(isAddressedThread(request({ type }))).toBe(true);
      expect(isAddressedThread(request({ type, assignedTo: { name: "Raj" } }))).toBe(true);
      // An EMPTY ref is still an ask: it admits only the creator.
      expect(isAddressedThread(request({ type, assignedTo: {} }))).toBe(true);
    }
  });

  it("is false without assignedTo, and false for a type the rule does not govern", () => {
    for (const type of ["comment", "question", "approval_request"] as const) {
      expect(isAddressedThread(request({ type, assignedTo: undefined }))).toBe(false);
    }
    for (const type of ["suggestion", "approval", "answer", "mystery"] as const) {
      expect(isAddressedThread(request({ type }))).toBe(false);
    }
  });
});

describe("close-right covers @-mentions (issue #449)", () => {
  const mentioning = (over: Partial<DecideRightMarker> = {}): DecideRightMarker =>
    request({
      type: "comment",
      assignedTo: undefined,
      mentions: [
        { name: "Raj Mehta", principalId: "p-raj", principalKind: "user" },
        { name: "Priya", principalId: "p-priya" },
      ],
      ...over,
    });

  it("a comment/question/sign-off request mentioning another human is addressed", () => {
    for (const type of ["comment", "question", "approval_request"] as const) {
      expect(isAddressedThread(mentioning({ type }))).toBe(true);
    }
    for (const type of ["suggestion", "approval", "answer"] as const) {
      expect(isAddressedThread(mentioning({ type }))).toBe(false);
    }
  });

  it("admits the creator and each person mentioned by id, and refuses a stranger", () => {
    expect(closeRightAdmitsCaller(mentioning(), { principalId: "p-dana" })).toBe(true);
    expect(closeRightAdmitsCaller(mentioning(), RAJ)).toBe(true);
    expect(closeRightAdmitsCaller(mentioning(), { principalId: "", aliases: ["p-priya"] })).toBe(true);
    expect(closeRightAdmitsCaller(mentioning(), STRANGER)).toBe(false);
    expect(closeRightAdmitsCaller(mentioning(), { principalId: "agent-aria" })).toBe(false);
  });

  it("an assignee is still admitted on a thread that also mentions others", () => {
    const both = mentioning({ assignedTo: { name: "Ann", principalId: "p-ann" } });
    expect(closeRightAdmitsCaller(both, { principalId: "p-ann" })).toBe(true);
    expect(closeRightAdmitsCaller(both, RAJ)).toBe(true);
    expect(closeRightAdmitsCaller(both, STRANGER)).toBe(false);
  });

  it("agent mentions and the creator's own mention do not address the thread", () => {
    const notHuman = mentioning({
      mentions: [
        { name: "Aria", principalId: "agent-aria", principalKind: "agent" },
        { name: "Dana", principalId: "p-dana" },
      ],
    });
    expect(isAddressedThread(notHuman)).toBe(false);
    expect(closeRightAdmitsCaller(notHuman, STRANGER)).toBe(true);
    expect(isAddressedThread(mentioning({ mentions: [] }))).toBe(false);
  });

  it("a mentioned AGENT is a party when the thread is addressed to humans too", () => {
    const mixed = mentioning({
      mentions: [
        { name: "Aria", principalId: "agent-aria", principalKind: "agent" },
        { name: "Raj Mehta", principalId: "p-raj" },
      ],
    });
    expect(closeRightAdmitsCaller(mixed, { principalId: "agent-aria" })).toBe(true);
  });

  it("name-only and group mentions address the thread but admit nobody by name or group", () => {
    for (const ref of [{ name: "Raj Mehta" }, { name: "Raj", principalId: "" }, { name: "Legal", groupId: "g-legal" }]) {
      const sticky = mentioning({ mentions: [ref] });
      expect(isAddressedThread(sticky)).toBe(true);
      expect(closeRightAdmitsCaller(sticky, RAJ)).toBe(false);
      expect(closeRightAdmitsCaller(sticky, { principalId: "g-legal" })).toBe(false);
      expect(closeRightAdmitsCaller(sticky, { principalId: "p-dana" })).toBe(true);
    }
  });
});

// Issue #433: the surfaces that say "assigned to you" / "asked you to sign
// off" read these two, so the claim of "you" is the door's own id rule.
describe("refNamesCaller / isUnlinkedAddressee (issue #433)", () => {
  it("a ref names the caller only by id — never by a matching display name", () => {
    expect(refNamesCaller({ principalId: "p-raj" }, RAJ)).toBe(true);
    expect(refNamesCaller({ principalId: "p-raj" }, { principalId: "wos-raj", aliases: ["p-raj"] })).toBe(true);
    expect(refNamesCaller({ name: "Raj Mehta" } as { principalId?: string }, RAJ)).toBe(false);
    expect(refNamesCaller({ principalId: "" }, RAJ)).toBe(false);
    expect(refNamesCaller({ principalId: "p-sam" }, RAJ)).toBe(false);
    expect(refNamesCaller(undefined, RAJ)).toBe(false);
    expect(refNamesCaller({ principalId: "p-raj" }, { principalId: "" })).toBe(false);
  });

  it("a name-only person is unlinked; an id or a group is not", () => {
    expect(isUnlinkedAddressee({ name: "Raj Mehta" })).toBe(true);
    expect(isUnlinkedAddressee({ name: "Raj Mehta", principalId: "" })).toBe(true);
    expect(isUnlinkedAddressee({ name: "Raj Mehta", principalId: "p-raj" })).toBe(false);
    expect(isUnlinkedAddressee({ name: "Legal", groupId: "g-legal" })).toBe(false);
    expect(isUnlinkedAddressee({ name: "review-bot", principalKind: "agent" })).toBe(false);
    expect(isUnlinkedAddressee(undefined)).toBe(false);
  });

  it("the name-only ask the focus group hit admits nobody, and refNamesCaller agrees", () => {
    const nameOnly = request({ assignedTo: { name: "Raj Mehta" } });
    expect(requestAdmitsCaller(nameOnly, RAJ)).toBe(false);
    expect(refNamesCaller(nameOnly.assignedTo, RAJ)).toBe(false);
    expect(isUnlinkedAddressee(nameOnly.assignedTo)).toBe(true);
  });
});
