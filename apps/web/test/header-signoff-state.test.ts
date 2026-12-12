// Epic #406 Phase 0+1: the header's sign-off facts.
//
// The rule under test is DEMAND, not permission: being allowed to approve is
// not a reason to draw a review control. Only an ask naming the viewer, or
// their own sign-off gone stale, is.
import { describe, expect, it } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { marker } from "./helpers";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";
import { headerSignoffState, reviewLabel } from "../src/ui/header-signoff-state";

const CURRENT = "sha256:current";
const OLD = "sha256:old";

const ME: CurrentPrincipal = {
  principalId: "p-me",
  displayName: "Maya",
  email: null,
  principalKind: "user",
};

/** A guest stamp: `gl_<26-char link ULID>_<session>`. */
const GUEST_ID = `gl_${"01HX9Z8Y7W6V5T4S3R2Q1P0N0M"}_sess1234`;

function approval(over: {
  id: string;
  author: string;
  principalId?: string;
  decision?: "approved" | "changes_requested";
  contentHash?: string;
  versionId?: string;
  at?: string;
  /** #887 D10.2: the cloud host's Reviewer-seat stamp. */
  seat?: "reviewer";
}): Annotation {
  return marker({
    id: over.id,
    type: "approval",
    author: over.author,
    ...(over.principalId !== undefined ? { principalId: over.principalId } : {}),
    timestamp: over.at ?? "2026-09-20T10:00:00.000Z",
    payload: {
      decision: over.decision ?? "approved",
      contentHash: over.contentHash ?? CURRENT,
      ...(over.versionId !== undefined ? { versionId: over.versionId } : {}),
      ...(over.seat !== undefined ? { seat: over.seat } : {}),
    },
  });
}

function ask(over: {
  id: string;
  author?: string;
  assignedTo?: { name: string; principalId?: string };
  status?: "open" | "resolved";
  at?: string;
}): Annotation {
  return marker({
    id: over.id,
    type: "approval_request",
    author: over.author ?? "Dana",
    principalId: "p-dana",
    timestamp: over.at ?? "2026-09-20T09:00:00.000Z",
    status: over.status ?? "open",
    payload: { contentHash: CURRENT },
    ...(over.assignedTo !== undefined ? { assignedTo: over.assignedTo } : {}),
  });
}

const BASE = {
  contentHash: CURRENT,
  self: ME,
  canDecide: true,
  askedToDecide: false,
};

describe("headerSignoffState — the demand", () => {
  it("draws nothing for someone who is merely allowed to approve", () => {
    const state = headerSignoffState({ ...BASE, markers: [] });
    expect(state.reviewOwed).toBeNull();
    expect(state.chip).toBeNull();
    expect(reviewLabel(state)).toBeNull();
  });

  it("'asked' beats 'stale' when both hold", () => {
    const mine = approval({ id: "a-mine", author: "Maya", principalId: "p-me", contentHash: OLD });
    const asked = ask({ id: "r-1", assignedTo: { name: "Maya", principalId: "p-me" } });
    const state = headerSignoffState({
      ...BASE,
      markers: [mine, asked],
      askedToDecide: true,
    });
    expect(state.reviewOwed).toEqual({ kind: "asked", request: asked, requester: "Dana" });
  });

  it("picks the open ask that NAMES the viewer over a newer one that does not", () => {
    const forSomeoneElse = ask({
      id: "r-other",
      assignedTo: { name: "Raj", principalId: "p-raj" },
      at: "2026-09-20T11:00:00.000Z",
    });
    const forMe = ask({
      id: "r-me",
      assignedTo: { name: "Maya", principalId: "p-me" },
      at: "2026-09-20T08:00:00.000Z",
    });
    const state = headerSignoffState({
      ...BASE,
      markers: [forSomeoneElse, forMe],
      askedToDecide: true,
    });
    expect(state.reviewOwed?.kind).toBe("asked");
    expect(state.reviewOwed).toMatchObject({ request: { id: "r-me" } });
    // Both are live business on the document, whoever they name.
    expect(state.openAsks.map((m) => m.id)).toEqual(["r-other", "r-me"]);
  });

  it("falls through to the stale arm when askedToDecide has no open ask behind it", () => {
    const mine = approval({ id: "a-mine", author: "Maya", principalId: "p-me", contentHash: OLD });
    const answered = ask({
      id: "r-done",
      status: "resolved",
      assignedTo: { name: "Maya", principalId: "p-me" },
    });
    const state = headerSignoffState({
      ...BASE,
      markers: [mine, answered],
      askedToDecide: true,
    });
    expect(state.reviewOwed).toEqual({ kind: "stale", approval: mine, decision: "approved" });
    expect(state.openAsks).toEqual([]);
  });
});

