// @vitest-environment jsdom
//
// The sign-off step as a popover (epic #406, Phase 0+1).
//
// The copy helpers are pure and tested as such: the headline is the one
// sentence that says why a reviewer is being interrupted, and a wrong ordinal
// in it is a wrong claim about what they are signing. The component cases
// cover what the old inline confirming panel (#274) guaranteed and this
// surface inherits — a note that round-trips, a dead panel while the write is
// in flight, and a refusal that reads as a refusal.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import {
  ReviewPopover,
  approveButtonLabel,
  reviewDialogLabel,
  reviewHeadline,
  reviewSubline,
  versionWord,
  approvalVersionIdOf,
  seeChangesLabel,
  seeChangesFailure,
} from "../src/ui/review-popover";
import type { ReviewOwed } from "../src/ui/header-signoff-state";
import { classifyError, type Annotation, type SyncErrorCode } from "@draftmesh/contracts";
import type { ApprovalOpState } from "../src/workspaces/approval-op-store";
import type { ListFailure } from "../src/workspaces/list-failure";

afterEach(() => {
  cleanup();
});

// No jest-dom matchers are installed in this repo — plain DOM checks only.
function isDisabled(el: Element): boolean {
  return (el as HTMLButtonElement | HTMLTextAreaElement).disabled === true;
}

const CURRENT = "sha256:current";

function requestMarker(over: { author?: string | null; note?: string } = {}): Annotation {
  return {
    type: "approval_request",
    id: "r-1",
    author: over.author === undefined ? "Dana Whitfield" : over.author,
    principalId: "p-dana",
    principalKind: "user",
    timestamp: "2026-09-12T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: { contentHash: CURRENT, ...(over.note !== undefined ? { note: over.note } : {}) },
    spliceByteOffset: 0,
  };
}

function approvalMarker(over: { versionId?: string | null } = {}): Annotation {
  const versionId = over.versionId === undefined ? "v-approved" : over.versionId;
  return {
    type: "approval",
    id: "a-1",
    author: "Priya",
    principalId: "p-priya",
    principalKind: "user",
    timestamp: "2026-09-10T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: {
      decision: "approved",
      contentHash: "sha256:old",
      ...(versionId === null ? {} : { versionId }),
    },
    spliceByteOffset: 0,
  };
}

const ASKED: ReviewOwed = { kind: "asked", request: requestMarker(), requester: "Dana Whitfield" };
const STALE: ReviewOwed = { kind: "stale", approval: approvalMarker(), decision: "approved" };
const STALE_CHANGES: ReviewOwed = {
  kind: "stale",
  approval: approvalMarker(),
  decision: "changes_requested",
};

function renderPopover(over: Partial<ComponentProps<typeof ReviewPopover>> = {}) {
  const onDecide = vi.fn();
  const onClose = vi.fn();
  const onNoteChange = vi.fn();
  const utils = render(
    <ReviewPopover
      owed={ASKED}
      currentOrdinal={41}
      approvedOrdinal={37}
      note=""
      onNoteChange={onNoteChange}
      onDecide={onDecide}
      onClose={onClose}
      opState={{ status: "idle" }}
      {...over}
    />
  );
  return { onDecide, onClose, onNoteChange, ...utils };
}

function dialog(): HTMLElement {
  return screen.getByRole("dialog");
}
function noteField(): HTMLTextAreaElement {
  return document.querySelector("[data-dm-approval-note-input]") as HTMLTextAreaElement;
}
function approveButton(): HTMLButtonElement {
  return document.querySelector("[data-dm-approval-confirm-button]") as HTMLButtonElement;
}
function requestChangesButton(): HTMLButtonElement {
  return document.querySelector("[data-dm-review-request-changes]") as HTMLButtonElement;
}

// ---------------------------------------------------------------------------
// The copy, as pure functions.
// ---------------------------------------------------------------------------

