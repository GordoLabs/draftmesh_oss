// @vitest-environment jsdom
//
// The document header's sign-off controls (epic #406, Phase 0+1).
//
// This file replaces the header half of approval-controls.test.tsx. Every
// still-true invariant from that suite is carried over in the new component's
// terms; the ones that died are named in the comments where they died, because
// "the old test is gone" and "the rule is gone" have to be told apart.
//
// DEAD, and deliberately so:
//   - "renders Approve alone", "AC1: neither Request button exists",
//     "clicking Approve opens the confirming step", "disables Approve while
//     posting", "keeps Approve when canDecide is omitted (default true)" —
//     there is no unconditional Approve any more. Their replacement is the
//     first case below, which is this phase's whole thesis.
//   - The collapsed-record disclosure (`DECISION_STACK_COLLAPSE_AT`,
//     `Show record (N)`, `data-dm-decision-toggle`) — the record lives behind
//     the chip now, and the popover IS the disclosure. The summary LINE
//     survives, and I4 survives with it.
//   - `data-dm-signoff-asked-you` (#333's pill) — superseded by the Review
//     button and the popover headline, which name the same fact louder.
//   - "shows when the decision was recorded, formatted like a history row" —
//     REWRITTEN below for `formatRelativeTime` + the absolute date in `title`,
//     which is this phase's deliberate change of format.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import {
  DocSignoffControls,
  reviewLabel,
  signoffChipLabel,
} from "../src/ui/doc-signoff-controls";
import {
  ApprovalRecordPopover,
  decisionSummaryLine,
  recordRowLabel,
  type ApprovalRecordEntry,
} from "../src/ui/approval-record-popover";
import { signoffStanding, type Annotation, type PrincipalRef } from "@draftmesh/contracts";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";
import type { ApprovalOpState } from "../src/workspaces/approval-op-store";
import { act } from "@testing-library/react";
import { absoluteTimeTitle } from "../src/ui/relative-time";
import {
  seeChangesTarget,
  type CompareLoad,
  type CurrentRead,
  type SeeChangesTarget,
} from "../src/ui/signoff-compare";

afterEach(() => {
  cleanup();
});

// No jest-dom matchers are installed in this repo — plain DOM checks only.
function isDisabled(el: Element): boolean {
  return (el as HTMLButtonElement).disabled === true;
}

const CURRENT = "sha256:current";
const OLD = "sha256:old";

/**
 * Newest-first, so "v0" is the first version of the document (ordinal 1).
 * Every version changed the text, so each has its own number (#740 D1).
 */
const HISTORY = {
  versions: [
    { versionId: "v3", textChange: true },
    { versionId: "v2", textChange: true },
    { versionId: "v1", textChange: true },
    { versionId: "v0", textChange: true },
  ],
  complete: true,
};
/** The version on screen: the 4th of four. */
const CURRENT_VERSION = "v3";

const PRIYA: CurrentPrincipal = {
  principalId: "p-priya",
  displayName: "Priya",
  email: null,
  principalKind: "user",
};

function approvalMarker(over: {
  author: string;
  principalId: string;
  decision: "approved" | "changes_requested";
  contentHash: string;
  id?: string;
  timestamp?: string;
  versionId?: string | null;
  note?: string;
  /** #887 D10.2: the cloud host's Reviewer-seat stamp. */
  seat?: "reviewer";
}): Annotation {
  const versionId = over.versionId === undefined ? "v1" : over.versionId;
  return {
    type: "approval",
    id: over.id ?? `a-${over.principalId}`,
    author: over.author,
    principalId: over.principalId,
    principalKind: "user",
    timestamp: over.timestamp ?? "2026-09-12T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: {
      decision: over.decision,
      contentHash: over.contentHash,
      ...(versionId === null ? {} : { versionId }),
      ...(over.note !== undefined ? { note: over.note } : {}),
      ...(over.seat !== undefined ? { seat: over.seat } : {}),
    },
    spliceByteOffset: 0,
  };
}

function requestMarker(over: {
  id?: string;
  author: string;
  assignedTo?: PrincipalRef;
  status?: "open" | "resolved";
  note?: string;
  timestamp?: string;
}): Annotation {
  return {
    type: "approval_request",
    id: over.id ?? "r-1",
    author: over.author,
    principalId: "p-dana",
    principalKind: "user",
    timestamp: over.timestamp ?? "2026-09-13T10:00:00.000Z",
    status: over.status ?? "open",
    replies: [],
    payload: { contentHash: CURRENT, ...(over.note !== undefined ? { note: over.note } : {}) },
    spliceByteOffset: 0,
    ...(over.assignedTo !== undefined ? { assignedTo: over.assignedTo } : {}),
  };
}

/** A fixed clock two hours after every fixture timestamp's day, so the
 *  relative ages below are deterministic. */
const NOW = Date.parse("2026-09-12T12:00:00.000Z");

type Props = ComponentProps<typeof DocSignoffControls>;

function baseProps(over: Partial<Props> = {}): Props {
  return {
    markers: [],
    contentHash: CURRENT,
    self: PRIYA,
    canDecide: true,
    askedToDecide: false,
    opState: { status: "idle" },
    onDecide: () => {},
    mode: "view",
    dismissKey: "ws-1|spec.md",
    history: HISTORY,
    currentVersionId: CURRENT_VERSION,
    now: NOW,
    ...over,
  };
}

function renderControls(over: Partial<Props> = {}) {
  const props = baseProps(over);
  const utils = render(<DocSignoffControls {...props} />);
  return {
    ...utils,
    update: (next: Partial<Props>) =>
      utils.rerender(<DocSignoffControls {...baseProps({ ...over, ...next })} />),
  };
}

function chip(): HTMLButtonElement | null {
  return document.querySelector("[data-dm-signoff-chip]");
}
function reviewButton(): HTMLButtonElement | null {
  return document.querySelector("[data-dm-signoff-review]");
}
function reviewPopover(): HTMLElement | null {
  return document.querySelector("[data-dm-review-popover]");
}
function recordPopover(): HTMLElement | null {
  return document.querySelector("[data-dm-approval-record]");
}
function badgeLabels(): string[] {
  return [...document.querySelectorAll("[data-dm-approval-badge]")].map(
    (el) => el.firstElementChild?.firstElementChild?.textContent ?? ""
  );
}
function summaryText(): string | null {
  return document.querySelector("[data-dm-decision-summary]")?.textContent ?? null;
}

const APPROVED_BY_DANA = approvalMarker({
  author: "Dana",
  principalId: "p-dana",
  decision: "approved",
  contentHash: CURRENT,
});

// ---------------------------------------------------------------------------
// The thesis: demand, not permission.
// ---------------------------------------------------------------------------