describe("headerSignoffState — the stale arm", () => {
  const mineStale = approval({
    id: "a-mine",
    author: "Maya",
    principalId: "p-me",
    contentHash: OLD,
  });

  it("fires on the viewer's own approved-but-moved sign-off", () => {
    const state = headerSignoffState({ ...BASE, markers: [mineStale] });
    expect(state.reviewOwed).toEqual({ kind: "stale", approval: mineStale, decision: "approved" });
    expect(state.myLastApproval).toBe(mineStale);
  });

  it("needs canDecide", () => {
    const state = headerSignoffState({ ...BASE, markers: [mineStale], canDecide: false });
    expect(state.reviewOwed).toBeNull();
  });

  it("needs the approval to be the viewer's OWN, by stamp", () => {
    const theirs = approval({
      id: "a-dana",
      author: "Dana",
      principalId: "p-dana",
      contentHash: OLD,
    });
    expect(headerSignoffState({ ...BASE, markers: [theirs] }).reviewOwed).toBeNull();
    // A marker with no stamp is nobody's signature, whatever the name says.
    const unstamped = approval({ id: "a-legacy", author: "Maya", contentHash: OLD });
    const state = headerSignoffState({ ...BASE, markers: [unstamped] });
    expect(state.myLastApproval).toBeNull();
    expect(state.reviewOwed).toBeNull();
  });

  it("needs a real hash mismatch — an unknown current hash accuses nobody", () => {
    expect(
      headerSignoffState({ ...BASE, markers: [mineStale], contentHash: "" }).reviewOwed
    ).toBeNull();
    const current = approval({ id: "a-cur", author: "Maya", principalId: "p-me" });
    expect(headerSignoffState({ ...BASE, markers: [current] }).reviewOwed).toBeNull();
  });

  // #741 D2 deliberately flips the old "does not fire on the viewer's own
  // changes-requested record": the phone already raised it, and the rule is
  // "their own sign-off has gone stale", which names no decision.
  it("a stale own changes_requested raises the stale demand carrying its decision", () => {
    const changes = approval({
      id: "a-ch",
      author: "Maya",
      principalId: "p-me",
      decision: "changes_requested",
      contentHash: OLD,
    });
    const state = headerSignoffState({ ...BASE, markers: [changes] });
    expect(state.reviewOwed).toEqual({ kind: "stale", approval: changes, decision: "changes_requested" });
    expect(reviewLabel(state)).toBe("Review…");
    // A CURRENT request for changes is owed nothing.
    const current = approval({
      id: "a-ch2",
      author: "Maya",
      principalId: "p-me",
      decision: "changes_requested",
    });
    expect(headerSignoffState({ ...BASE, markers: [current] }).reviewOwed).toBeNull();
  });

  it("asked still beats a stale changes_requested", () => {
    const changes = approval({
      id: "a-ch",
      author: "Maya",
      principalId: "p-me",
      decision: "changes_requested",
      contentHash: OLD,
    });
    const asked = ask({ id: "r-1", assignedTo: { name: "Maya", principalId: "p-me" } });
    const state = headerSignoffState({ ...BASE, markers: [changes, asked], askedToDecide: true });
    expect(state.reviewOwed).toEqual({ kind: "asked", request: asked, requester: "Dana" });
  });

  it("reads only the viewer's NEWEST standing decision", () => {
    const older = approval({
      id: "a-old",
      author: "Maya",
      principalId: "p-me",
      contentHash: OLD,
      at: "2026-09-19T10:00:00.000Z",
    });
    const newer = approval({
      id: "a-new",
      author: "Maya",
      principalId: "p-me",
      contentHash: CURRENT,
      at: "2026-09-20T10:00:00.000Z",
    });
    const state = headerSignoffState({ ...BASE, markers: [older, newer] });
    expect(state.myLastApproval).toBe(newer);
    expect(state.reviewOwed).toBeNull();
  });
});