describe("review popover copy", () => {
  it("names the version only when the history can number it", () => {
    expect(versionWord(41)).toBe("v41");
    expect(versionWord(null)).toBe("this version");
    expect(reviewDialogLabel(41)).toBe("Sign off on v41");
    expect(reviewDialogLabel(null)).toBe("Sign off on this version");
    expect(approveButtonLabel(41)).toBe("Approve v41");
    expect(approveButtonLabel(null)).toBe("Approve");
  });

  it("names the requester in the asked headline", () => {
    expect(
      reviewHeadline({
        owed: ASKED,
        currentOrdinal: 41,
        approvedOrdinal: null,
        requester: "Dana Whitfield",
      })
    ).toBe("Dana Whitfield asked you to sign off on v41");
  });

  it("says 'Someone' rather than 'Unattributed' when the request carries no author", () => {
    // "Unattributed asked you to sign off" is not a sentence; the fact being
    // reported is that SOMEBODY did.
    expect(
      reviewHeadline({ owed: ASKED, currentOrdinal: 41, approvedOrdinal: null, requester: null })
    ).toBe("Someone asked you to sign off on v41");
    expect(
      reviewHeadline({ owed: ASKED, currentOrdinal: null, approvedOrdinal: null, requester: "" })
    ).toBe("Someone asked you to sign off on this version");
  });

  it("names BOTH versions in the stale headline, or neither", () => {
    expect(
      reviewHeadline({ owed: STALE, currentOrdinal: 41, approvedOrdinal: 37, requester: null })
    ).toBe("Your approval of v37 no longer covers v41");
    // A half-fact dressed as a whole one is worse than the honest short form.
    expect(
      reviewHeadline({ owed: STALE, currentOrdinal: 41, approvedOrdinal: null, requester: null })
    ).toBe("Your approval no longer covers this version");
    expect(
      reviewHeadline({ owed: STALE, currentOrdinal: null, approvedOrdinal: 37, requester: null })
    ).toBe("Your approval no longer covers this version");
  });

  it("prints the requester's note as the sub-line, and nothing when there is none", () => {
    expect(reviewSubline({ kind: "asked", request: requestMarker(), requester: "Dana" })).toBe("");
    expect(
      reviewSubline({
        kind: "asked",
        request: requestMarker({ note: "Section 3 only, please" }),
        requester: "Dana",
      })
    ).toBe("Section 3 only, please");
    // Whitespace is not a note.
    expect(
      reviewSubline({ kind: "asked", request: requestMarker({ note: "   " }), requester: "Dana" })
    ).toBe("");
  });

  it("always explains the stale state", () => {
    expect(reviewSubline(STALE)).toBe("The document changed after you approved it.");
  });

  it("reads the pinned versionId off an approval, treating '' as absent", () => {
    expect(approvalVersionIdOf(approvalMarker())).toBe("v-approved");
    expect(approvalVersionIdOf(approvalMarker({ versionId: null }))).toBeUndefined();
    expect(approvalVersionIdOf(null)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The rendered popover.
// ---------------------------------------------------------------------------

describe("ReviewPopover", () => {
  it("is a labelled dialog that never changes the layout beneath it", () => {
    renderPopover();
    const el = dialog();
    expect(el.getAttribute("aria-label")).toBe("Sign off on v41");
    // `absolute` is the phase's contract, not a styling preference: the header
    // is ONE constant 48px row and a popover that occupies flow would grow it.
    expect(el.className.split(/\s+/)).toContain("absolute");
    expect(el.getAttribute("data-dm-review-popover")).toBe("asked");
  });

  it("defaults to the header's fixed 360px, and spans its anchor when fit is anchor", () => {
    renderPopover();
    const header = dialog().className.split(/\s+/);
    expect(header).toEqual(expect.arrayContaining(["absolute", "right-0", "w-[360px]"]));
    cleanup();
    // The inspector's sign-off card is narrower than 360px: a right-aligned
    // fixed width hung off its left edge and the panel clipped it.
    renderPopover({ fit: "anchor" });
    const anchor = dialog().className.split(/\s+/);
    expect(anchor).toEqual(expect.arrayContaining(["absolute", "inset-x-0"]));
    expect(anchor).not.toContain("w-[360px]");
    expect(anchor).not.toContain("right-0");
  });

  it("renders the asked headline, the note field and both arms", () => {
    renderPopover({ owed: { kind: "asked", request: requestMarker({ note: "Legal review" }), requester: "Dana Whitfield" } });
    expect(screen.getByText("Dana Whitfield asked you to sign off on v41")).toBeTruthy();
    expect(document.querySelector("[data-dm-review-sub]")?.textContent).toBe("Legal review");
    expect(screen.getByText("Note (optional)")).toBeTruthy();
    expect(approveButton().textContent).toBe("Approve v41");
    expect(requestChangesButton().textContent).toBe("Request changes");
  });

  it("renders the stale headline and its explanation", () => {
    renderPopover({ owed: STALE });
    expect(screen.getByText("Your approval of v37 no longer covers v41")).toBeTruthy();
    expect(document.querySelector("[data-dm-review-sub]")?.textContent).toBe(
      "The document changed after you approved it."
    );
    expect(dialog().getAttribute("data-dm-review-popover")).toBe("stale");
  });

  it("carries the typed note with the decision, trimmed, and omits an empty one", () => {
    const first = renderPopover({ note: "  looks right  " });
    fireEvent.click(approveButton());
    expect(first.onDecide.mock.calls).toEqual([["approved", "looks right"]]);
    cleanup();

    const second = renderPopover({ note: "   " });
    fireEvent.click(requestChangesButton());
    // A space bar is not a note: the arm is called with no second argument.
    expect(second.onDecide.mock.calls).toEqual([["changes_requested"]]);
  });

  it("reports every keystroke upward — the note lives in the parent, so a failed write cannot lose it", () => {
    const { onNoteChange } = renderPopover({ note: "" });
    fireEvent.change(noteField(), { target: { value: "n" } });
    expect(onNoteChange.mock.calls).toEqual([["n"]]);
  });

  it("is dead while the decision is in flight", () => {
    const posting: ApprovalOpState = {
      status: "posting",
      ws: "w",
      path: "p.md",
      decision: "approved",
    };
    renderPopover({ opState: posting });
    expect(isDisabled(approveButton())).toBe(true);
    expect(isDisabled(requestChangesButton())).toBe(true);
    expect(isDisabled(noteField())).toBe(true);
  });

  it("closes on Escape, and stops the key there so the document view does not also dismiss", () => {
    const onClose = vi.fn();
    const outer = vi.fn();
    render(
      <div onKeyDown={outer}>
        <ReviewPopover
          owed={ASKED}
          currentOrdinal={41}
          approvedOrdinal={null}
          note=""
          onNoteChange={() => {}}
          onDecide={() => {}}
          onClose={onClose}
          opState={{ status: "idle" }}
        />
      </div>
    );
    fireEvent.keyDown(dialog(), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it("ignores other keys", () => {
    const { onClose } = renderPopover();
    fireEvent.keyDown(dialog(), { key: "Enter" });
    expect(onClose).not.toHaveBeenCalled();
  });

  // AC9, ported: the arm that exists so nobody approves bytes they never read.
  it("shows the re-review refusal copy on content-changed", () => {
    renderPopover({ opState: { status: "content-changed", ws: "w", path: "p.md", decision: "approved" } });
    expect(
      screen.getByText("This document changed since you started — re-review before deciding.")
    ).toBeTruthy();
  });

  // Ported from approval-controls' failed-decision block (#205). The whole
  // wording table is `approvalFailureMessage`'s own contract, reached through
  // this import — these cases prove this surface routes to it and raises the
  // result as an alert rather than as a passive status line.
  describe("a decision that did not land", () => {
    function envelopeFailure(code: SyncErrorCode, message: string): ListFailure {
      const policy = classifyError(code);
      return {
        kind: "envelope",
        envelope: { code, action: policy.action, retryable: policy.retryable, message },
      };
    }
    function failed(failure: ListFailure): ApprovalOpState {
      return { status: "failed", ws: "w", path: "p.md", decision: "approved", failure };
    }

    it("names a 403 as a permission problem and never offers a retry", () => {
      renderPopover({
        opState: failed(envelopeFailure("forbidden", "You don't have access to do that")),
      });
      const alert = document.querySelector("[data-dm-approval-failed]")!;
      expect(alert.getAttribute("role")).toBe("alert");
      expect(alert.textContent).toContain("You don't have permission to sign off");
      expect(alert.textContent).not.toMatch(/try again/i);
    });

    it("punctuates a 412 before appending the retry, instead of running them together", () => {
      renderPopover({
        opState: failed(
          envelopeFailure("precondition_failed", "This document changed since you loaded it")
        ),
      });
      expect(document.querySelector("[data-dm-approval-failed]")!.textContent).toBe(
        "Couldn't record your decision. This document changed since you loaded it. Try again."
      );
    });

    it("distinguishes an unreachable daemon from a response it could not read", () => {
      const first = renderPopover({ opState: failed({ kind: "unreachable" }) });
      expect(document.querySelector("[data-dm-approval-failed]")!.textContent).toBe(
        "Couldn't reach the server, so your decision wasn't recorded. Try again."
      );
      first.unmount();
      renderPopover({ opState: failed({ kind: "malformed-response" }) });
      expect(document.querySelector("[data-dm-approval-failed]")!.textContent).toContain(
        "couldn't read"
      );
    });

    it("says nothing of the kind while idle", () => {
      renderPopover();
      expect(document.querySelector("[data-dm-approval-failed]")).toBeNull();
    });
  });

  // Ported from "#274 — admitted as the addressee".
  it("says why the viewer may decide at all when only the ask admits them", () => {
    renderPopover({ admittedAsAddressee: true });
    const line = document.querySelector("[data-dm-approval-addressee]")!;
    expect(line.getAttribute("role")).toBe("status");
    expect(line.textContent).toBe("You were asked to sign off on this document.");
  });

  it("says nothing of the kind to someone admitted by capability", () => {
    renderPopover();
    expect(document.querySelector("[data-dm-approval-addressee]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #741: decision-aware stale copy and the "See changes" entry.
// ---------------------------------------------------------------------------

describe("review popover — #741 stale sign-off compare", () => {
  it("stale changes_requested headline never says approval", () => {
    const withOrdinals = reviewHeadline({
      owed: STALE_CHANGES,
      currentOrdinal: 14,
      approvedOrdinal: 10,
      requester: null,
    });
    expect(withOrdinals).toBe("The document was edited after you requested changes on v10");
    const without = reviewHeadline({
      owed: STALE_CHANGES,
      currentOrdinal: null,
      approvedOrdinal: null,
      requester: null,
    });
    expect(without).toBe("The document was edited after you requested changes");
    expect(reviewSubline(STALE_CHANGES, 14)).toBe(
      "Check whether your request was addressed, then decide on v14."
    );
    expect(reviewSubline(STALE_CHANGES, null)).toBe("Check whether your request was addressed, then decide.");
    for (const line of [withOrdinals, without, reviewSubline(STALE_CHANGES, 14)]) {
      expect(line.toLowerCase()).not.toContain("approv");
    }
    // The approved arm is unchanged.
    expect(reviewSubline(STALE, 14)).toBe("The document changed after you approved it.");
  });

  it("seeChanges renders first when given and is absent otherwise", () => {
    const onOpen = vi.fn();
    renderPopover({ owed: STALE, seeChanges: { label: "See changes since v10", onOpen } });
    const link = document.querySelector("[data-dm-review-see-changes]") as HTMLButtonElement;
    expect(link.textContent).toBe("See changes since v10");
    // Before the note: the entry precedes the field in document order.
    expect(link.compareDocumentPosition(noteField()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(link);
    expect(onOpen).toHaveBeenCalledTimes(1);
    cleanup();
    renderPopover({ owed: STALE });
    expect(document.querySelector("[data-dm-review-see-changes]")).toBeNull();
  });

  it("the label omits an unknown ordinal", () => {
    expect(seeChangesLabel(10)).toBe("See changes since v10");
    expect(seeChangesLabel(null)).toBe("See what changed");
  });

  it("a compare failure prints inline as a status, by decision", () => {
    renderPopover({ owed: STALE_CHANGES, seeChangesFailure: seeChangesFailure("changes_requested") });
    const line = document.querySelector("[data-dm-review-see-changes-failed]")!;
    expect(line.getAttribute("role")).toBe("status");
    expect(line.textContent).toBe("Could not load the version you requested changes on.");
    expect(seeChangesFailure("approved")).toBe("Could not load the version you approved.");
  });
});

// OSS sends no email, so a typed note carries no email disclosure.
describe("ReviewPopover — no email disclosure", () => {
  it("a typed note adds no email line", () => {
    renderPopover({ note: "Ship it" });
    expect(document.querySelector("[data-dm-ask-email-disclosure]")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(/email/i);
  });
});