describe("DocSignoffControls — a decision control is drawn on DEMAND (#406)", () => {
  it("shows an editor with no open ask and no stale approval the chip and NOTHING else", () => {
    // The replacement for every "renders Approve" case in the old suite.
    // Priya may decide; nobody has asked her, and her own record is not in
    // question. The header states the document's standing and stops there.
    renderControls({ markers: [APPROVED_BY_DANA], canDecide: true, askedToDecide: false });
    expect(chip()).toBeTruthy();
    expect(reviewButton()).toBeNull();
    // The chip is a button too ("Approved · v2"), so the absence is asserted
    // on the decision arms themselves, not on a name pattern.
    expect(document.querySelector("[data-dm-approval-confirm-button]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Request changes" })).toBeNull();
    expect(reviewPopover()).toBeNull();
  });

  it("draws nothing at all on a document with no sign-off record and no demand", () => {
    // Not "not approved" — that is a claim nobody made.
    const { container } = renderControls({ markers: [] });
    expect(container.querySelector("[data-dm-signoff-controls]")).toBeNull();
    expect(chip()).toBeNull();
    expect(reviewButton()).toBeNull();
  });

  it("draws Review when an open ask admits the viewer", () => {
    renderControls({
      markers: [requestMarker({ author: "Dana", assignedTo: { name: "Priya", principalId: "p-priya" } })],
      askedToDecide: true,
    });
    expect(reviewButton()?.textContent).toBe("Review v4…");
  });

  it("draws Review when the viewer's own approval has gone stale", () => {
    renderControls({
      markers: [
        approvalMarker({
          author: "Priya",
          principalId: "p-priya",
          decision: "approved",
          contentHash: OLD,
        }),
      ],
      canDecide: true,
      askedToDecide: false,
    });
    expect(reviewButton()?.textContent).toBe("Review v4…");
    expect(chip()?.getAttribute("data-dm-signoff-chip")).toBe("outdated");
  });

  it("draws no Review for a stale record that is someone ELSE's", () => {
    // Only the reviewer whose own signature no longer describes the document
    // is owed anything by it.
    renderControls({
      markers: [
        approvalMarker({ author: "Dana", principalId: "p-dana", decision: "approved", contentHash: OLD }),
      ],
    });
    expect(chip()?.getAttribute("data-dm-signoff-chip")).toBe("outdated");
    expect(reviewButton()).toBeNull();
  });

  it("draws no Review for a stale approval the viewer may no longer act on (capability)", () => {
    // Ported from #205: a capped control is not applicable, not unavailable —
    // hidden, never disabled.
    renderControls({
      markers: [
        approvalMarker({ author: "Priya", principalId: "p-priya", decision: "approved", contentHash: OLD }),
      ],
      canDecide: false,
    });
    expect(reviewButton()).toBeNull();
    // ...but the RECORD is not gated: everyone who can read the document can
    // read who signed off on it.
    expect(chip()).toBeTruthy();
    fireEvent.click(chip()!);
    expect(badgeLabels()).toEqual(["Approved by you"]);
  });

  it("draws no Review for a RESOLVED ask — it has been answered", () => {
    // Ported from #333. `askedToDecide` is the caller's door predicate; with
    // no OPEN ask behind it there is no request this control could name, so it
    // falls through rather than claiming one.
    renderControls({
      markers: [
        requestMarker({
          author: "Dana",
          assignedTo: { name: "Priya", principalId: "p-priya" },
          status: "resolved",
        }),
      ],
      askedToDecide: true,
    });
    expect(reviewButton()).toBeNull();
  });

  it("re-exports reviewLabel for the header, which draws the overflow row from it", () => {
    expect(
      reviewLabel({
        chip: null,
        reviewOwed: { kind: "stale", approval: APPROVED_BY_DANA, decision: "approved" },
        openAsks: [],
        myLastApproval: APPROVED_BY_DANA,
        currentOrdinal: 41,
      })
    ).toBe("Review v41…");
    expect(
      reviewLabel({ chip: null, reviewOwed: null, openAsks: [], myLastApproval: null, currentOrdinal: 41 })
    ).toBeNull();
  });

  it("hands the verb to the overflow in Edit mode instead of drawing it", () => {
    const asked = {
      markers: [requestMarker({ author: "Dana", assignedTo: { name: "Priya", principalId: "p-priya" } })],
      askedToDecide: true,
    };
    const { update } = renderControls(asked);
    expect(reviewButton()).toBeTruthy();
    update({ mode: "edit" });
    expect(reviewButton()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The state chip.
// ---------------------------------------------------------------------------

describe("DocSignoffControls — the state chip", () => {
  it("prints the board's three chip words", () => {
    expect(
      signoffChipLabel({ kind: "approved", versionId: "v1", ordinal: 41, by: "Dana", at: null, external: false })
    ).toBe("Approved · v41");
    expect(
      signoffChipLabel({ kind: "outdated", versionId: "v1", ordinal: 41, by: "Dana", at: null, external: false })
    ).toBe("Approved (outdated) · v41");
    // No version on a request for changes: pinning it to a number invites the
    // reader to think a later version answered it.
    expect(
      signoffChipLabel({ kind: "changes", versionId: "v1", ordinal: 41, by: "Dana", at: null, external: false })
    ).toBe("Changes requested");
  });

  it("omits the version rather than guessing when the history cannot number it", () => {
    expect(
      signoffChipLabel({ kind: "approved", versionId: "v1", ordinal: null, by: null, at: null, external: false })
    ).toBe("Approved");
  });

  it("renders each kind with its own colour family and no other", () => {
    const { update } = renderControls({ markers: [APPROVED_BY_DANA] });
    expect(chip()!.textContent).toBe("Approved · v2");
    expect(chip()!.className).toContain("emerald");
    update({
      markers: [
        approvalMarker({ author: "Dana", principalId: "p-dana", decision: "changes_requested", contentHash: CURRENT }),
      ],
    });
    expect(chip()!.textContent).toBe("Changes requested");
    expect(chip()!.className).toContain("amber");
  });

  it("asks the host for the rest of the history ONCE per versionId, and never again on a re-render", () => {
    const onNeedHistory = vi.fn();
    const partial = { versions: [{ versionId: "v3" }, { versionId: "v1" }], complete: false };
    const { update } = renderControls({
      markers: [APPROVED_BY_DANA],
      history: partial,
      onNeedHistory,
    });
    // No number is guessed while the history is incomplete.
    expect(chip()!.textContent).toBe("Approved");
    expect(onNeedHistory).toHaveBeenCalledTimes(1);
    // A host that re-renders when the fetch lands — with the history STILL
    // incomplete — must not ask again, or the two loop against each other.
    update({ history: { versions: [...partial.versions, { versionId: "v0" }], complete: false } });
    expect(onNeedHistory).toHaveBeenCalledTimes(1);
    // Complete at last: the ordinal appears and nothing further is asked for.
    update({ history: HISTORY });
    expect(chip()!.textContent).toBe("Approved · v2");
    expect(onNeedHistory).toHaveBeenCalledTimes(1);
  });

  it("asks nothing when the ordinal is already known", () => {
    const onNeedHistory = vi.fn();
    renderControls({ markers: [APPROVED_BY_DANA], onNeedHistory });
    expect(onNeedHistory).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The review popover, as the header composes it.
// ---------------------------------------------------------------------------

const ASKED_PROPS: Partial<Props> = {
  markers: [
    requestMarker({
      author: "Dana Whitfield",
      assignedTo: { name: "Priya", principalId: "p-priya" },
      note: "Legal review, section 3",
    }),
  ],
  askedToDecide: true,
};

const STALE_PROPS: Partial<Props> = {
  markers: [
    approvalMarker({
      author: "Priya",
      principalId: "p-priya",
      decision: "approved",
      contentHash: OLD,
      versionId: "v0",
    }),
  ],
  canDecide: true,
};

describe("DocSignoffControls — same text as vK (#740 D9) and also edited this text (D13)", () => {
  /** Newest first: v3 (Kenji's pin, the approval write), v2 (text), v1 (text), v0 (root). */
  const FLAGGED = {
    versions: [
      { versionId: "v3", textChange: false, principalId: "p-grace" },
      { versionId: "v2", textChange: true, principalId: "p-grace" },
      { versionId: "v1", textChange: true, principalId: "p-priya" },
      { versionId: "v0", textChange: true, principalId: "p-dana" },
    ],
    complete: true,
  };
  const GRACE = approvalMarker({ author: "Grace", principalId: "p-grace", decision: "approved", contentHash: CURRENT, versionId: "v2" });
  const KENJI = approvalMarker({ author: "Kenji", principalId: "p-kenji", decision: "approved", contentHash: CURRENT, versionId: "v3" });
  const rowOf = (author: string): Element =>
    [...document.querySelectorAll("[data-dm-approval-badge]")].find((el) => el.textContent?.includes(author))!;

  it("two standing approvals with equal contentHash at different texts read v3 and v4 · same text as v3", () => {
    // Four texts: the wording returned to what Grace signed (A→B→A), so the
    // two pins carry one hash at two numbers. Only the hashes can show that.
    renderControls({ markers: [GRACE, KENJI] });
    fireEvent.click(chip()!);
    expect(rowOf("Kenji").querySelector("[data-dm-approval-version]")!.textContent).toBe("· v4");
    expect(rowOf("Kenji").querySelector("[data-dm-approval-same-text]")!.textContent).toBe("· same text as v3");
    expect(rowOf("Grace").querySelector("[data-dm-approval-same-text]")).toBeNull();
  });

  it("#740 D1: co-signers of one text a comment apart both read v3, with no clause", () => {
    // Kenji's pin (v3) is an annotation on the text Grace signed (v2).
    renderControls({ markers: [GRACE, KENJI], history: FLAGGED });
    expect(chip()!.textContent).toBe("Approved · v3");
    fireEvent.click(chip()!);
    expect(rowOf("Kenji").querySelector("[data-dm-approval-version]")!.textContent).toBe("· v3");
    expect(rowOf("Grace").querySelector("[data-dm-approval-version]")!.textContent).toBe("· v3");
    expect(document.querySelector("[data-dm-approval-same-text]")).toBeNull();
  });

  it("#740 D1: a history item without the text flag numbers nothing", () => {
    const unflagged = { versions: [{ versionId: "v3" }, ...FLAGGED.versions.slice(1)], complete: true };
    renderControls({ markers: [GRACE], history: unflagged });
    expect(chip()!.textContent).toBe("Approved");
    fireEvent.click(chip()!);
    expect(document.querySelector("[data-dm-approval-version]")).toBeNull();
  });

  it("prints no clause without a number to qualify", () => {
    renderControls({ markers: [GRACE, KENJI], history: { versions: HISTORY.versions, complete: false } });
    fireEvent.click(chip()!);
    expect(document.querySelector("[data-dm-approval-same-text]")).toBeNull();
  });

  it("also edited this text needs a complete flagged list and the decider's own commit", () => {
    renderControls({ markers: [GRACE, KENJI], history: FLAGGED });
    fireEvent.click(chip()!);
    expect(rowOf("Grace").querySelector("[data-dm-approval-also-edited]")!.textContent).toBe("· also edited this text");
    expect(rowOf("Kenji").querySelector("[data-dm-approval-also-edited]")).toBeNull();
    cleanup();
    renderControls({ markers: [GRACE], history: { versions: HISTORY.versions, complete: true } });
    fireEvent.click(chip()!);
    expect(document.querySelector("[data-dm-approval-also-edited]")).toBeNull();
  });

  it("matches the viewer's own row under either id form", () => {
    // The stamp carries the WorkOS id; the commit carries the principal row id.
    const self: CurrentPrincipal = { ...PRIYA, principalId: "user_priya", aliases: ["p-priya"] };
    const mine = approvalMarker({ author: "Priya", principalId: "user_priya", decision: "approved", contentHash: CURRENT, versionId: "v2" });
    renderControls({ markers: [mine], self, history: FLAGGED });
    fireEvent.click(chip()!);
    expect(document.querySelector("[data-dm-approval-also-edited]")).toBeTruthy();
  });

  it("tells the decider first: You edited this text (v2).", () => {
    renderControls({ ...ASKED_PROPS, history: FLAGGED });
    fireEvent.click(reviewButton()!);
    expect(document.querySelector("[data-dm-review-self-edited]")!.textContent).toBe("You edited this text (v2).");
    cleanup();
    renderControls(ASKED_PROPS);
    fireEvent.click(reviewButton()!);
    expect(document.querySelector("[data-dm-review-self-edited]")).toBeNull();
  });
});

describe("DocSignoffControls — the review popover", () => {
  it("opens from the Review button, with the asked headline and the requester's note", () => {
    renderControls(ASKED_PROPS);
    expect(reviewPopover()).toBeNull();
    fireEvent.click(reviewButton()!);
    expect(screen.getByText("Dana Whitfield asked you to sign off on v4")).toBeTruthy();
    expect(document.querySelector("[data-dm-review-sub]")?.textContent).toBe(
      "Legal review, section 3"
    );
    expect(reviewButton()!.getAttribute("aria-expanded")).toBe("true");
  });

  it("names the viewer's OWN approved version in the stale headline", () => {
    // v0 is ordinal 1 of four; the document is on v3, ordinal 4.
    renderControls(STALE_PROPS);
    fireEvent.click(reviewButton()!);
    expect(screen.getByText("Your approval of v1 no longer covers v4")).toBeTruthy();
  });

  it("carries the typed note into onDecide and closes", () => {
    const onDecide = vi.fn();
    renderControls({ ...ASKED_PROPS, onDecide });
    fireEvent.click(reviewButton()!);
    fireEvent.change(document.querySelector("[data-dm-approval-note-input]")!, {
      target: { value: "  ship it  " },
    });
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([["approved", "ship it"]]);
    expect(reviewPopover()).toBeNull();
  });

  it("sends Request changes through the same arm", () => {
    const onDecide = vi.fn();
    renderControls({ ...ASKED_PROPS, onDecide });
    fireEvent.click(reviewButton()!);
    fireEvent.click(document.querySelector("[data-dm-review-request-changes]")!);
    expect(onDecide.mock.calls).toEqual([["changes_requested"]]);
  });

  it("is dead while the write is in flight", () => {
    const posting: ApprovalOpState = { status: "posting", ws: "w", path: "p.md", decision: "approved" };
    const { update } = renderControls(ASKED_PROPS);
    fireEvent.click(reviewButton()!);
    update({ opState: posting });
    expect(isDisabled(document.querySelector("[data-dm-approval-confirm-button]")!)).toBe(true);
  });

  it("opens on a NEW POSITIVE openReviewNonce — the Edit-mode overflow's door", () => {
    const { update } = renderControls({ ...ASKED_PROPS, mode: "edit", openReviewNonce: 0 });
    expect(reviewButton()).toBeNull();
    expect(reviewPopover()).toBeNull();
    update({ openReviewNonce: 1 });
    expect(reviewPopover()).toBeTruthy();
  });

  it("does not open on a nonce that was already set at mount", () => {
    renderControls({ ...ASKED_PROPS, openReviewNonce: 7 });
    expect(reviewPopover()).toBeNull();
  });

  it("never opens an empty decision panel when nothing is owed", () => {
    const { update } = renderControls({ markers: [APPROVED_BY_DANA], openReviewNonce: 0 });
    update({ openReviewNonce: 1 });
    expect(reviewPopover()).toBeNull();
  });

  it("closes on Escape", () => {
    renderControls(ASKED_PROPS);
    fireEvent.click(reviewButton()!);
    fireEvent.keyDown(reviewPopover()!, { key: "Escape" });
    expect(reviewPopover()).toBeNull();
  });

  it("closes on a click outside, and stays open for a click inside", () => {
    renderControls(ASKED_PROPS);
    fireEvent.click(reviewButton()!);
    fireEvent.mouseDown(document.querySelector("[data-dm-approval-note-input]")!);
    expect(reviewPopover()).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(reviewPopover()).toBeNull();
  });

  it("closes whenever dismissKey changes", () => {
    const { update } = renderControls(ASKED_PROPS);
    fireEvent.click(reviewButton()!);
    expect(reviewPopover()).toBeTruthy();
    update({ dismissKey: "ws-1|other.md" });
    expect(reviewPopover()).toBeNull();
  });

  it("drops the open panel when the demand ends, and does not reopen it unasked", () => {
    // Ported from #274's "drops a pending confirming step when the right ends".
    // The admitting request is answered or cancelled by someone else; the
    // panel must not outlive it and reappear with its old sentence.
    const { update } = renderControls(ASKED_PROPS);
    fireEvent.click(reviewButton()!);
    expect(reviewPopover()).toBeTruthy();
    // BOTH doors, since #406 F2: the ask names Priya by id, so an `edit`
    // holder keeps the demand on her own grant even after the addressee door
    // shuts. "The right ended" is both of them ending — which is what a
    // lowered grant on an answered ask actually looks like.
    update({ askedToDecide: false, canDecide: false });
    expect(reviewPopover()).toBeNull();
    update({ askedToDecide: true, canDecide: true });
    expect(reviewPopover()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The decision's outcome.
// ---------------------------------------------------------------------------

describe("DocSignoffControls — the decision outcome", () => {
  function failed(): ApprovalOpState {
    return {
      status: "failed",
      ws: "w",
      path: "p.md",
      decision: "approved",
      failure: { kind: "unreachable" },
    };
  }

  it("reopens with the note intact when the write fails, and clears it once one lands", () => {
    // marker-op-store's invariant: composed text is never discarded.
    const { update } = renderControls(ASKED_PROPS);
    fireEvent.click(reviewButton()!);
    fireEvent.change(document.querySelector("[data-dm-approval-note-input]")!, {
      target: { value: "one nit" },
    });
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    expect(reviewPopover()).toBeNull();

    update({ opState: failed() });
    expect(reviewPopover()).toBeTruthy();
    expect(
      (document.querySelector("[data-dm-approval-note-input]") as HTMLTextAreaElement).value
    ).toBe("one nit");
    expect(document.querySelector("[data-dm-approval-failed]")?.textContent).toContain(
      "Couldn't reach the server"
    );

    // Retry, and this time it lands: the panel closes and the note is gone.
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    update({
      opState: {
        status: "succeeded",
        ws: "w",
        path: "p.md",
        decision: "approved",
        versionId: "v3",
        contentHash: CURRENT,
      },
    });
    expect(reviewPopover()).toBeNull();
    expect(screen.getByText("Approval recorded")).toBeTruthy();
    // Reopening starts from an empty note.
    fireEvent.click(reviewButton()!);
    expect(
      (document.querySelector("[data-dm-approval-note-input]") as HTMLTextAreaElement).value
    ).toBe("");
  });

  it("never reopens for a decision made on an ask CARD (#333 verify round 1)", () => {
    // The op state is SHARED. A card's failed approval must not reopen a panel
    // HERE, carrying a note composed for something else.
    const { update } = renderControls(ASKED_PROPS);
    expect(reviewPopover()).toBeNull();
    update({ opState: failed() });
    expect(reviewPopover()).toBeNull();
  });

  it("does not consume the latch on the posting transition (#333 verify round 2)", () => {
    // `submit` sets {status:"posting"} synchronously, before its first await:
    // consuming the latch there would strand every real outcome after it.
    const { update } = renderControls(ASKED_PROPS);
    fireEvent.click(reviewButton()!);
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    update({ opState: { status: "posting", ws: "w", path: "p.md", decision: "approved" } });
    expect(reviewPopover()).toBeNull();
    update({ opState: failed() });
    expect(reviewPopover()).toBeTruthy();
  });

  it("announces a changes-requested decision made anywhere on the document", () => {
    renderControls({
      markers: [APPROVED_BY_DANA],
      opState: {
        status: "succeeded",
        ws: "w",
        path: "p.md",
        decision: "changes_requested",
        versionId: "v3",
        contentHash: CURRENT,
      },
    });
    expect(screen.getByText("Changes requested")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// The record, behind the chip.
// ---------------------------------------------------------------------------

describe("DocSignoffControls — the approval record popover", () => {
  it("opens and closes from the chip", () => {
    renderControls({ markers: [APPROVED_BY_DANA] });
    expect(recordPopover()).toBeNull();
    fireEvent.click(chip()!);
    expect(recordPopover()).toBeTruthy();
    expect(chip()!.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(chip()!);
    expect(recordPopover()).toBeNull();
  });

  it("closes on Escape, an outside click and a dismissKey change", () => {
    const { update } = renderControls({ markers: [APPROVED_BY_DANA] });
    fireEvent.click(chip()!);
    fireEvent.keyDown(recordPopover()!, { key: "Escape" });
    expect(recordPopover()).toBeNull();

    fireEvent.click(chip()!);
    fireEvent.mouseDown(document.body);
    expect(recordPopover()).toBeNull();

    fireEvent.click(chip()!);
    update({ dismissKey: "ws-1|other.md" });
    expect(recordPopover()).toBeNull();
  });

  // AC6, ported: two reviewers are never reduced to one verdict.
  it("shows two DIFFERENT reviewers' mixed decisions side by side", () => {
    renderControls({
      markers: [
        APPROVED_BY_DANA,
        approvalMarker({ author: "Raj", principalId: "p-raj", decision: "changes_requested", contentHash: CURRENT }),
      ],
    });
    fireEvent.click(chip()!);
    expect(screen.getByText("Approved by Dana")).toBeTruthy();
    expect(screen.getByText("Changes requested by Raj")).toBeTruthy();
  });

  // AC4, ported.
  it("marks a decision pinned to older bytes as stale, and never on no evidence", () => {
    const stale = approvalMarker({
      author: "Dana",
      principalId: "p-dana",
      decision: "approved",
      contentHash: OLD,
    });
    const { update } = renderControls({ markers: [stale] });
    fireEvent.click(chip()!);
    expect(screen.getByText(/content changed since/)).toBeTruthy();
    // contentHash "" means an older daemon gave us nothing to compare against.
    update({ contentHash: "" });
    expect(document.querySelector("[data-dm-approval-stale]")?.getAttribute("data-dm-approval-stale")).toBe(
      "false"
    );
  });

  // Issue #45 T1, REWRITTEN: the format changed from formatWhen to a relative
  // age with the absolute date in `title`.
  it("prints a relative age with the exact moment in its title", () => {
    renderControls({ markers: [APPROVED_BY_DANA] });
    fireEvent.click(chip()!);
    const when = document.querySelector("[data-dm-approval-when]")!;
    // The fixture decided at 10:00 and NOW is 12:00 the same day.
    expect(when.textContent).toBe("· 2h");
    // #740 D12: the title is the full moment with its zone, not "2 hours ago".
    expect(when.getAttribute("title")).toBe(absoluteTimeTitle(APPROVED_BY_DANA.timestamp));
    expect(when.getAttribute("title")).toMatch(/^\w{3} \d{1,2} Sep 2026, \d\d:\d\d \S+/);
  });

  // Issue #45 T1, ported unchanged.
  it("shows the version number from a complete history and never the opaque id", () => {
    renderControls({ markers: [APPROVED_BY_DANA] });
    fireEvent.click(chip()!);
    expect(document.querySelector("[data-dm-approval-version]")!.textContent).toBe("· v2");
    // The opaque versionId never reaches the DOM.
    expect(document.body.innerHTML).not.toContain("v1");
  });

  it("omits the version number on an incomplete history rather than guessing", () => {
    renderControls({
      markers: [APPROVED_BY_DANA],
      history: { versions: [{ versionId: "v3" }, { versionId: "v1" }], complete: false },
    });
    fireEvent.click(chip()!);
    expect(document.querySelector("[data-dm-approval-version]")).toBeNull();
  });

  it("renders the note as visible text, not a tooltip", () => {
    renderControls({
      markers: [
        approvalMarker({
          author: "Dana",
          principalId: "p-dana",
          decision: "approved",
          contentHash: CURRENT,
          note: "LGTM with the caveat on §2",
        }),
      ],
    });
    fireEvent.click(chip()!);
    expect(screen.getByText("LGTM with the caveat on §2")).toBeTruthy();
  });

  // #276 D5, ported verbatim in the new component's terms.
  it("the view affordance names what it opens, and routes the pinned versionId to the handler only", () => {
    const onView = vi.fn();
    renderControls({
      markers: [
        approvalMarker({ id: "a1", author: "Ann", principalId: "p-ann", decision: "approved", contentHash: CURRENT, versionId: "v1" }),
        approvalMarker({ id: "a2", author: "Bo", principalId: "p-bo", decision: "changes_requested", contentHash: CURRENT, versionId: "v1" }),
      ],
      onViewApprovedVersion: onView,
    });
    fireEvent.click(chip()!);
    expect(screen.getByRole("button", { name: "View approved version" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View that version" }));
    expect(onView.mock.calls).toEqual([["v1"]]);
  });

  it("hides the view affordance when the marker pins no versionId", () => {
    renderControls({
      markers: [
        approvalMarker({ author: "Dana", principalId: "p-dana", decision: "approved", contentHash: CURRENT, versionId: null }),
      ],
      onViewApprovedVersion: () => {},
    });
    fireEvent.click(chip()!);
    expect(document.querySelector("[data-dm-approval-view-version]")).toBeNull();
  });

  it("surfaces a failed approved-version fetch as an inline status", () => {
    renderControls({ markers: [APPROVED_BY_DANA], viewVersionFailed: true });
    fireEvent.click(chip()!);
    expect(screen.getByText("Could not load the approved version.")).toBeTruthy();
  });

  // #276 D6, ported.
  it("says 'you' on the viewer's own decision, and never on a display-name match alone", () => {
    const { update } = renderControls({
      markers: [approvalMarker({ author: "Priya", principalId: "p-priya", decision: "approved", contentHash: CURRENT })],
    });
    fireEvent.click(chip()!);
    expect(screen.getByText("Approved by you")).toBeTruthy();

    // A different principal who happens to be labelled "Priya" is NOT you.
    update({
      markers: [approvalMarker({ author: "Priya", principalId: "p-other", decision: "approved", contentHash: CURRENT })],
    });
    expect(screen.getByText("Approved by Priya")).toBeTruthy();
    expect(screen.queryByText("Approved by you")).toBeNull();
  });

  it("keeps naming the author on an unstamped marker, with a matching name and an identity loaded", () => {
    const marker = approvalMarker({ author: "Priya", principalId: "p-priya", decision: "approved", contentHash: CURRENT });
    delete (marker as { principalId?: string }).principalId;
    renderControls({ markers: [marker] });
    fireEvent.click(chip()!);
    expect(screen.getByText("Approved by Priya")).toBeTruthy();
  });

  // ADR-008 Amendment §B, ported.
  it("labels a decider the host reports as external, and a guest stamp regardless", () => {
    renderControls({
      markers: [
        approvalMarker({ id: "a1", author: "Outside Counsel", principalId: "p-outside", decision: "approved", contentHash: CURRENT }),
        approvalMarker({ id: "a2", author: "Elena", principalId: "gl_01LINK_abc", decision: "changes_requested", contentHash: CURRENT }),
        approvalMarker({ id: "a3", author: "Dana", principalId: "p-dana", decision: "approved", contentHash: CURRENT }),
      ],
      externalDeciders: ["p-outside"],
    });
    fireEvent.click(chip()!);
    expect(screen.getByText("Approved (external) by Outside Counsel")).toBeTruthy();
    expect(screen.getByText("Changes requested (external) by Elena")).toBeTruthy();
    expect(screen.getByText("Approved by Dana")).toBeTruthy();
    // Dana's internal approval stands — nothing is awaited.
    expect(document.querySelector("[data-dm-signoff-standing]")).toBeNull();
  });

  it("says 'Awaiting an internal sign-off' when the only approvals are external", () => {
    renderControls({
      markers: [
        approvalMarker({ id: "a1", author: "Outside Counsel", principalId: "p-outside", decision: "approved", contentHash: CURRENT }),
        approvalMarker({ id: "a2", author: "Elena", principalId: "gl_01LINK_abc", decision: "approved", contentHash: CURRENT }),
      ],
      externalDeciders: ["p-outside"],
    });
    fireEvent.click(chip()!);
    const standing = document.querySelector("[data-dm-signoff-standing]");
    expect(standing?.getAttribute("data-dm-signoff-standing")).toBe("awaiting_internal");
    expect(standing?.textContent).toBe("Awaiting an internal sign-off");
  });

  it("without the host's list (local daemon) nobody but a guest stamp is external", () => {
    renderControls({ markers: [APPROVED_BY_DANA] });
    fireEvent.click(chip()!);
    expect(screen.getByText("Approved by Dana")).toBeTruthy();
    expect(document.querySelector("[data-dm-signoff-standing]")).toBeNull();
  });

  // #276 D1/D3, ported. The stale row is a request for changes: a stale
  // APPROVAL beside a current one is the chip's "· 1 outdated" and is listed
  // first (#741 D11, "the weakest signature" describe below).
  it("keeps ONE standing decision per reviewer, and orders current before stale", () => {
    renderControls({
      markers: [
        approvalMarker({ id: "old", author: "Dana", principalId: "p-dana", decision: "changes_requested", contentHash: OLD, timestamp: "2026-09-10T10:00:00.000Z" }),
        approvalMarker({ id: "new", author: "Dana", principalId: "p-dana", decision: "approved", contentHash: CURRENT, timestamp: "2026-09-12T10:00:00.000Z" }),
        approvalMarker({ id: "stale", author: "Raj", principalId: "p-raj", decision: "changes_requested", contentHash: OLD, timestamp: "2026-09-12T11:00:00.000Z" }),
      ],
    });
    fireEvent.click(chip()!);
    expect(badgeLabels()).toEqual(["Approved by Dana", "Changes requested by Raj"]);
    expect(
      [...document.querySelectorAll("[data-dm-approval-stale]")].map((el) =>
        el.getAttribute("data-dm-approval-stale")
      )
    ).toEqual(["false", "true"]);
  });

  it("leads with the summary line over the very rows it counts", () => {
    renderControls({
      markers: [
        approvalMarker({ id: "a1", author: "Ann", principalId: "p-ann", decision: "approved", contentHash: CURRENT }),
        approvalMarker({ id: "a2", author: "Bo", principalId: "p-bo", decision: "approved", contentHash: OLD }),
        approvalMarker({ id: "a3", author: "Cy", principalId: "p-cy", decision: "changes_requested", contentHash: CURRENT }),
        approvalMarker({ id: "a4", author: "Di", principalId: "p-di", decision: "approved", contentHash: CURRENT }),
      ],
      externalDeciders: ["p-di"],
    });
    fireEvent.click(chip()!);
    expect(summaryText()).toBe(
      "2 approved · 1 approved (external) · 1 changes requested · 1 on earlier versions"
    );
    // The popover IS the disclosure — every row is visible at once, and the
    // old "Show record (N)" toggle is gone with it.
    expect(document.querySelectorAll("[data-dm-approval-badge]").length).toBe(4);
    expect(document.querySelector("[data-dm-decision-toggle]")).toBeNull();
  });

  it("ignores non-approval markers", () => {
    renderControls({
      markers: [
        APPROVED_BY_DANA,
        requestMarker({ author: "Dana" }),
        {
          type: "comment",
          id: "c1",
          author: "Dana",
          status: "open",
          replies: [],
          payload: { text: "hi" },
          spliceByteOffset: 0,
        } satisfies Annotation,
      ],
    });
    fireEvent.click(chip()!);
    expect(document.querySelectorAll("[data-dm-approval-badge]").length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// decisionSummaryLine's grammar (#276 D4), ported with the function.
// ---------------------------------------------------------------------------

describe("decisionSummaryLine", () => {
  const approved = { decision: "approved" as const, external: false, stale: false };
  const externalApproved = { decision: "approved" as const, external: true, stale: false };
  const changes = { decision: "changes_requested" as const, external: false, stale: false };

  it("omits every zero-count part — an empty record is an empty line", () => {
    expect(decisionSummaryLine({ approvals: [], standing: "none" })).toBe("");
  });

  it("names internal and external approvals separately, and changes requested together", () => {
    expect(
      decisionSummaryLine({
        approvals: [
          approved,
          externalApproved,
          changes,
          { decision: "changes_requested", external: true, stale: false },
        ],
        standing: "approved",
      })
    ).toBe("1 approved · 1 approved (external) · 2 changes requested");
  });

  it("says 'all', a count, or nothing about earlier versions", () => {
    expect(
      decisionSummaryLine({ approvals: [{ ...approved, stale: true }], standing: "none" })
    ).toBe("1 approved · all on earlier versions");
    expect(
      decisionSummaryLine({ approvals: [approved, { ...approved, stale: true }], standing: "approved" })
    ).toBe("2 approved · 1 on earlier versions");
    expect(decisionSummaryLine({ approvals: [approved], standing: "approved" })).toBe("1 approved");
  });

  it("appends the awaiting clause last", () => {
    expect(
      decisionSummaryLine({ approvals: [externalApproved], standing: "awaiting_internal" })
    ).toBe("1 approved (external) · awaiting an internal sign-off");
  });
});

// ---------------------------------------------------------------------------
// I4: the summary equals the record.
// ---------------------------------------------------------------------------

describe("DocSignoffControls — I4: the summary equals the record", () => {
  /** A tiny LCG (numerical recipes): seeded, so a failure is reproducible. */
  function lcg(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
  }

  const ELENA_LINK = "01JELENA0000000000000000AB";

  it("counts on the line equal the rows beneath it, over 120 random records", () => {
    const rand = lcg(20260921);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const stamps = ["p-ann", "p-bo", "p-cy", "p-di", "p-outside", `gl_${ELENA_LINK}_n1`, `gl_${ELENA_LINK}_n2`];
    const hashes = [CURRENT, OLD, "sha256:older"];
    const times = [
      "2026-09-12T08:00:00.000Z",
      "2026-09-12T10:00:00.000Z",
      "2026-09-12T11:00:00.000Z",
      "not-a-date",
    ];

    for (let round = 0; round < 120; round += 1) {
      const markers: Annotation[] = [];
      const approvalCount = 1 + Math.floor(rand() * 6);
      for (let i = 0; i < approvalCount; i += 1) {
        markers.push(
          approvalMarker({
            id: `a${round}-${i}`,
            author: `R${i}`,
            principalId: pick(stamps),
            decision: rand() < 0.6 ? "approved" : "changes_requested",
            contentHash: pick(hashes),
            timestamp: pick(times),
          })
        );
      }
      // Open asks enter the fixture deliberately: the property is partly that
      // they never reach the line or the rows.
      const requestCount = Math.floor(rand() * 4);
      for (let i = 0; i < requestCount; i += 1) {
        markers.push(
          requestMarker({
            id: `r${round}-${i}`,
            author: "Dana",
            assignedTo: rand() < 0.5 ? { name: "Priya", principalId: "p-priya" } : { name: "Cy", principalId: "p-cy" },
          })
        );
      }

      render(<DocSignoffControls {...baseProps({ markers, externalDeciders: ["p-outside"] })} />);
      fireEvent.click(chip()!);
      // Rebuild the summary's inputs from the RENDERED rows only.
      const rows = [...document.querySelectorAll("[data-dm-approval-badge]")].map((el) => ({
        decision: el.getAttribute("data-dm-approval-badge") as "approved" | "changes_requested",
        external: el.getAttribute("data-dm-approval-external") === "true",
        stale: el.getAttribute("data-dm-approval-stale") === "true",
      }));
      const expected = decisionSummaryLine({ approvals: rows, standing: signoffStanding(rows) });
      expect({ round, line: summaryText() }).toEqual({ round, line: expected });
      expect(rows.length).toBeGreaterThan(0);
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #406 fix round 1.
// ---------------------------------------------------------------------------

describe("DocSignoffControls — a name-only ask raises no header demand (F2, #852)", () => {
  // Since #852 the header's "asked" demand is keyed on the strict, id-matched
  // door alone, so the header agrees with Needs you. A typed name keeps the
  // ask card under Open. An editor it names decides from that card on their
  // own grant (signoff-asks.test.tsx, "still answers for an editor named that
  // way"), never from a header button the name raised (issue #889).
  const NAME_ONLY = requestMarker({
    author: "Dana",
    assignedTo: { name: "Priya" }, // typed, not picked — no principalId
  });

  it("draws no Review vN… for an editor named by hand, with the strict door shut", () => {
    // A typed name is not a permission and not an addressed demand. Priya
    // holds `edit`, but nothing asked her account, and the stale arm has no
    // decision of hers to go stale.
    renderControls({ markers: [NAME_ONLY], canDecide: true, askedToDecide: false });
    expect(reviewButton()).toBeNull();
    expect(reviewPopover()).toBeNull();
  });

  it("opens no empty panel from the overflow's nonce in that state", () => {
    // The overflow door must not reopen what the header declined: with
    // nothing owed there is no sentence for the panel to lead with.
    const { update } = renderControls({
      markers: [NAME_ONLY],
      canDecide: true,
      askedToDecide: false,
      openReviewNonce: 0,
    });
    update({ openReviewNonce: 1 });
    expect(reviewPopover()).toBeNull();
  });

  it("draws nothing for a commenter named the same way", () => {
    // `canDecide` at the call site is `canEditByCapability || askedToDecide`;
    // both false is exactly a comment-only grantee whose name was typed in.
    renderControls({ markers: [NAME_ONLY], canDecide: false, askedToDecide: false });
    expect(reviewButton()).toBeNull();
    expect(reviewPopover()).toBeNull();
  });
});

describe("DocSignoffControls — the primary belongs to the reading modes (F7)", () => {
  it("draws Review vN… in view and suggest, and hands it to the overflow in edit and code", () => {
    // The relevance matrix gives the primary to view/suggest. `mode !== "edit"`
    // also drew it in Code — over raw markdown with the marker bytes showing,
    // where the thing on screen is not what anyone reviews.
    const { update } = renderControls({ ...ASKED_PROPS, mode: "view" });
    expect(reviewButton()).toBeTruthy();

    update({ mode: "suggest" });
    expect(reviewButton()).toBeTruthy();

    update({ mode: "edit" });
    expect(reviewButton()).toBeNull();

    update({ mode: "code" });
    expect(reviewButton()).toBeNull();

    // And the chip — the document's standing, which everyone may read — is
    // drawn in every mode; only the decision control moves.
    update({ mode: "code", markers: [...(ASKED_PROPS.markers ?? []), APPROVED_BY_DANA] });
    expect(chip()).toBeTruthy();
  });

  it("still opens the popover from the overflow's nonce in code mode", () => {
    // The verb must stay reachable where the button is not drawn, or gating it
    // would make it unreachable rather than relocating it.
    const { update } = renderControls({ ...ASKED_PROPS, mode: "code", openReviewNonce: 0 });
    expect(reviewButton()).toBeNull();
    expect(reviewPopover()).toBeNull();
    update({ openReviewNonce: 1 });
    expect(reviewPopover()).toBeTruthy();
  });
});

describe("ApprovalRecordPopover — Escape works, and focus comes back (F9)", () => {
  // A record with NO focusable child: one decision, no pinned versionId, so
  // the "View that version" arm is absent. This is the case that proves the
  // dialog itself has to take focus — "focus the first focusable child" has
  // nothing to focus here, and Escape would stay dead.
  const NO_VERSION = approvalMarker({
    author: "Dana",
    principalId: "p-dana",
    decision: "approved",
    contentHash: CURRENT,
    versionId: null,
  });

  it("moves focus into the record on open and restores it to the chip on close", () => {
    renderControls({ markers: [NO_VERSION] });
    const trigger = chip()!;
    // jsdom's click does not move focus; the chip is what a real press would
    // have focused, so say so explicitly or the restore assertion proves
    // nothing.
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    const record = recordPopover()!;
    expect(record).toBeTruthy();
    expect(record.querySelector("[data-dm-approval-view-version]")).toBeNull();
    expect(document.activeElement).toBe(record);

    // Escape is bound ON the dialog, so before this fix it only ever fired
    // when focus was already inside — which nothing put it there.
    fireEvent.keyDown(record, { key: "Escape" });
    expect(recordPopover()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("restores focus on a dismissal that never runs through onClose", () => {
    // dismissKey, an outside click and a second chip press all close the
    // popover without calling `onClose` — restoration is on unmount for
    // exactly that reason.
    const { update } = renderControls({ markers: [NO_VERSION] });
    const trigger = chip()!;
    trigger.focus();
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(recordPopover());
    update({ dismissKey: "ws-1|other.md" });
    expect(recordPopover()).toBeNull();
    expect(document.activeElement).toBe(chip());
  });
});

// ---------------------------------------------------------------------------
// #759 L3: the compact chip.
// ---------------------------------------------------------------------------

describe("DocSignoffControls — compact chip (#759 L3)", () => {
  const CASES = [
    {
      kind: "approved",
      marker: APPROVED_BY_DANA,
      label: "Approved · v2",
    },
    {
      kind: "outdated",
      marker: approvalMarker({ author: "Dana", principalId: "p-dana", decision: "approved", contentHash: OLD }),
      label: "Approved (outdated) · v2",
    },
    {
      kind: "changes",
      marker: approvalMarker({
        author: "Dana",
        principalId: "p-dana",
        decision: "changes_requested",
        contentHash: CURRENT,
      }),
      label: "Changes requested",
    },
  ] as const;

  it.each(CASES)("names the $kind chip by its full words on aria-label and title", ({ kind, marker, label }) => {
    renderControls({ markers: [marker], compact: true });
    const c = chip()!;
    expect(c.getAttribute("data-dm-signoff-chip")).toBe(kind);
    expect(c.getAttribute("aria-label")).toBe(label);
    expect(c.getAttribute("title")).toBe(label);
    expect(screen.getByRole("button", { name: label })).toBe(c);
    // An icon, not the words.
    expect(c.textContent).toBe("");
    expect(c.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(c.className).toContain("h-6");
    expect(c.className).toContain("w-6");
    expect(c.getAttribute("aria-haspopup")).toBe("dialog");
    expect(c.getAttribute("aria-expanded")).toBe("false");
  });

  it("draws a different glyph for each kind, so state is not colour alone", () => {
    const shapes = CASES.map(({ marker }) => {
      const { unmount } = renderControls({ markers: [marker], compact: true });
      const html = chip()!.querySelector("svg")!.innerHTML;
      unmount();
      return html;
    });
    expect(new Set(shapes).size).toBe(3);
  });

  it("keeps the kind's colour family", () => {
    const { update } = renderControls({ markers: [APPROVED_BY_DANA], compact: true });
    expect(chip()!.className).toContain("emerald");
    update({ markers: [CASES[2].marker] });
    expect(chip()!.className).toContain("amber");
  });

  it("still opens the approval record on click", () => {
    renderControls({ markers: [APPROVED_BY_DANA], compact: true });
    fireEvent.click(chip()!);
    expect(recordPopover()).toBeTruthy();
    expect(chip()!.getAttribute("aria-expanded")).toBe("true");
  });

  it("is the same element across the fold, and an open record survives it", () => {
    const { update } = renderControls({ markers: [APPROVED_BY_DANA] });
    const before = chip();
    fireEvent.click(before!);
    expect(recordPopover()).toBeTruthy();
    update({ compact: true });
    expect(chip()).toBe(before);
    expect(recordPopover()).toBeTruthy();
    update({ compact: false });
    expect(chip()).toBe(before);
    expect(chip()!.textContent).toBe("Approved · v2");
    expect(chip()!.hasAttribute("aria-label")).toBe(false);
  });

  it("an open Review popover with typed note text survives compact=false → true", () => {
    const { update } = renderControls({
      markers: [
        APPROVED_BY_DANA,
        requestMarker({ author: "Dana", assignedTo: { name: "Priya", principalId: "p-priya" } }),
      ],
      askedToDecide: true,
      compact: false,
    });
    fireEvent.click(reviewButton()!);
    const textarea = reviewPopover()!.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "Looks right, one nit" } });
    update({ compact: true });
    expect(reviewPopover()).toBeTruthy();
    expect(reviewPopover()!.querySelector("textarea")).toBe(textarea);
    expect((reviewPopover()!.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
      "Looks right, one nit"
    );
    // The Review button is unchanged by the fold.
    expect(reviewButton()?.textContent).toBe("Review v4…");
  });
});

// ---------------------------------------------------------------------------
// #741: "See changes since vN" — the sign-off compare.
// ---------------------------------------------------------------------------

describe("DocSignoffControls — See changes since vN (#741)", () => {
  // Priya approved v1 ("sha256:old"); the document now hashes CURRENT. Her
  // base carries a comment marker that the stripped compare must drop.
  const MY_STALE = approvalMarker({
    id: "a-mine",
    author: "Priya",
    principalId: "p-priya",
    decision: "approved",
    contentHash: OLD,
    versionId: "v1",
  });
  const BASE_TEXT =
    'Alpha line.\n\n<!-- @draftmesh{"type":"comment","id":"c1","author":"Raj","payload":{"text":"hi"}} -->Beta line.\n';
  const CURRENT_TEXT = "Alpha line.\n\nBeta line, edited.\n";

  function targetFor(markers: Annotation[], hash = CURRENT): SeeChangesTarget | null {
    const mine = markers.find((m) => m.principalId === "p-priya" && m.type === "approval") ?? null;
    return seeChangesTarget({ myLastApproval: mine }, hash, HISTORY);
  }

  function loaders(over: {
    base?: CompareLoad<string>;
    current?: CompareLoad<CurrentRead>;
  } = {}) {
    const loadVersionContent = vi.fn(async (_v: string) => over.base ?? { status: "ok" as const, value: BASE_TEXT });
    let currentHash = CURRENT;
    let currentVersion = "v3";
    const loadCurrentRead = vi.fn(
      async () =>
        over.current ?? {
          status: "ok" as const,
          value: { content: CURRENT_TEXT, versionId: currentVersion, contentHash: currentHash },
        }
    );
    return {
      loadVersionContent,
      loadCurrentRead,
      setCurrent(v: string, h: string) {
        currentVersion = v;
        currentHash = h;
      },
    };
  }

  function seeChangesButton(): HTMLButtonElement | null {
    return document.querySelector("[data-dm-review-see-changes]");
  }
  function compareDialog(): HTMLElement | null {
    return document.querySelector("[data-dm-version-compare]");
  }
  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("See changes opens the compare with stripped base and current and closes the popover; Close reopens it with the note intact", async () => {
    const l = loaders();
    const markers = [MY_STALE];
    let note = "";
    const props = (): Partial<Props> => ({
      markers,
      seeChangesTarget: targetFor(markers),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
    });
    renderControls(props());
    fireEvent.click(reviewButton()!);
    const entry = seeChangesButton()!;
    expect(entry.textContent).toBe("See changes since v2");
    fireEvent.change(document.querySelector("[data-dm-approval-note-input]")!, {
      target: { value: "looks fine" },
    });
    note = (document.querySelector("[data-dm-approval-note-input]") as HTMLTextAreaElement).value;
    expect(note).toBe("looks fine");
    fireEvent.click(entry);
    await flush();
    expect(l.loadVersionContent).toHaveBeenCalledWith("v1");
    expect(l.loadCurrentRead).toHaveBeenCalledTimes(1);
    const dlg = compareDialog()!;
    expect(dlg).toBeTruthy();
    expect(reviewPopover()).toBeNull();
    expect(dlg.textContent).toContain("Changes since your approval of v2");
    expect(dlg.textContent).toContain("v2 · you approved");
    expect(dlg.textContent).toContain("Comments and other annotations are left out; only the text is compared.");
    // Stripped: no marker bytes on either side, and no Restore verb.
    expect(dlg.textContent).not.toContain("@draftmesh");
    expect(dlg.textContent).not.toContain("Restore this version");
    const right = [...dlg.querySelectorAll('[data-dm-compare-side="current"]')].map((e) => e.textContent).join("");
    expect(right).toContain("edited");
    // The comment-bearing line is the same prose on both sides once stripped.
    const left = [...dlg.querySelectorAll('[data-dm-compare-side="version"]')].map((e) => e.textContent).join("");
    expect(left).toContain("Beta line.");
    expect(left).not.toContain("hi");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(compareDialog()).toBeNull();
    expect(reviewPopover()).toBeTruthy();
    expect((document.querySelector("[data-dm-approval-note-input]") as HTMLTextAreaElement).value).toBe(
      "looks fine"
    );
  });

  it("an outside mousedown inside the dialog does not close it", async () => {
    const l = loaders();
    renderControls({
      markers: [MY_STALE],
      seeChangesTarget: targetFor([MY_STALE]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
    });
    fireEvent.click(reviewButton()!);
    fireEvent.click(seeChangesButton()!);
    await flush();
    const dlg = compareDialog()!;
    fireEvent.mouseDown(dlg);
    fireEvent.mouseDown(document.body);
    expect(compareDialog()).toBeTruthy();
  });

  it("no versionId means no entry", () => {
    const noPin = approvalMarker({
      id: "a-mine",
      author: "Priya",
      principalId: "p-priya",
      decision: "approved",
      contentHash: OLD,
      versionId: null,
    });
    const l = loaders();
    expect(targetFor([noPin])).toBeNull();
    renderControls({
      markers: [noPin],
      seeChangesTarget: targetFor([noPin]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
    });
    fireEvent.click(reviewButton()!);
    expect(reviewPopover()).toBeTruthy();
    expect(seeChangesButton()).toBeNull();
  });

  it("a failed load shows the inline status and no dialog", async () => {
    const l = loaders({ base: { status: "failed" } });
    renderControls({
      markers: [MY_STALE],
      seeChangesTarget: targetFor([MY_STALE]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
    });
    fireEvent.click(reviewButton()!);
    fireEvent.click(seeChangesButton()!);
    await flush();
    expect(compareDialog()).toBeNull();
    expect(reviewPopover()).toBeTruthy();
    expect(document.querySelector("[data-dm-review-see-changes-failed]")?.textContent).toBe(
      "Could not load the version you approved."
    );
  });

  it("a dropped load (document switched) shows neither a dialog nor a failure", async () => {
    const l = loaders({ base: { status: "dropped" } });
    renderControls({
      markers: [MY_STALE],
      seeChangesTarget: targetFor([MY_STALE]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
    });
    fireEvent.click(reviewButton()!);
    fireEvent.click(seeChangesButton()!);
    await flush();
    expect(compareDialog()).toBeNull();
    expect(document.querySelector("[data-dm-review-see-changes-failed]")).toBeNull();
  });

  it("a hash change while open shows the edited notice and Compare again refreezes", async () => {
    const l = loaders();
    const over = {
      markers: [MY_STALE],
      seeChangesTarget: targetFor([MY_STALE]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
    };
    const { update } = renderControls(over);
    fireEvent.click(reviewButton()!);
    fireEvent.click(seeChangesButton()!);
    await flush();
    expect(document.querySelector("[data-dm-signoff-compare-edited]")).toBeNull();
    // A comment-only save keeps the stripped hash: no notice (R3).
    update({ contentHash: CURRENT });
    expect(document.querySelector("[data-dm-signoff-compare-edited]")).toBeNull();
    // The prose moves.
    update({ contentHash: "sha256:newer", seeChangesTarget: targetFor([MY_STALE], "sha256:newer") });
    expect(document.querySelector("[data-dm-signoff-compare-edited]")?.textContent).toBe(
      "This document was edited after you opened this comparison."
    );
    l.setCurrent("v3b", "sha256:newer");
    fireEvent.click(document.querySelector("[data-dm-signoff-compare-again]")!);
    await flush();
    expect(l.loadCurrentRead).toHaveBeenCalledTimes(2);
    expect(document.querySelector("[data-dm-signoff-compare-edited]")).toBeNull();
    expect(compareDialog()).toBeTruthy();
  });

  it("Approve after compare sends the frozen pin; Approve without compare does not", async () => {
    const l = loaders();
    const onDecide = vi.fn();
    const over = {
      markers: [MY_STALE],
      seeChangesTarget: targetFor([MY_STALE]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
      onDecide,
    };
    const { update } = renderControls(over);
    // Without compare: today's call shape exactly.
    fireEvent.click(reviewButton()!);
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([["approved"]]);
    update({ opState: { status: "posting", ws: "w", path: "p", decision: "approved" } });
    update({
      opState: { status: "succeeded", ws: "w", path: "p", decision: "approved", versionId: "v9", contentHash: CURRENT },
    });
    onDecide.mockClear();
    // Through the compare.
    fireEvent.click(reviewButton()!);
    fireEvent.click(seeChangesButton()!);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([
      ["approved", undefined, { versionId: "v3", contentHash: CURRENT }],
    ]);
    // The pinned decision lands: the pin is spent.
    update({ opState: { status: "posting", ws: "w", path: "p", decision: "approved" } });
    update({
      opState: { status: "succeeded", ws: "w", path: "p", decision: "approved", versionId: "v10", contentHash: CURRENT },
    });
    onDecide.mockClear();
    fireEvent.click(reviewButton()!);
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([["approved"]]);
  });

  it("a refused pinned decision keeps the pin for the retry; a dismissal drops it", async () => {
    const l = loaders();
    const onDecide = vi.fn();
    const over = {
      markers: [MY_STALE],
      seeChangesTarget: targetFor([MY_STALE]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
      onDecide,
    };
    const { update } = renderControls(over);
    fireEvent.click(reviewButton()!);
    fireEvent.click(seeChangesButton()!);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    const pin = { versionId: "v3", contentHash: CURRENT };
    expect(onDecide.mock.calls).toEqual([["approved", undefined, pin]]);
    // The prose moved: content-changed reopens the popover…
    update({ opState: { status: "posting", ws: "w", path: "p", decision: "approved" } });
    update({ opState: { status: "content-changed", ws: "w", path: "p", decision: "approved" } });
    expect(reviewPopover()).toBeTruthy();
    // …and the retry still carries what was compared, so it is refused again
    // rather than signing bytes the reviewer never saw.
    onDecide.mockClear();
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([["approved", undefined, pin]]);
    update({ opState: { status: "posting", ws: "w", path: "p", decision: "approved" } });
    update({ opState: { status: "content-changed", ws: "w", path: "p", decision: "approved" } });
    // An explicit dismissal forgets it.
    fireEvent.keyDown(reviewPopover()!, { key: "Escape" });
    expect(reviewPopover()).toBeNull();
    onDecide.mockClear();
    fireEvent.click(reviewButton()!);
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([["approved"]]);
  });

  it("a pinned decision that never submits drops the pin and the latch (#741 round 1)", async () => {
    const l = loaders();
    // The host's flush refuses (editing locked, a stale save, retries
    // exhausted): the decision never reaches the store, so no outcome arrives.
    const onDecide = vi.fn(async (): Promise<boolean> => false);
    const over = {
      markers: [MY_STALE],
      seeChangesTarget: targetFor([MY_STALE]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
      onDecide,
    };
    const { update } = renderControls(over);
    fireEvent.click(reviewButton()!);
    fireEvent.click(seeChangesButton()!);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([["approved", undefined, { versionId: "v3", contentHash: CURRENT }]]);
    await flush();
    // An ask card's outcome on the SHARED op state is not ours to claim: the
    // stale latch would reopen the panel here.
    update({ opState: { status: "posting", ws: "w", path: "p", decision: "approved" } });
    update({ opState: { status: "failed", ws: "w", path: "p", decision: "approved", failure: { kind: "unreachable" } } });
    expect(reviewPopover()).toBeNull();
    // A later decision made WITHOUT the compare must not inherit the old pin.
    onDecide.mockClear();
    fireEvent.click(reviewButton()!);
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([["approved"]]);
  });

  it("a submitted pinned decision keeps the pin until its outcome", async () => {
    const l = loaders();
    const onDecide = vi.fn(async (): Promise<boolean> => true);
    const over = {
      markers: [MY_STALE],
      seeChangesTarget: targetFor([MY_STALE]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
      onDecide,
    };
    const { update } = renderControls(over);
    fireEvent.click(reviewButton()!);
    fireEvent.click(seeChangesButton()!);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    await flush();
    update({ opState: { status: "posting", ws: "w", path: "p", decision: "approved" } });
    update({ opState: { status: "content-changed", ws: "w", path: "p", decision: "approved" } });
    expect(reviewPopover()).toBeTruthy();
    onDecide.mockClear();
    fireEvent.click(document.querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([["approved", undefined, { versionId: "v3", contentHash: CURRENT }]]);
  });

  it("the dialog closes when my decision's marker changes", async () => {
    const l = loaders();
    const over = {
      markers: [MY_STALE],
      seeChangesTarget: targetFor([MY_STALE]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
    };
    const { update } = renderControls(over);
    fireEvent.click(reviewButton()!);
    fireEvent.click(seeChangesButton()!);
    await flush();
    expect(compareDialog()).toBeTruthy();
    const restamped = approvalMarker({
      id: "a-mine-2",
      author: "Priya",
      principalId: "p-priya",
      decision: "changes_requested",
      contentHash: OLD,
      versionId: "v2",
      timestamp: "2026-09-12T11:30:00.000Z",
    });
    update({ markers: [restamped], seeChangesTarget: targetFor([restamped]) });
    expect(compareDialog()).toBeNull();
  });

  it("the record popover offers See changes only on my own stale row", async () => {
    const l = loaders();
    const theirsStale = approvalMarker({
      id: "a-dana",
      author: "Dana",
      principalId: "p-dana",
      decision: "approved",
      contentHash: OLD,
      versionId: "v1",
      timestamp: "2026-09-12T09:00:00.000Z",
    });
    const markers = [MY_STALE, theirsStale];
    renderControls({
      markers,
      seeChangesTarget: targetFor(markers),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
    });
    fireEvent.click(chip()!);
    const links = [...document.querySelectorAll("[data-dm-approval-see-changes]")];
    expect(links).toHaveLength(1);
    const row = links[0]!.closest("[data-dm-approval-badge]")!;
    expect(row.textContent).toContain("by you");
    expect(links[0]!.textContent).toBe("See changes since v2");
    fireEvent.click(links[0]!);
    await flush();
    expect(compareDialog()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    // Close returns to the popover it came from: the record.
    expect(recordPopover()).toBeTruthy();
  });

  it("a stale changes_requested is decision-correct end to end", async () => {
    const mine = approvalMarker({
      id: "a-mine",
      author: "Priya",
      principalId: "p-priya",
      decision: "changes_requested",
      contentHash: OLD,
      versionId: "v1",
    });
    const l = loaders();
    renderControls({
      markers: [mine],
      seeChangesTarget: targetFor([mine]),
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
    });
    expect(reviewButton()?.textContent).toBe("Review v4…");
    fireEvent.click(reviewButton()!);
    expect(reviewPopover()!.textContent).toContain("The document was edited after you requested changes on v2");
    expect(reviewPopover()!.textContent?.toLowerCase()).not.toContain("your approval");
    fireEvent.click(seeChangesButton()!);
    await flush();
    expect(compareDialog()!.textContent).toContain("Changes since you requested changes on v2");
    expect(compareDialog()!.textContent).toContain("v2 · you requested changes");
  });
});

// ---------------------------------------------------------------------------
// #741 round 1: the record popover's own-row arms.
// ---------------------------------------------------------------------------

describe("ApprovalRecordPopover — own-row arms (#741 round 1)", () => {
  function entry(over: Partial<ApprovalRecordEntry>): ApprovalRecordEntry {
    return {
      id: "e",
      decision: "approved",
      external: false,
      stale: true,
      mine: true,
      author: "Priya",
      principalId: "p-priya",
      principalKind: "user",
      timestamp: "2026-09-12T10:00:00.000Z",
      ordinal: 2,
      versionId: "v1",
      note: null,
      ...over,
    };
  }

  it("puts See changes only on the target decision's row when several own rows are stale", () => {
    // Principal aliases: two standing decisions are both the viewer's.
    const onOpen = vi.fn();
    render(
      <ApprovalRecordPopover
        entries={[
          entry({ id: "a-new", principalId: "p-priya", versionId: "v2", ordinal: 3 }),
          entry({ id: "a-old", principalId: "user_priya", versionId: "v1", ordinal: 2 }),
        ]}
        standing="none"
        now={NOW}
        seeChanges={{ label: "See changes since v3", markerId: "a-new", onOpen }}
        onClose={() => {}}
      />
    );
    const links = [...document.querySelectorAll("[data-dm-approval-see-changes]")];
    expect(links).toHaveLength(1);
    expect(links[0]!.closest("[data-dm-approval-badge]")!.textContent).toContain("v3");
  });

  function failAfterView(e: ApprovalRecordEntry): string | null {
    const props = {
      entries: [e],
      standing: "none" as const,
      now: NOW,
      onViewApprovedVersion: () => {},
      onClose: () => {},
    };
    const { rerender } = render(<ApprovalRecordPopover {...props} />);
    fireEvent.click(document.querySelector("[data-dm-approval-view-version]")!);
    rerender(<ApprovalRecordPopover {...props} viewVersionFailed />);
    return document.querySelector('[data-dm-approval-record] [role="status"]')?.textContent ?? null;
  }

  it("never says 'you' in a view-version failure about someone else's request for changes", () => {
    expect(
      failAfterView(entry({ decision: "changes_requested", mine: false, author: "Dana", principalId: "p-dana" }))
    ).toBe("Could not load that version.");
  });

  it("keeps the decision-aware 'you' copy on the viewer's own row", () => {
    expect(failAfterView(entry({ decision: "changes_requested", mine: true }))).toBe(
      "Could not load the version you requested changes on."
    );
  });
});

// Issue #887 spec D10 ("an author must approve"): a Reviewer-seat approval is
// recorded and shown, never counted as the document's approval.
describe("DocSignoffControls — a reviewer's approval awaits an author (#887 D10)", () => {
  const raj = (over: { decision?: "approved" | "changes_requested"; timestamp?: string; contentHash?: string } = {}) =>
    approvalMarker({
      author: "Raj",
      principalId: "p-raj",
      decision: over.decision ?? "approved",
      contentHash: over.contentHash ?? CURRENT,
      seat: "reviewer",
      ...(over.timestamp !== undefined ? { timestamp: over.timestamp } : {}),
    });
  const dana = (over: { timestamp?: string } = {}) =>
    approvalMarker({
      author: "Dana",
      principalId: "p-dana",
      decision: "approved",
      contentHash: CURRENT,
      ...(over.timestamp !== undefined ? { timestamp: over.timestamp } : {}),
    });

  it("labels the reviewed chip, with no version", () => {
    expect(
      signoffChipLabel({ kind: "reviewed", versionId: "v1", ordinal: 41, by: "Raj", at: null, external: false })
    ).toBe("Reviewed · awaiting an author");
    expect(
      signoffChipLabel({
        kind: "outdated",
        versionId: "v1",
        ordinal: 41,
        by: "Raj",
        at: null,
        external: false,
        reviewer: true,
      })
    ).toBe("Reviewed (outdated) · v41");
  });

  it("a reviewer-only document draws the reviewed chip and the awaiting-author record", () => {
    renderControls({ markers: [raj()] });
    expect(chip()?.getAttribute("data-dm-signoff-chip")).toBe("reviewed");
    expect(chip()?.textContent).toBe("Reviewed · awaiting an author");
    fireEvent.click(chip()!);
    const record = recordPopover()!;
    expect(record.querySelector("[data-dm-decision-summary]")?.textContent).toBe(
      "1 reviewed · awaiting an author's approval"
    );
    expect(badgeLabels()).toEqual(["Approved (reviewer) by Raj"]);
    expect(record.querySelector("[data-dm-approval-reviewer]")?.getAttribute("data-dm-approval-reviewer")).toBe(
      "true"
    );
    expect(record.querySelector("[data-dm-signoff-standing]")?.getAttribute("data-dm-signoff-standing")).toBe(
      "awaiting_author"
    );
    expect(record.textContent).toContain("Reviewed · awaiting an author");
  });

  it("an author's approval stays the chip when a reviewer approves later; the record shows both", () => {
    renderControls({
      markers: [dana({ timestamp: "2026-09-12T09:00:00.000Z" }), raj({ timestamp: "2026-09-12T11:00:00.000Z" })],
    });
    expect(chip()?.getAttribute("data-dm-signoff-chip")).toBe("approved");
    fireEvent.click(chip()!);
    const record = recordPopover()!;
    expect(record.querySelector("[data-dm-decision-summary]")?.textContent).toBe("1 approved · 1 reviewed");
    expect(record.querySelector("[data-dm-signoff-standing]")).toBeNull();
    expect(badgeLabels()).toEqual(["Approved (reviewer) by Raj", "Approved by Dana"]);
  });

  it("the compact reviewed chip has its own glyph and colour, not the approved check", () => {
    const glyph = (markers: Annotation[]): { svg: string; cls: string } => {
      const { unmount } = renderControls({ markers, compact: true });
      const out = { svg: chip()!.querySelector("svg")!.innerHTML, cls: chip()!.className };
      unmount();
      return out;
    };
    const reviewed = glyph([raj()]);
    const approved = glyph([dana()]);
    expect(reviewed.svg).not.toBe(approved.svg);
    expect(reviewed.cls).not.toContain("emerald");
  });

  it("a reviewer's changes-requested reads as changes requested", () => {
    renderControls({ markers: [raj({ decision: "changes_requested" })] });
    expect(chip()?.getAttribute("data-dm-signoff-chip")).toBe("changes");
  });

  it("decisionSummaryLine counts reviewer approvals apart from both approved counts", () => {
    expect(
      decisionSummaryLine({
        approvals: [
          { decision: "approved", external: false, stale: false, reviewer: true },
          { decision: "approved", external: false, stale: false, reviewer: true },
          { decision: "approved", external: true, stale: false },
        ],
        standing: "awaiting_author",
      })
    ).toBe("1 approved (external) · 2 reviewed · awaiting an author's approval");
  });

  it("the popover's summary agrees with its rows for a reviewer entry (I4)", () => {
    const entry: ApprovalRecordEntry = {
      id: "a-raj",
      decision: "approved",
      external: false,
      stale: false,
      reviewer: true,
      mine: false,
      author: "Raj",
      timestamp: null,
      ordinal: null,
      versionId: null,
      note: null,
    };
    render(<ApprovalRecordPopover entries={[entry]} standing="awaiting_author" now={NOW} onClose={() => {}} />);
    expect(recordPopover()?.querySelector("[data-dm-decision-summary]")?.textContent).toBe(
      "1 reviewed · awaiting an author's approval"
    );
  });
});

// ---------------------------------------------------------------------------
// #741 D11: the weakest signature.
// ---------------------------------------------------------------------------

describe("DocSignoffControls — the weakest signature (#741 D11)", () => {
  // Grace approved v1, and the text has moved; Kenji approved v3, current.
  const GRACE = approvalMarker({
    id: "a-grace",
    author: "Grace Okafor",
    principalId: "p-grace",
    decision: "approved",
    contentHash: OLD,
    versionId: "v1",
    timestamp: "2026-09-12T09:00:00.000Z",
  });
  const KENJI = approvalMarker({
    id: "a-kenji",
    author: "Kenji Tanaka",
    principalId: "p-kenji",
    decision: "approved",
    contentHash: CURRENT,
    versionId: "v3",
    timestamp: "2026-09-12T11:00:00.000Z",
  });

  it("the chip reads Approved · v4 · 1 outdated and its title names Grace", () => {
    renderControls({ markers: [GRACE, KENJI] });
    const c = chip()!;
    expect(c.getAttribute("data-dm-signoff-chip")).toBe("approved");
    expect(c.getAttribute("data-dm-signoff-outdated")).toBe("1");
    expect(c.textContent).toBe("Approved · v4 · 1 outdated");
    expect(c.getAttribute("title")).toBe("Approved · v4 · 1 outdated. Grace Okafor's approval of v2 is out of date.");
    expect(screen.getByRole("button", { name: /Grace Okafor's approval of v2 is out of date/ })).toBe(c);
    expect(c.className).toContain("amber");
    expect(c.className).not.toContain("emerald");
  });

  it("the compact chip carries the count and the names on its accessible name and its hover", () => {
    renderControls({ markers: [GRACE, KENJI], compact: true });
    const full = "Approved · v4 · 1 outdated. Grace Okafor's approval of v2 is out of date.";
    expect(chip()!.getAttribute("aria-label")).toBe(full);
    expect(chip()!.getAttribute("title")).toBe(full);
    expect(chip()!.className).toContain("amber");
  });

  it("the compact chip's glyph is not colour alone: an outdated count draws the clock", () => {
    const { unmount } = renderControls({ markers: [KENJI], compact: true });
    const plain = chip()!.querySelector("svg")!.innerHTML;
    unmount();
    renderControls({ markers: [GRACE, KENJI], compact: true });
    expect(chip()!.querySelector("svg")!.innerHTML).not.toBe(plain);
  });

  it("the record orders counted outdated approvals, then current, then a stale request for changes", () => {
    const raj = approvalMarker({
      id: "a-raj",
      author: "Raj",
      principalId: "p-raj",
      decision: "changes_requested",
      contentHash: OLD,
      timestamp: "2026-09-12T10:30:00.000Z",
    });
    renderControls({ markers: [raj, GRACE, KENJI] });
    fireEvent.click(chip()!);
    expect(badgeLabels()).toEqual([
      "Approved by Grace Okafor",
      "Approved by Kenji Tanaka",
      "Changes requested by Raj",
    ]);
  });

  it("a current approval alone keeps the green chip with no count and no title", () => {
    renderControls({ markers: [KENJI] });
    const c = chip()!;
    expect(c.textContent).toBe("Approved · v4");
    expect(c.hasAttribute("data-dm-signoff-outdated")).toBe(false);
    expect(c.hasAttribute("title")).toBe(false);
    expect(c.className).toContain("emerald");
  });

  it("the record lists out-of-date rows first", () => {
    renderControls({ markers: [GRACE, KENJI] });
    fireEvent.click(chip()!);
    const rows = [...document.querySelectorAll("[data-dm-approval-badge]")];
    expect(rows.map((r) => r.getAttribute("data-dm-approval-stale"))).toEqual(["true", "false"]);
    expect(rows[0]!.textContent).toContain("Grace Okafor");
  });

  it("a stale request for changes is not counted and keeps its place after the current row", () => {
    const raj = approvalMarker({
      id: "a-raj",
      author: "Raj",
      principalId: "p-raj",
      decision: "changes_requested",
      contentHash: OLD,
      timestamp: "2026-09-12T09:30:00.000Z",
    });
    renderControls({ markers: [raj, KENJI] });
    expect(chip()!.textContent).toBe("Approved · v4");
    fireEvent.click(chip()!);
    const rows = [...document.querySelectorAll("[data-dm-approval-badge]")];
    expect(rows.map((r) => r.getAttribute("data-dm-approval-stale"))).toEqual(["false", "true"]);
  });

  it("labels: the count rides on Reviewed too", () => {
    expect(
      signoffChipLabel({
        kind: "reviewed",
        versionId: "v1",
        ordinal: 41,
        by: "Raj",
        at: null,
        external: false,
        outdated: [{ by: "Grace", ordinal: 40, external: false }],
      })
    ).toBe("Reviewed · awaiting an author · 1 outdated");
  });
});

describe("DocSignoffControls — an owner's ask to herself is a demand (#1484)", () => {
  // The ask Priya addressed to her own account, picked as "Me". The addressee
  // door refuses a self-made ask (#269), so document-view computes
  // `askedToDecide` FALSE for it; Priya decides by her own `edit` grant,
  // which is all `canDecide` carries in that state.
  const SELF_ASK: Annotation = {
    ...requestMarker({ id: "r-self", author: "Priya", assignedTo: { name: "Priya", principalId: "p-priya" } }),
    principalId: "p-priya",
  };

  it("draws Review vN… for the owner once she has asked herself", () => {
    renderControls({ markers: [SELF_ASK], canDecide: true, askedToDecide: false });
    expect(reviewButton()?.textContent).toBe("Review v4…");
    fireEvent.click(reviewButton()!);
    expect(reviewPopover()?.textContent).toContain("You asked for your own sign-off on v4");
  });

  it("still draws nothing for an owner with no open ask", () => {
    renderControls({ markers: [], canDecide: true, askedToDecide: false });
    expect(reviewButton()).toBeNull();
  });

  it("draws nothing for a viewer whose grant cannot approve, even if she asked herself", () => {
    renderControls({ markers: [SELF_ASK], canDecide: false, askedToDecide: false });
    expect(reviewButton()).toBeNull();
  });

  it("draws nothing for an editor whose self-ask names her by typed name only", () => {
    const NAME_ONLY_SELF: Annotation = {
      ...requestMarker({ id: "r-self-name", author: "Priya", assignedTo: { name: "Priya" } }),
      principalId: "p-priya",
    };
    renderControls({ markers: [NAME_ONLY_SELF], canDecide: true, askedToDecide: false });
    expect(reviewButton()).toBeNull();
  });
});

// Phase 4: a decision's row reads through the shared byline, so an agent's
// approval says it was an agent and whom it worked for.
describe("the record's bylines (Phase 4)", () => {
  it("an agent approval made for someone reads 'Approved by release-bot (agent, for Sasha)'", () => {
    const agentApproval: Annotation = {
      ...approvalMarker({ author: "release-bot", principalId: "agent-rb", decision: "approved", contentHash: CURRENT }),
      principalKind: "agent",
      onBehalfOf: { name: "Sasha", principalId: "u-sasha" },
    };
    renderControls({ markers: [agentApproval] });
    fireEvent.click(chip()!);
    expect(badgeLabels()).toEqual(["Approved by release-bot (agent, for Sasha)"]);
  });

  it("keeps the seat and external tags between the verb and 'by'", () => {
    const entry: ApprovalRecordEntry = {
      id: "a-1",
      decision: "changes_requested",
      external: true,
      stale: false,
      reviewer: false,
      mine: false,
      author: "release-bot",
      principalKind: "agent",
      onBehalfOf: { name: "Sasha" },
      timestamp: null,
      ordinal: null,
      versionId: null,
      note: null,
    };
    expect(recordRowLabel(entry)).toBe("Changes requested (external) by release-bot (agent, for Sasha)");
    expect(recordRowLabel({ ...entry, principalKind: "user", onBehalfOf: null, mine: true, decision: "approved" })).toBe(
      "Approved (external) by you"
    );
  });
});