describe("headerSignoffState — the chip", () => {
  it("is null with no decision on the document", () => {
    expect(headerSignoffState({ ...BASE, markers: [ask({ id: "r-1" })] }).chip).toBeNull();
  });

  it("is 'approved' for a current approval, 'outdated' once the prose moves", () => {
    const current = approval({ id: "a-1", author: "Dana", principalId: "p-dana" });
    expect(headerSignoffState({ ...BASE, markers: [current] }).chip).toMatchObject({
      kind: "approved",
      by: "Dana",
      external: false,
      at: "2026-09-20T10:00:00.000Z",
    });
    const stale = approval({
      id: "a-2",
      author: "Dana",
      principalId: "p-dana",
      contentHash: OLD,
    });
    expect(headerSignoffState({ ...BASE, markers: [stale] }).chip?.kind).toBe("outdated");
  });

  it("is 'changes' for a changes-requested record, stale or not", () => {
    const changes = approval({
      id: "a-3",
      author: "Dana",
      principalId: "p-dana",
      decision: "changes_requested",
      contentHash: OLD,
    });
    expect(headerSignoffState({ ...BASE, markers: [changes] }).chip?.kind).toBe("changes");
  });

  it("states the DOCUMENT's newest decision, which need not be the viewer's", () => {
    const mine = approval({
      id: "a-mine",
      author: "Maya",
      principalId: "p-me",
      contentHash: OLD,
      at: "2026-09-19T10:00:00.000Z",
    });
    const theirs = approval({
      id: "a-dana",
      author: "Dana",
      principalId: "p-dana",
      at: "2026-09-20T10:00:00.000Z",
    });
    const state = headerSignoffState({ ...BASE, markers: [mine, theirs] });
    expect(state.chip).toMatchObject({ kind: "approved", by: "Dana" });
    expect(state.myLastApproval).toBe(mine);
    // …and the viewer still owes a review of their own stale sign-off.
    expect(state.reviewOwed).toEqual({ kind: "stale", approval: mine, decision: "approved" });
  });

  it("flags a guest's signature as external", () => {
    const guest = approval({ id: "a-g", author: "Sol (guest)", principalId: GUEST_ID });
    expect(headerSignoffState({ ...BASE, markers: [guest] }).chip?.external).toBe(true);
  });

  it("numbers the approved version only once the whole history is loaded", () => {
    const signed = approval({
      id: "a-v",
      author: "Dana",
      principalId: "p-dana",
      versionId: "v-3",
    });
    // Newest-first, as the history store accumulates it.
    const versions = [{ versionId: "v-5", textChange: true }, { versionId: "v-3", textChange: true }, { versionId: "v-1", textChange: true }];
    const partial = headerSignoffState({
      ...BASE,
      markers: [signed],
      history: { versions, complete: false },
    });
    expect(partial.chip?.ordinal).toBeNull();
    expect(partial.chip?.versionId).toBe("v-3");
    const complete = headerSignoffState({
      ...BASE,
      markers: [signed],
      history: { versions, complete: true },
    });
    expect(complete.chip?.ordinal).toBe(2);
  });
});

describe("reviewLabel", () => {
  const asked = ask({ id: "r-1", assignedTo: { name: "Maya", principalId: "p-me" } });
  const versions = [{ versionId: "v-5", textChange: true }, { versionId: "v-3", textChange: true }, { versionId: "v-1", textChange: true }];

  it("names the version on screen when it can be numbered", () => {
    const state = headerSignoffState({
      ...BASE,
      markers: [asked],
      askedToDecide: true,
      history: { versions, complete: true },
      currentVersionId: "v-5",
    });
    expect(state.currentOrdinal).toBe(3);
    expect(reviewLabel(state)).toBe("Review v3…");
  });

  it("#740: comments and the sign-off itself leave Review vN and the chip on one number", () => {
    // Newest first: Maya's approval, two comments, the ask, the one text.
    const annotated = [
      { versionId: "approval", textChange: false },
      { versionId: "c2", textChange: false },
      { versionId: "c1", textChange: false },
      { versionId: "ask", textChange: false },
      { versionId: "t1", textChange: true },
    ];
    const before = headerSignoffState({
      ...BASE,
      markers: [asked],
      askedToDecide: true,
      history: { versions: annotated.slice(1), complete: true },
      currentVersionId: "c2",
    });
    expect(reviewLabel(before)).toBe("Review v1…");
    // She approves: the pin is the document's version before her write (c2).
    const signed = approval({ id: "a-me", author: "Maya", principalId: "p-me", versionId: "c2" });
    const after = headerSignoffState({
      ...BASE,
      markers: [signed],
      history: { versions: annotated, complete: true },
      currentVersionId: "approval",
    });
    expect(after.chip?.ordinal).toBe(1);
    expect(after.currentOrdinal).toBe(1);
  });

  it("drops the number rather than guessing one", () => {
    const state = headerSignoffState({
      ...BASE,
      markers: [asked],
      askedToDecide: true,
      history: { versions, complete: false },
      currentVersionId: "v-5",
    });
    expect(state.currentOrdinal).toBeNull();
    expect(reviewLabel(state)).toBe("Review…");
  });

  it("names this document's newest capture when the read's HEAD moved on a sibling document", () => {
    // The read's versionId is the workspace-global HEAD; a sibling's capture
    // took it out of this document's history, but the content on screen is
    // still this document's newest version.
    const state = headerSignoffState({
      ...BASE,
      markers: [asked],
      askedToDecide: true,
      history: { versions, complete: true },
      currentVersionId: "head-moved-by-another-doc",
    });
    expect(state.currentOrdinal).toBe(versions.length);
    expect(reviewLabel(state)).toBe(`Review v${versions.length}…`);
  });

  it("is null when nothing is owed — no control is drawn", () => {
    // Addressed to SOMEONE ELSE, which is what "nothing is owed" has to mean
    // here since #406 F2: an open ask that names the viewer now lights the
    // demand for an `edit` holder even when the strict door refused the ref,
    // so reusing `asked` (addressed to Maya) would be asserting the absence of
    // a control that is deliberately present. The case under test is
    // `reviewLabel`'s null arm, and this fixture still reaches it.
    const forSomeoneElse = ask({ id: "r-raj", assignedTo: { name: "Raj", principalId: "p-raj" } });
    const state = headerSignoffState({ ...BASE, markers: [forSomeoneElse] });
    expect(state.reviewOwed).toBeNull();
    expect(reviewLabel(state)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #406 fix round 1 (F2): a NAME-ONLY ask lights the demand for an editor.
//
// `addresseeDecideRight` — the strict door — refuses a ref with no id, and
// rightly: a typed name is not a permission. But the header consumed that one
// boolean for BOTH questions it had to answer, so an editor who was asked by
// name saw the ask card in the panel and no "Review vN…" anywhere: the surface
// told them somebody was waiting and gave them nothing to press.
//
// The split: ADMISSION stays strict (`askedToDecide`), DISPLAY is loose. The
// loose arm is gated on `canDecide`, which for a viewer below `edit` is
// `askedToDecide` itself — so it can never manufacture a control for someone
// whose grant does not already admit them.
// ---------------------------------------------------------------------------

describe("headerSignoffState — a name-only ask (F2)", () => {
  const nameOnly = ask({ id: "r-name", assignedTo: { name: "Maya" } });

  it("does not turn a name-only ask into an asked demand for an editor", () => {
    const state = headerSignoffState({
      ...BASE,
      markers: [nameOnly],
      canDecide: true, // an `edit` grant
      askedToDecide: false, // the strict door refused the nameless ref
    });
    expect(state.reviewOwed).toBeNull();
    expect(reviewLabel(state)).toBeNull();
  });

  it("draws nothing for a comment-only grantee the strict door refused", () => {
    // `canDecide` is `canEditByCapability || askedToDecide` at the call site,
    // so both false is exactly a commenter named by hand. Being named must not
    // hand them a control the daemon would 403.
    const state = headerSignoffState({
      ...BASE,
      markers: [nameOnly],
      canDecide: false,
      askedToDecide: false,
    });
    expect(state.reviewOwed).toBeNull();
    expect(reviewLabel(state)).toBeNull();
  });

  it("does not raise an asked demand when several asks include only a name match", () => {
    const forSomeoneElse = ask({
      id: "r-other",
      assignedTo: { name: "Raj", principalId: "p-raj" },
      at: "2026-09-20T11:00:00.000Z",
    });
    const state = headerSignoffState({
      ...BASE,
      markers: [forSomeoneElse, nameOnly],
      canDecide: true,
      askedToDecide: false,
    });
    expect(state.reviewOwed).toBeNull();
  });

  it("leaves an editor with no ask naming them alone", () => {
    const forSomeoneElse = ask({ id: "r-other", assignedTo: { name: "Raj" } });
    const state = headerSignoffState({
      ...BASE,
      markers: [forSomeoneElse],
      canDecide: true,
      askedToDecide: false,
    });
    expect(state.reviewOwed).toBeNull();
  });
});

describe("headerSignoffState — a self-sent ask (F2, reversed for an editor by #1484)", () => {
  // `addresseeDecideRight` excludes the creator on purpose (#269: a self-sent
  // request would mint a verified approval for someone below `edit`), so
  // `askedToDecide` is false for one. Since #1484 the picker lists the asker
  // as "Me" — it is how an owner approves her own document — so for a viewer
  // whose own grant decides (`canDecide` with the door shut), an ask she
  // addressed to her own account BY ID is a demand. Below that grant it
  // stays none.
  const selfSent = (assignedTo: { name: string; principalId?: string }): Annotation =>
    marker({
      id: "r-self",
      type: "approval_request",
      author: "Maya",
      principalId: "p-me",
      timestamp: "2026-09-20T09:00:00.000Z",
      status: "open",
      payload: { contentHash: CURRENT },
      assignedTo,
    });

  it("is a demand for an editor who asked her own account", () => {
    const state = headerSignoffState({
      ...BASE,
      markers: [selfSent({ name: "Maya", principalId: "p-me" })],
      canDecide: true,
      askedToDecide: false,
    });
    expect(state.reviewOwed).toMatchObject({ kind: "asked", selfAsked: true });
  });

  it("is no demand for a viewer whose grant cannot decide", () => {
    const state = headerSignoffState({
      ...BASE,
      markers: [selfSent({ name: "Maya", principalId: "p-me" })],
      canDecide: false,
      askedToDecide: false,
    });
    expect(state.reviewOwed).toBeNull();
  });

  it("is no demand when it names her by a typed name only", () => {
    const state = headerSignoffState({
      ...BASE,
      markers: [selfSent({ name: "Maya" })],
      canDecide: true,
      askedToDecide: false,
    });
    expect(state.reviewOwed).toBeNull();
  });
});

// Issue #887 spec D10 ("an author must approve"): the chip is the AGGREGATE
// standing, not the newest decision by anyone.
describe("headerSignoffState — the chip waits for an author (#887 D10)", () => {
  const author = (over: { at?: string; contentHash?: string; versionId?: string } = {}): Annotation =>
    approval({ id: "a-dana", author: "Dana", principalId: "p-dana", ...over });
  const reviewer = (
    over: { at?: string; contentHash?: string; decision?: "approved" | "changes_requested"; versionId?: string } = {}
  ): Annotation =>
    approval({ id: "a-raj", author: "Raj", principalId: "p-raj", seat: "reviewer", ...over });

  it("an author's approval alone is 'approved'", () => {
    expect(headerSignoffState({ ...BASE, markers: [author()] }).chip).toMatchObject({
      kind: "approved",
      by: "Dana",
    });
  });

  it("a reviewer's approval alone is 'reviewed', never 'approved'", () => {
    const chip = headerSignoffState({ ...BASE, markers: [reviewer({ versionId: "v-9" })] }).chip;
    expect(chip).toMatchObject({ kind: "reviewed", by: "Raj", external: false, versionId: "v-9" });
  });

  it("an author's approval stays 'approved' when a reviewer approves LATER", () => {
    const state = headerSignoffState({
      ...BASE,
      markers: [
        author({ at: "2026-09-20T10:00:00.000Z", versionId: "v-author" }),
        reviewer({ at: "2026-09-21T10:00:00.000Z", versionId: "v-reviewer" }),
      ],
    });
    // The chip names the author's record, not the newer reviewer one.
    expect(state.chip).toMatchObject({
      kind: "approved",
      by: "Dana",
      at: "2026-09-20T10:00:00.000Z",
      versionId: "v-author",
    });
  });

  it("a reviewer's newest changes-requested still reads 'changes'", () => {
    const state = headerSignoffState({
      ...BASE,
      markers: [
        author({ at: "2026-09-20T10:00:00.000Z" }),
        reviewer({ at: "2026-09-21T10:00:00.000Z", decision: "changes_requested" }),
      ],
    });
    expect(state.chip).toMatchObject({ kind: "changes", by: "Raj" });
  });

  it("a stale author approval beside a current reviewer approval is 'reviewed'", () => {
    const state = headerSignoffState({
      ...BASE,
      markers: [
        author({ at: "2026-09-21T10:00:00.000Z", contentHash: OLD }),
        reviewer({ at: "2026-09-20T10:00:00.000Z" }),
      ],
    });
    expect(state.chip).toMatchObject({ kind: "reviewed", by: "Raj" });
  });

  it("an unstamped approval (every pre-change marker) counts as an author's", () => {
    const legacy = approval({ id: "a-old", author: "Lee", principalId: "p-lee" });
    expect(headerSignoffState({ ...BASE, markers: [legacy] }).chip?.kind).toBe("approved");
  });

  it("a stale reviewer-only record is 'outdated' and flagged as a reviewer's", () => {
    const chip = headerSignoffState({ ...BASE, markers: [reviewer({ contentHash: OLD })] }).chip;
    expect(chip).toMatchObject({ kind: "outdated", by: "Raj", reviewer: true });
  });

  it("a stale reviewer record yields to an older stale author record", () => {
    const chip = headerSignoffState({
      ...BASE,
      markers: [
        author({ at: "2026-09-19T10:00:00.000Z", contentHash: OLD }),
        reviewer({ at: "2026-09-20T10:00:00.000Z", contentHash: OLD }),
      ],
    }).chip;
    expect(chip).toMatchObject({ kind: "outdated", by: "Dana" });
    expect(chip?.reviewer).toBeUndefined();
  });

  it("a guest approval newer than an author's does not become the chip's record", () => {
    const guest = approval({
      id: "a-g",
      author: "Sol (guest)",
      principalId: GUEST_ID,
      at: "2026-09-22T10:00:00.000Z",
    });
    const chip = headerSignoffState({ ...BASE, markers: [author(), guest] }).chip;
    expect(chip).toMatchObject({ kind: "approved", by: "Dana", external: false });
  });
});

describe("headerSignoffState — the weakest signature (#741 D11)", () => {
  // Newest first, as the history panel lists them: v22 … v18 … v1.
  const versions = Array.from({ length: 22 }, (_, i) => ({ versionId: `v${22 - i}`, textChange: true }));
  const history = { versions, complete: true };
  const grace = approval({
    id: "a-grace",
    author: "Grace Okafor",
    principalId: "p-grace",
    contentHash: OLD,
    versionId: "v18",
    at: "2026-10-25T09:00:00.000Z",
  });
  const kenji = approval({
    id: "a-kenji",
    author: "Kenji Tanaka",
    principalId: "p-kenji",
    versionId: "v22",
    at: "2026-10-25T11:00:00.000Z",
  });

  it("a stale co-signer beside a current author approval gives Approved with outdated 1", () => {
    const chip = headerSignoffState({ ...BASE, markers: [grace, kenji], history }).chip;
    expect(chip).toMatchObject({ kind: "approved", by: "Kenji Tanaka", ordinal: 22 });
    expect(chip?.outdated).toEqual([{ by: "Grace Okafor", ordinal: 18, external: false }]);
  });

  it("a stale changes_requested is not counted", () => {
    const raj = approval({
      id: "a-raj",
      author: "Raj",
      principalId: "p-raj",
      decision: "changes_requested",
      contentHash: OLD,
      at: "2026-10-24T09:00:00.000Z",
    });
    const chip = headerSignoffState({ ...BASE, markers: [raj, kenji], history }).chip;
    expect(chip?.kind).toBe("approved");
    expect(chip?.outdated).toBeUndefined();
  });

  it("a stale guest or reviewer-seat approval counts — any seat, internal or external", () => {
    const guest = approval({ id: "a-g", author: "Elena Ruiz", principalId: GUEST_ID, contentHash: OLD });
    const rev = approval({ id: "a-r", author: "Raj", principalId: "p-raj", contentHash: OLD, seat: "reviewer" });
    const chip = headerSignoffState({ ...BASE, markers: [guest, rev, kenji] }).chip;
    expect(chip?.kind).toBe("approved");
    expect(chip?.outdated?.map((o) => [o.by, o.external])).toEqual([
      ["Elena Ruiz", true],
      ["Raj", false],
    ]);
  });

  it("the aggregate is unchanged: all-stale still reads outdated, with no count", () => {
    const staleKenji = approval({ id: "a-kenji", author: "Kenji Tanaka", principalId: "p-kenji", contentHash: OLD });
    const chip = headerSignoffState({ ...BASE, markers: [grace, staleKenji] }).chip;
    expect(chip?.kind).toBe("outdated");
    expect(chip?.outdated).toBeUndefined();
  });

  it("a reviewed chip counts a stale author approval beneath it", () => {
    const rev = approval({ id: "a-r", author: "Raj", principalId: "p-raj", seat: "reviewer" });
    const chip = headerSignoffState({ ...BASE, markers: [grace, rev] }).chip;
    expect(chip?.kind).toBe("reviewed");
    expect(chip?.outdated?.map((o) => o.by)).toEqual(["Grace Okafor"]);
  });

  it("lists outdated approvals newest first", () => {
    const raj = approval({ id: "a-raj", author: "Raj", principalId: "p-raj", contentHash: OLD, at: "2026-10-25T10:00:00.000Z" });
    const chip = headerSignoffState({ ...BASE, markers: [grace, raj, kenji] }).chip;
    expect(chip?.outdated?.map((o) => o.by)).toEqual(["Raj", "Grace Okafor"]);
  });

  it("a stale approval superseded by the same reviewer's current one is not counted", () => {
    const graceAgain = approval({ id: "a-grace-2", author: "Grace Okafor", principalId: "p-grace", at: "2026-10-25T12:00:00.000Z" });
    const chip = headerSignoffState({ ...BASE, markers: [grace, kenji, graceAgain] }).chip;
    expect(chip?.outdated).toBeUndefined();
  });

  it("the host's cross-tenant deciders mark a sentence external, and nothing else", () => {
    const chip = headerSignoffState({ ...BASE, markers: [grace, kenji], externalDeciders: ["p-grace"] }).chip;
    expect(chip?.kind).toBe("approved");
    expect(chip?.outdated).toEqual([{ by: "Grace Okafor", ordinal: null, external: true }]);
  });

  it("no evidence, no accusation: an empty contentHash counts nothing", () => {
    const chip = headerSignoffState({ ...BASE, contentHash: "", markers: [grace, kenji] }).chip;
    expect(chip?.outdated).toBeUndefined();
  });
});
