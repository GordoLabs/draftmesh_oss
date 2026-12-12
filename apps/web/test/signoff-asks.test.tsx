import { parseMentionables } from "../src/workspaces/mentionables";
// @vitest-environment jsdom
//
// Issue #333 (spec signoff-via-comment-design): sign-off asked and answered in
// the Comments panel. Fixtures are lifted from approval-controls.test.tsx —
// the same marker shapes, so the two surfaces are proved against one record.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, fireEvent, within } from "@testing-library/react";
import { SignoffAsks, askQuoteLine } from "../src/ui/signoff-asks";
import { dedupePrincipalRefs, deriveParticipants } from "../src/workspaces/mentions";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";
import { classifyError } from "@draftmesh/contracts";
import {
  resetSignoffDrafts,
  signoffDraftKey,
} from "../src/workspaces/signoff-draft-memory";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import { markerPatchPath } from "../src/workspaces/marker-op-store";

afterEach(() => {
  cleanup();
  // Module-level by design (it has to outlive an unmount), so one
  // test's composition would otherwise seed the next one's composer.
  resetSignoffDrafts();
});

// No jest-dom matchers are installed in this repo (see
// test/editor/prose-toolbar-toggle.test.tsx) — use plain DOM checks
// (existence via query*/get*, `.disabled` property) instead of
// toBeInTheDocument()/toBeDisabled().
function isDisabled(el: Element): boolean {
  return (el as HTMLButtonElement).disabled === true;
}

const CURRENT = "sha256:current";

const PRIYA: CurrentPrincipal = {
  principalId: "p-priya",
  displayName: "Priya",
  email: null,
  principalKind: "user",
};

function requestMarker(over: {
  id?: string;
  author: string;
  assignedTo?: PrincipalRef;
  status?: "open" | "resolved";
  note?: string;
  /** The version the ask was made ON — what the card's quote line numbers. */
  versionId?: string;
}): Annotation {
  return {
    type: "approval_request",
    id: over.id ?? "r-1",
    author: over.author,
    principalId: "p-dana",
    principalKind: "user",
    timestamp: "2026-08-15T10:00:00.000Z",
    status: over.status ?? "open",
    replies: [],
    payload: {
      contentHash: CURRENT,
      ...(over.note !== undefined ? { note: over.note } : {}),
      ...(over.versionId !== undefined ? { versionId: over.versionId } : {}),
    },
    spliceByteOffset: 0,
    ...(over.assignedTo !== undefined ? { assignedTo: over.assignedTo } : {}),
  };
}

function cards(): HTMLElement[] {
  return [...document.querySelectorAll("[data-dm-signoff-ask-card]")] as HTMLElement[];
}

/** The one card, asserted to be the only one — every decide query is scoped to
 *  a card, never to `screen`: a viewer can hold two asks, and the toolbar is
 *  still rendering its own Approve for one more round. */
function onlyCard(): HTMLElement {
  const all = cards();
  expect(all).toHaveLength(1);
  return all[0]!;
}

// ---------------------------------------------------------------------------
// The ASK (spec D2 / AC3)
// ---------------------------------------------------------------------------

describe("SignoffAsks — the ask composer", () => {
  it("sends the picked people, deduping a typed name that matches a listed one", () => {
    const onAsk = vi.fn();
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        self={PRIYA}
        participants={[
          { name: "Dana", principalId: "p-dana" },
          // Self is offered only to a viewer whose grant approves (#1484,
          // `selfCanApprove`); this host says nothing, so she is not.
          { name: "Priya", principalId: "p-priya" },
        ]}
        onAsk={onAsk}
        // #406: the "Ask for sign-off" button is gone from this block — the
        // verb lives in the document's overflow menu and reaches the composer
        // as a nonce. Every composer case therefore opens it this way.
        openAskNonce={1}
      />
    );
    expect(screen.queryByLabelText("Priya")).toBeNull();

    // Send is inert until somebody is named.
    expect(isDisabled(screen.getByText("Send request"))).toBe(true);

    fireEvent.click(screen.getByRole("checkbox"));
    // "dana" is the SAME person as the ticked row: one marker, not two asking
    // her twice.
    fireEvent.change(screen.getByLabelText("Someone else's name"), { target: { value: "dana" } });
    fireEvent.change(screen.getByLabelText("What should they look at?"), {
      target: { value: "Ready for §3." },
    });
    fireEvent.click(screen.getByText("Send request"));

    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(onAsk).toHaveBeenCalledWith({
      requestees: [{ name: "Dana", principalId: "p-dana" }],
      note: "Ready for §3.",
    });
    // The composer closes on send — a second click would ask twice.
    expect(document.querySelector("[data-dm-signoff-picker]")).toBeNull();
  });

  it("keeps a partial send retryable: re-seeds with only who still needs asking", () => {
    // Spec invariant 6 — composed text is never discarded. Retrying the whole
    // original list would ask the people who succeeded a second time.
    const onAsk = vi.fn();
    const props = {
      openRequests: [] as Annotation[],
      opState: { status: "idle" } as const,
      participants: [
        { name: "Dana", principalId: "p-dana" },
        { name: "Raj", principalId: "p-raj" },
      ],
      onAsk,
      openAskNonce: 1,
    };
    const { rerender } = render(<SignoffAsks {...props} requestState={{ status: "idle" }} />);

    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    fireEvent.change(screen.getByLabelText("Someone else's name"), { target: { value: "Sam" } });
    fireEvent.change(screen.getByLabelText("What should they look at?"), {
      target: { value: "Ready for §3." },
    });
    fireEvent.click(screen.getByText("Send request"));
    expect(onAsk).toHaveBeenCalledTimes(1);

    rerender(
      <SignoffAsks
        {...props}
        requestState={{
          status: "partial",
          ws: "ws-1",
          path: "spec.md",
          succeeded: [{ name: "Dana", principalId: "p-dana" }],
          failed: [{ name: "Raj", principalId: "p-raj" }, { name: "Sam" }],
          failure: { kind: "unreachable" },
          versionId: "v-2",
        }}
      />
    );

    // The composer is back, holding exactly the people who were not asked —
    // the free-text name among them — with the message intact.
    expect(document.querySelector("[data-dm-signoff-picker]")).not.toBeNull();
    expect((screen.getByLabelText("Someone else's name") as HTMLInputElement).value).toBe("Sam");
    expect((screen.getByLabelText("What should they look at?") as HTMLInputElement).value).toBe(
      "Ready for §3."
    );
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([false, true]);

    fireEvent.click(screen.getByText("Send request"));
    expect(onAsk).toHaveBeenLastCalledWith({
      requestees: [{ name: "Raj", principalId: "p-raj" }, { name: "Sam" }],
      note: "Ready for §3.",
    });
  });

  it("a typed name that matches nobody cannot be made 'Only the addressee' (the engine needs a principalId)", () => {
    const onAsk = vi.fn();
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        participants={[{ name: "Dana", principalId: "p-dana" }]}
        onAsk={onAsk}
        openAskNonce={1}
      />
    );
    fireEvent.change(screen.getByLabelText("Someone else's name"), { target: { value: "Sam" } });
    const only = screen.getByRole("option", { name: "Only the addressee" }) as HTMLOptionElement;
    expect(only.disabled).toBe(true);
    expect((screen.getByRole("option", { name: "A person" }) as HTMLOptionElement).disabled).toBe(false);
    fireEvent.change(screen.getByRole("combobox", { name: "Who decides" }), { target: { value: "addressee" } });
    fireEvent.click(screen.getByText("Send request"));
    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(onAsk.mock.calls[0]![0]).toEqual({ requestees: [{ name: "Sam" }] });
  });

  it("warns — and does NOT refuse — when a typed name matches nobody (#106)", () => {
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        participants={[{ name: "Dana", principalId: "p-dana" }]}
        onAsk={() => {}}
        openAskNonce={1}
      />
    );
    expect(document.querySelector("[data-dm-signoff-unnotifiable]")).toBeNull();

    fireEvent.change(screen.getByLabelText("Someone else's name"), { target: { value: "Sam" } });
    expect(document.querySelector("[data-dm-signoff-unnotifiable]")?.textContent).toBe(
      "This name doesn't match anyone with access to this document — they won't be notified."
    );
    // The warning is not wired into the send: the note remains a valid record
    // of the ask, and principalId is a routing HINT, never a requirement.
    expect(isDisabled(document.querySelector("[data-dm-signoff-send]")!)).toBe(false);
  });

  it("says AMBIGUOUS, not unmatched, when two people answer to the typed name", () => {
    // "Raj" with two Rajs matches too many people, not none — telling the
    // sender it "doesn't match anyone with access" would be a confident false
    // sentence about the one case where the person is right there in the list.
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        participants={[
          { name: "Raj Mehta", principalId: "p-raj-1" },
          { name: "Raj Patel", principalId: "p-raj-2" },
        ]}
        onAsk={() => {}}
        openAskNonce={1}
      />
    );
    fireEvent.change(screen.getByLabelText("Someone else's name"), { target: { value: "Raj" } });
    expect(document.querySelector("[data-dm-signoff-unnotifiable]")?.textContent).toBe(
      'More than one person here answers to "Raj" — DraftMesh can\'t tell which, ' +
        "so no notification will be sent. Tick the person in the list instead."
    );
  });

  it("disambiguates colliding candidate display names with an id suffix", () => {
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        participants={[
          { name: "Raj", principalId: "p-raj-aaaa" },
          { name: "Raj", principalId: "p-raj-bbbb" },
          // Unique name: no suffix, nothing to disambiguate from.
          { name: "Dana", principalId: "p-dana-cccc" },
        ]}
        onAsk={() => {}}
        openAskNonce={1}
      />
    );
    const suffixes = [...document.querySelectorAll("[data-dm-signoff-candidate-suffix]")].map(
      (el) => el.textContent
    );
    expect(suffixes).toEqual(["·aaaa", "·bbbb"]);
  });

  it("hides the ask affordance entirely when no handler is supplied (AC2/AC7)", () => {
    // `comment`-rated write: a suggest- or view-ceiling viewer is offered no
    // ask at all — hidden, never a disabled button. #406 adds a second door to
    // close: the nonce is bumped here too, and a viewer with no `onAsk` must
    // still get no composer out of it.
    render(
      <SignoffAsks
        openRequests={[requestMarker({ author: "Dana", assignedTo: { name: "Raj" } })]}
        opState={{ status: "idle" }}
        participants={[{ name: "Dana", principalId: "p-dana" }]}
        openAskNonce={1}
      />
    );
    expect(document.querySelector("[data-dm-signoff-picker]")).toBeNull();
    // The card itself is NOT gated: reading who was asked is not a write.
    expect(cards()).toHaveLength(1);
  });

  it("no longer draws an 'Ask for sign-off' button of its own (#406)", () => {
    // The verb moved to the document's overflow menu. A block that still drew
    // it would put the same act in two places and re-introduce the permanent
    // "you could ask someone" chrome this phase removed.
    render(
      <SignoffAsks
        openRequests={[requestMarker({ author: "Dana", assignedTo: { name: "Raj" } })]}
        opState={{ status: "idle" }}
        participants={[{ name: "Dana", principalId: "p-dana" }]}
        onAsk={() => {}}
      />
    );
    expect(screen.queryByRole("button", { name: "Ask for sign-off" })).toBeNull();
    expect(document.querySelector("[data-dm-signoff-picker]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The ANSWER, on the card (spec D4 / AC5 / AC6)
// ---------------------------------------------------------------------------

describe("SignoffAsks — answering on the card", () => {
  const MINE = [
    requestMarker({
      id: "r-mine",
      author: "Dana",
      assignedTo: { name: "Priya", principalId: "p-priya" },
      note: "Look at §3",
    }),
  ];

  it("a card addressed to me carries the chip anatomy and ONE primary", () => {
    // #406: the card is a summary — avatar, bold asker, verb phrase, relative
    // time, the quote line naming what is being signed, the note as body, and
    // exactly one button. The Approve / Request changes PAIR is gone from the
    // card: a decision is a considered act and it happens in the popover that
    // button opens.
    render(
      <SignoffAsks
        openRequests={MINE}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
      />
    );
    const card = onlyCard();
    expect(card.getAttribute("data-dm-signoff-ask-mine")).toBe("true");
    expect(card.querySelector("[data-dm-signoff-ask-asker]")?.textContent).toBe("Dana");
    expect(card.querySelector("[data-dm-signoff-ask-verb]")?.textContent).toBe(
      "asked you to sign off"
    );
    // The quote line: a sign-off covers the whole document, and with no loaded
    // history it names no version rather than guessing one.
    expect(card.querySelector("[data-dm-signoff-request-version]")?.textContent).toBe(
      "The whole document, as it stands now."
    );
    // The requester's note is the card's BODY, not a "· " suffix on the
    // headline.
    expect(card.querySelector("[data-dm-signoff-request-note]")?.textContent).toBe("Look at §3");
    expect(within(card).getByRole("button", { name: "Review…" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "Request changes" })).toBeNull();
  });

  it("puts the asker and the verb phrase on separate rows, and never cuts the verb (#651)", () => {
    // The chip's two-row headline: one row held the name, the verb and the
    // time, and in the fixed-width rail both `truncate`s gave way. jsdom has
    // no layout, so this pins the structure — separate rows, only the name
    // allowed to ellipse, both with a hover title.
    const LONG = "sasha.h.harper+draftmesh@mail.test";
    render(
      <SignoffAsks
        openRequests={[
          requestMarker({
            id: "r-mine",
            author: LONG,
            assignedTo: { name: "Priya", principalId: "p-priya" },
          }),
        ]}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
      />
    );
    const card = onlyCard();
    const asker = card.querySelector("[data-dm-signoff-ask-asker]") as HTMLElement;
    const verb = card.querySelector("[data-dm-signoff-ask-verb]") as HTMLElement;
    expect(asker.parentElement).not.toBe(verb.parentElement);
    expect(asker.parentElement?.contains(verb)).toBe(false);
    expect(asker.classList.contains("truncate")).toBe(true);
    expect(asker.getAttribute("title")).toBe(LONG);
    expect(verb.classList.contains("truncate")).toBe(false);
    expect(verb.getAttribute("title")).toBe("asked you to sign off");
    // The time rides the verb's row.
    const time = card.querySelector("[data-dm-signoff-ask-time]");
    expect(time?.parentElement).toBe(verb.parentElement);
  });

  it("names the version in the quote line and the primary when history can number it", () => {
    render(
      <SignoffAsks
        openRequests={[
          requestMarker({
            id: "r-mine",
            author: "Dana",
            assignedTo: { name: "Priya", principalId: "p-priya" },
            versionId: "v-4",
          }),
        ]}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
        history={{
          versions: [{ versionId: "v-4", textChange: true }, { versionId: "v-3", textChange: true }, { versionId: "v-2", textChange: true }, { versionId: "v-1", textChange: true }],
          complete: true,
        }}
      />
    );
    const card = onlyCard();
    // #740 D4: an ask on the current text says which version it was asked on
    // and that the text has not changed; the "Version vN" line is retired.
    expect(card.querySelector("[data-dm-signoff-request-version]")?.textContent).toBe(
      "Asked on v4 — the text hasn't changed since."
    );
    expect(within(card).getByRole("button", { name: "Review v4…" })).toBeTruthy();
  });

  it("names BOTH versions when the ask was made on an older one, and the primary names the current", () => {
    // Dana asked on v3; the document is on v4 now. "Version v3 — as it stands
    // now" over a "Review v4…" button would assert the older version is
    // current, so the quote line says what actually happened.
    render(
      <SignoffAsks
        openRequests={[
          requestMarker({
            id: "r-older",
            author: "Dana",
            assignedTo: { name: "Priya", principalId: "p-priya" },
            versionId: "v-3",
          }),
        ]}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
        currentVersionId="v-4"
        history={{
          versions: [{ versionId: "v-4", textChange: true }, { versionId: "v-3", textChange: true }, { versionId: "v-2", textChange: true }, { versionId: "v-1", textChange: true }],
          complete: true,
        }}
      />
    );
    const card = onlyCard();
    expect(card.querySelector("[data-dm-signoff-request-version]")?.textContent).toBe(
      "Asked on v3 — the document is now on v4."
    );
    expect(within(card).getByRole("button", { name: "Review v4…" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Review v3…" })).toBeNull();
  });

  it("issue #432, #740: Raj's ask on an unchanged PRD after three comments reads Asked on v1, and the button stays Review v1", () => {
    // The ask's own write and every comment after it are annotation-only
    // versions: they carry the number of the one text. Not a word has
    // changed, so the card and the button both stay on v1.
    const history = {
      versions: [
        { versionId: "v-4", textChange: false },
        { versionId: "v-3", textChange: false },
        { versionId: "v-2", textChange: false },
        { versionId: "v-1", textChange: true },
      ],
      complete: true,
    };
    const ask = requestMarker({
      id: "r-own",
      author: "Dana",
      assignedTo: { name: "Priya", principalId: "p-priya" },
      versionId: "v-1",
    });
    const { unmount } = render(
      <SignoffAsks
        openRequests={[ask]}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
        currentVersionId="v-4"
        contentHash={CURRENT}
        history={history}
      />
    );
    let line = onlyCard().querySelector("[data-dm-signoff-request-version]")!;
    expect(line.textContent).toBe("Asked on v1 — the text hasn't changed since.");
    expect(line.getAttribute("data-dm-signoff-request-text-changed")).toBe("false");
    expect(within(onlyCard()).getByRole("button", { name: "Review v1…" })).toBeTruthy();
    unmount();

    // A real prose edit moves the hash before the history list has caught up:
    // the hash outranks the stale list, and the card says the text changed.
    const stale = render(
      <SignoffAsks
        openRequests={[ask]}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
        currentVersionId="v-4"
        contentHash="sha256:edited"
        history={history}
      />
    );
    line = onlyCard().querySelector("[data-dm-signoff-request-version]")!;
    expect(line.textContent).toBe("Asked on v1 — the text has changed since.");
    stale.unmount();

    // The list catches up with the edit as a second text version.
    history.versions.unshift({ versionId: "v-5", textChange: true });
    render(
      <SignoffAsks
        openRequests={[ask]}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
        currentVersionId="v-5"
        contentHash="sha256:edited"
        history={history}
      />
    );
    line = onlyCard().querySelector("[data-dm-signoff-request-version]")!;
    expect(line.textContent).toBe("Asked on v1 — the document is now on v2.");
    expect(line.getAttribute("data-dm-signoff-request-text-changed")).toBe("true");
  });

  it("issue #432, #740 D4: askQuoteLine covers every row of the branch table", () => {
    // vN, number unmoved, hash unchanged or unknown.
    expect(askQuoteLine(2, 2, false)).toBe("Asked on v2 — the text hasn't changed since.");
    expect(askQuoteLine(2, 2, null)).toBe("Asked on v2 — the text hasn't changed since.");
    expect(askQuoteLine(1, null, false)).toBe("Asked on v1 — the text hasn't changed since.");
    // vN, number unmoved, hash changed: the hash outranks a stale list.
    expect(askQuoteLine(1, 1, true)).toBe("Asked on v1 — the text has changed since.");
    expect(askQuoteLine(1, null, true)).toBe("Asked on v1 — the text has changed since.");
    // vN, number moved: a moved number means the text changed, whatever the hash says.
    expect(askQuoteLine(1, 3, true)).toBe("Asked on v1 — the document is now on v3.");
    expect(askQuoteLine(1, 2, null)).toBe("Asked on v1 — the document is now on v2.");
    expect(askQuoteLine(1, 2, false)).toBe("Asked on v1 — the document is now on v2.");
    // No number.
    expect(askQuoteLine(null, 2, null)).toBe("The whole document, as it stands now.");
    expect(askQuoteLine(null, 2, false)).toBe("The whole document, as it stands now.");
    expect(askQuoteLine(null, null, true)).toBe(
      "The whole document — its text has changed since this was asked."
    );
  });

  it("a card addressed to SOMEONE ELSE offers no primary, even holding edit (AC6)", () => {
    // `canDecide` is the edit ceiling and it is deliberately true here: the
    // gate that matters is whose name is on the ask, not what the viewer may
    // write. The card still renders — reading who is being waited on is not a
    // write — it simply carries no verb.
    render(
      <SignoffAsks
        openRequests={[
          requestMarker({ author: "Dana", assignedTo: { name: "Raj", principalId: "p-raj" } }),
        ]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canDecide
        onDecide={() => {}}
      />
    );
    const card = onlyCard();
    expect(card.getAttribute("data-dm-signoff-ask-mine")).toBe("false");
    expect(card.querySelector("[data-dm-signoff-ask-verb]")?.textContent).toBe(
      "asked Raj to sign off"
    );
    expect(within(card).queryByRole("button", { name: /^Review/ })).toBeNull();
  });

  it("the primary opens the Review popover on that card, which records the decision", () => {
    const onDecide = vi.fn();
    render(
      <SignoffAsks
        openRequests={MINE}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={onDecide}
      />
    );
    const card = onlyCard();
    fireEvent.click(within(card).getByRole("button", { name: "Review…" }));
    // Nothing is recorded by opening the step (#274's rule, kept).
    expect(onDecide).not.toHaveBeenCalled();
    // ANCHORED TO THE CARD: the popover is absolutely positioned under the
    // card it belongs to, not floated at the panel root.
    const pop = card.querySelector("[data-dm-review-popover]");
    expect(pop).not.toBeNull();
    expect(pop!.getAttribute("data-dm-review-popover")).toBe("asked");
    // …and sized to the card, not the header's 360px, so it cannot overflow
    // the inspector's scroll container and be clipped.
    expect(pop!.getAttribute("data-dm-review-popover-fit")).toBe("anchor");

    fireEvent.change(card.querySelector("[data-dm-approval-note-input]")!, {
      target: { value: "Reads well." },
    });
    fireEvent.click(card.querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls[0]).toEqual(["approved", "Reads well."]);
    // The step closes on send; the outcome is what reopens it.
    expect(onlyCard().querySelector("[data-dm-review-popover]")).toBeNull();
  });

  it("records changes_requested from the same popover, note or no note", () => {
    // REWRITTEN RULE (#406). `DecisionConfirmPanel` refused a bare
    // changes_requested ("the note is the point"); `ReviewPopover` draws a
    // plain button, and the board is the reference for interaction. The
    // deviation is asserted here rather than left to be rediscovered.
    const onDecide = vi.fn();
    render(
      <SignoffAsks
        openRequests={MINE}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={onDecide}
      />
    );
    const card = onlyCard();
    fireEvent.click(within(card).getByRole("button", { name: "Review…" }));
    const requestChanges = card.querySelector("[data-dm-review-request-changes]")!;
    expect(isDisabled(requestChanges)).toBe(false);

    // Whitespace is not a note — it is trimmed away rather than recorded.
    fireEvent.change(card.querySelector("[data-dm-approval-note-input]")!, {
      target: { value: "   " },
    });
    fireEvent.click(requestChanges);
    expect(onDecide).toHaveBeenLastCalledWith("changes_requested");

    fireEvent.click(within(onlyCard()).getByRole("button", { name: "Review…" }));
    fireEvent.change(onlyCard().querySelector("[data-dm-approval-note-input]")!, {
      target: { value: "§3 contradicts §1." },
    });
    fireEvent.click(onlyCard().querySelector("[data-dm-review-request-changes]")!);
    expect(onDecide).toHaveBeenLastCalledWith("changes_requested", "§3 contradicts §1.");
  });

  it("opens the Review popover on ONE card only when the viewer holds two asks", () => {
    // Two people can ask the same reviewer; `computeApproval` resolves every
    // open request addressed to the decider, so two live cards is a real
    // state. The open popover is keyed by marker id for exactly this.
    render(
      <SignoffAsks
        openRequests={[
          requestMarker({
            id: "r-1",
            author: "Dana",
            assignedTo: { name: "Priya", principalId: "p-priya" },
          }),
          requestMarker({
            id: "r-2",
            author: "Raj",
            assignedTo: { name: "Priya", principalId: "p-priya" },
          }),
        ]}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
      />
    );
    const [first, second] = cards();
    fireEvent.click(within(first!).getByRole("button", { name: "Review…" }));
    expect(first!.querySelector("[data-dm-review-popover]")).not.toBeNull();
    expect(second!.querySelector("[data-dm-review-popover]")).toBeNull();
  });

  it("hides the primary when the viewer may not decide (AC7)", () => {
    render(
      <SignoffAsks
        openRequests={MINE}
        opState={{ status: "idle" }}
        self={PRIYA}
        canDecide={false}
        onDecide={() => {}}
      />
    );
    const card = onlyCard();
    // Still "asked you" — the record is never gated, only the answer is.
    expect(card.querySelector("[data-dm-signoff-ask-verb]")?.textContent).toBe(
      "asked you to sign off"
    );
    expect(within(card).queryByRole("button", { name: /^Review/ })).toBeNull();
  });

  it("hides the primary when no onDecide handler is supplied", () => {
    render(<SignoffAsks openRequests={MINE} opState={{ status: "idle" }} self={PRIYA} />);
    expect(within(onlyCard()).queryByRole("button", { name: /^Review/ })).toBeNull();
  });

  it("clears the composed note on success and keeps it on a failure", () => {
    const props = {
      openRequests: MINE,
      self: PRIYA,
      onDecide: () => {},
    };
    const { rerender } = render(<SignoffAsks {...props} opState={{ status: "idle" }} />);
    const card = onlyCard();
    fireEvent.click(within(card).getByRole("button", { name: "Review…" }));
    fireEvent.change(card.querySelector("[data-dm-approval-note-input]")!, {
      target: { value: "§3 contradicts §1." },
    });
    fireEvent.click(card.querySelector("[data-dm-review-request-changes]")!);

    // THE POSTING TRANSITION IS NOT OPTIONAL in this sequence. `submit` sets
    // {status:"posting"} synchronously before its first await, so this object
    // always reaches the effect between the decision and the outcome. A test
    // that jumps straight from idle to failed cannot see an ownership latch
    // being eaten by it — which is precisely how verify round 2 found a live
    // bug under green tests.
    rerender(
      <SignoffAsks
        {...props}
        opState={{ status: "posting", ws: "ws-1", path: "spec.md", decision: "changes_requested" }}
      />
    );

    // Nothing landed: the note stands as typed, reopened on the card it was
    // composed on.
    rerender(
      <SignoffAsks
        {...props}
        opState={{
          status: "failed",
          ws: "ws-1",
          path: "spec.md",
          decision: "changes_requested",
          failure: { kind: "unreachable" },
        }}
      />
    );
    const reopened = onlyCard();
    expect(reopened.querySelector("[data-dm-review-popover]")).not.toBeNull();
    expect(
      (reopened.querySelector("[data-dm-approval-note-input]") as HTMLTextAreaElement).value
    ).toBe("§3 contradicts §1.");
    // The refusal is reported inside the step, as decision-weight news.
    expect(reopened.querySelector("[data-dm-approval-failed]")?.getAttribute("role")).toBe("alert");

    // A success this surface did NOT send leaves the composition alone. The
    // only way to reach it is the header's own decision landing while this
    // note sits unsent, and discarding someone's composed words on the
    // strength of a different decision is exactly what invariant 6 forbids.
    rerender(
      <SignoffAsks
        {...props}
        opState={{
          status: "succeeded",
          ws: "ws-1",
          path: "spec.md",
          decision: "approved",
          versionId: "v-2",
          contentHash: CURRENT,
        }}
      />
    );
    expect(
      (onlyCard().querySelector("[data-dm-approval-note-input]") as HTMLTextAreaElement).value
    ).toBe("§3 contradicts §1.");

    // The reviewer's own retry, on the other hand, clears it: from here the
    // document holds the decision.
    fireEvent.click(onlyCard().querySelector("[data-dm-review-request-changes]")!);
    rerender(
      <SignoffAsks
        {...props}
        opState={{ status: "posting", ws: "ws-1", path: "spec.md", decision: "changes_requested" }}
      />
    );
    rerender(
      <SignoffAsks
        {...props}
        opState={{
          status: "succeeded",
          ws: "ws-1",
          path: "spec.md",
          decision: "changes_requested",
          versionId: "v-3",
          contentHash: CURRENT,
        }}
      />
    );
    expect(onlyCard().querySelector("[data-dm-review-popover]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The empty case
// ---------------------------------------------------------------------------

describe("SignoffAsks — nothing to show", () => {
  it("renders nothing at all with no open asks and no ask affordance", () => {
    // An empty heading over a document nobody has been asked about is noise.
    const { container } = render(<SignoffAsks openRequests={[]} opState={{ status: "idle" }} />);
    expect(container.innerHTML).toBe("");
    expect(document.querySelector("[data-dm-signoff-asks]")).toBeNull();
  });

  it("renders nothing for an asker with nothing open yet (#406 — REWRITTEN)", () => {
    // This case used to assert the opposite: the block rendered for anyone who
    // *could* ask, carrying a "Sign-off" heading and an "Ask for sign-off"
    // button over a document nobody had been asked about. The rule inverted —
    // the block is demand-gated now, and the ask verb lives in the header's
    // overflow menu.
    const { container } = render(
      <SignoffAsks openRequests={[]} opState={{ status: "idle" }} onAsk={() => {}} />
    );
    expect(container.innerHTML).toBe("");
    expect(document.querySelector("[data-dm-signoff-asks]")).toBeNull();
  });

  it("renders with JUST the composer when the overflow row opened it on an empty document", () => {
    // The one case where the block appears with no open ask: the reader chose
    // "Ask for sign-off…" from the document's overflow menu.
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        participants={[{ name: "Dana", principalId: "p-dana" }]}
        onAsk={() => {}}
        openAskNonce={1}
      />
    );
    expect(document.querySelector("[data-dm-signoff-asks]")).not.toBeNull();
    expect(document.querySelector("[data-dm-signoff-picker]")).not.toBeNull();
    expect(cards()).toHaveLength(0);

    // …and dismissing it puts the block away again.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.querySelector("[data-dm-signoff-asks]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Verify round 1 regressions (#333)
// ---------------------------------------------------------------------------

describe("SignoffAsks — the ask's outcome is reported", () => {
  // These four cases exist because the first build moved the picker out of the
  // toolbar and left its `partial` / `failed` banners behind, so an ask that
  // did not land announced itself NOWHERE in the app.
  const ASKER = {
    openRequests: [] as Annotation[],
    opState: { status: "idle" } as const,
    participants: [{ name: "Dana", principalId: "p-dana" }],
    onAsk: () => {},
  };

  it("names who was asked and who still needs asking on a partial send", () => {
    // The dangerous outcome: HEAD moved and a card for Dana really did appear,
    // so silence here reads as "everyone was asked".
    render(
      <SignoffAsks
        {...ASKER}
        requestState={{
          status: "partial",
          ws: "ws-1",
          path: "spec.md",
          succeeded: [{ name: "Dana", principalId: "p-dana" }],
          failed: [{ name: "Raj", principalId: "p-raj" }],
          failure: { kind: "unreachable" },
          versionId: "v-2",
        }}
      />
    );
    const banner = document.querySelector("[data-dm-signoff-request-partial]");
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toBe("Asked Dana. Couldn't ask Raj — try again for them.");
    // Not worded as success, and not an alert either: something did land.
    expect(banner!.getAttribute("role")).toBe("status");
  });

  it("raises an alert, with no false promise of a retry, when nothing landed", () => {
    render(
      <SignoffAsks
        {...ASKER}
        requestState={{
          status: "failed",
          ws: "ws-1",
          path: "spec.md",
          failed: [{ name: "Dana", principalId: "p-dana" }],
          failure: {
            kind: "envelope",
            envelope: {
              code: "forbidden",
              action: classifyError("forbidden").action,
              retryable: classifyError("forbidden").retryable,
              message: "You do not have permission to ask for sign-off here.",
            },
          },
        }}
      />
    );
    const alert = document.querySelector("[data-dm-signoff-request-failed]");
    expect(alert).not.toBeNull();
    expect(alert!.getAttribute("role")).toBe("alert");
    // A refusal must not be worded as a hiccup (#205).
    expect(alert!.textContent?.toLowerCase()).not.toContain("try again");
  });

  it("announces a clean send to a screen reader", () => {
    render(
      <SignoffAsks
        {...ASKER}
        requestState={{ status: "succeeded", ws: "ws-1", path: "spec.md", versionId: "v-2" }}
      />
    );
    expect(screen.getByText("Sign-off requested")).toBeTruthy();
  });
});

describe("SignoffAsks — the decision store is shared with the toolbar", () => {
  const MINE = [
    requestMarker({
      id: "r-mine",
      author: "Dana",
      assignedTo: { name: "Priya", principalId: "p-priya" },
    }),
  ];

  it("ignores an outcome for a decision this surface never sent", () => {
    // The toolbar's Approve writes through the SAME store. Before the
    // ownership latch, its failure reopened a confirming step on a card the
    // reviewer never touched — and that panel's Confirm would have recorded
    // the note composed for something else.
    const onDecide = vi.fn();
    const props = { openRequests: MINE, self: PRIYA, onDecide };
    const { rerender } = render(<SignoffAsks {...props} opState={{ status: "idle" }} />);
    const card = onlyCard();

    // A note is composed on the card but never confirmed — the reviewer walked
    // away mid-sentence.
    fireEvent.click(within(card).getByRole("button", { name: "Review…" }));
    fireEvent.change(card.querySelector("[data-dm-approval-note-input]")!, {
      target: { value: "abandoned" },
    });
    // Escape dismisses the step — the popover owns its own key handling.
    fireEvent.keyDown(card.querySelector("[data-dm-review-popover]")!, { key: "Escape" });
    expect(card.querySelector("[data-dm-review-popover]")).toBeNull();

    // Somebody else's op fails — the toolbar's, not this card's.
    rerender(
      <SignoffAsks
        {...props}
        opState={{
          status: "failed",
          ws: "ws-1",
          path: "spec.md",
          decision: "approved",
          failure: { kind: "unreachable" },
        }}
      />
    );
    expect(onlyCard().querySelector("[data-dm-review-popover]")).toBeNull();
    expect(onDecide).not.toHaveBeenCalled();
  });
});

describe("SignoffAsks — an unsent ask survives the panel", () => {
  it("re-seeds the composer after an unmount, then forgets it on a clean send", () => {
    // The composer lives behind `commentsExpanded`, and History or the Agents
    // panel can arbitrate Comments closed. Its previous home — the toolbar —
    // was never unmounted, so this is a loss the move introduced (invariant 6).
    const docKey = signoffDraftKey("ws-1", "spec.md");
    const props = {
      openRequests: [] as Annotation[],
      opState: { status: "idle" } as const,
      participants: [{ name: "Dana", principalId: "p-dana" }],
      onAsk: () => {},
      docKey,
    };
    const first = render(<SignoffAsks {...props} openAskNonce={1} />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByLabelText("What should they look at?"), {
      target: { value: "Ready for §3." },
    });

    // The panel collapses mid-compose.
    first.unmount();
    render(<SignoffAsks {...props} />);

    // Back, open, with the person still ticked and the message intact.
    expect(document.querySelector("[data-dm-signoff-picker]")).not.toBeNull();
    expect((screen.getByLabelText("What should they look at?") as HTMLInputElement).value).toBe(
      "Ready for §3."
    );
    expect((screen.getAllByRole("checkbox")[0] as HTMLInputElement).checked).toBe(true);

    cleanup();
    // A landed send clears it: the document holds the asks now, and a
    // resurrected copy would offer to ask the same people twice.
    render(
      <SignoffAsks
        {...props}
        requestState={{ status: "succeeded", ws: "ws-1", path: "spec.md", versionId: "v-2" }}
      />
    );
    cleanup();
    render(<SignoffAsks {...props} />);
    expect(document.querySelector("[data-dm-signoff-picker]")).toBeNull();
  });

  it("keeps each document's composition to itself", () => {
    const props = {
      openRequests: [] as Annotation[],
      opState: { status: "idle" } as const,
      participants: [{ name: "Dana", principalId: "p-dana" }],
      onAsk: () => {},
    };
    render(<SignoffAsks {...props} docKey={signoffDraftKey("ws-1", "spec.md")} openAskNonce={1} />);
    fireEvent.change(screen.getByLabelText("What should they look at?"), {
      target: { value: "for spec.md only" },
    });
    cleanup();

    render(<SignoffAsks {...props} docKey={signoffDraftKey("ws-1", "other.md")} />);
    expect(document.querySelector("[data-dm-signoff-picker]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Epic #406: "Ask for sign-off" moves to the document overflow, which has to
// open this composer from outside the block — and usually from outside its
// lifetime, since the Comments panel is collapsed until the row is clicked.
// ---------------------------------------------------------------------------

describe("openAskNonce", () => {
  const props = {
    openRequests: [] as Annotation[],
    opState: { status: "idle" } as const,
    participants: [{ name: "Dana", principalId: "p-dana" }],
    onAsk: () => {},
  };

  it("opens the composer on a fresh mount that already carries a nonce", () => {
    // The real sequence: overflow row → panel expands → this block mounts with
    // the nonce already bumped. Seeding the guard from the mount-time prop
    // would make the menu row do nothing at all.
    render(<SignoffAsks {...props} openAskNonce={1} />);
    expect(document.querySelector("[data-dm-signoff-picker]")).not.toBeNull();
  });

  it("reopens on a NEW nonce and leaves a repeated one alone", () => {
    const { rerender } = render(<SignoffAsks {...props} openAskNonce={0} />);
    expect(document.querySelector("[data-dm-signoff-picker]")).toBeNull();

    rerender(<SignoffAsks {...props} openAskNonce={1} />);
    expect(document.querySelector("[data-dm-signoff-picker]")).not.toBeNull();

    // The reader closes it; within this mount the same nonce leaves it closed.
    // (Across a REMOUNT it cannot — the host must zero a consumed nonce; see
    // the effect's comment in signoff-asks.tsx.)
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.querySelector("[data-dm-signoff-picker]")).toBeNull();
    rerender(<SignoffAsks {...props} openAskNonce={1} />);
    expect(document.querySelector("[data-dm-signoff-picker]")).toBeNull();

    // A fresh click on the menu row bumps it, and the composer comes back.
    rerender(<SignoffAsks {...props} openAskNonce={2} />);
    expect(document.querySelector("[data-dm-signoff-picker]")).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Issue #433: a NAME-ONLY addressee is nobody's ask to answer.
// ---------------------------------------------------------------------------

describe("SignoffAsks — a name-only addressee (#433)", () => {
  const NAME_ONLY = [
    requestMarker({ id: "r-name", author: "Dana", assignedTo: { name: "Priya" } }),
  ];
  const DANA: CurrentPrincipal = {
    principalId: "p-dana",
    displayName: "Dana",
    email: null,
    principalKind: "user",
  };

  it("never tells a viewer below edit it is theirs — the door would refuse them", () => {
    render(
      <SignoffAsks
        openRequests={NAME_ONLY}
        opState={{ status: "idle" }}
        self={PRIYA}
        canDecide={false}
        onDecide={() => {}}
      />
    );
    const card = onlyCard();
    expect(card.getAttribute("data-dm-signoff-ask-mine")).toBe("false");
    expect(card.querySelector("[data-dm-signoff-ask-verb]")?.textContent).toBe(
      "asked Priya (not linked to an account) to sign off"
    );
    expect(within(card).queryByRole("button", { name: /^Review/ })).toBeNull();
    // Not the asker and not an editor: the label says it, no fix-it hint.
    expect(card.querySelector("[data-dm-signoff-ask-unlinked-hint]")).toBeNull();
  });

  it("still answers for an editor named that way — their own grant decides (F2)", () => {
    render(
      <SignoffAsks
        openRequests={NAME_ONLY}
        opState={{ status: "idle" }}
        self={PRIYA}
        canDecide={true}
        onDecide={() => {}}
      />
    );
    const card = onlyCard();
    expect(card.getAttribute("data-dm-signoff-ask-mine")).toBe("true");
    expect(within(card).getByRole("button", { name: /^Review/ })).toBeTruthy();
  });

  it("tells the ASKER the ask cannot be answered until it names an account", () => {
    render(
      <SignoffAsks
        openRequests={NAME_ONLY}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
      />
    );
    const card = onlyCard();
    expect(card.querySelector("[data-dm-signoff-ask-verb]")?.textContent).toBe(
      "asked Priya (not linked to an account) to sign off"
    );
    expect(card.querySelector("[data-dm-signoff-ask-unlinked-hint]")?.textContent).toContain(
      "isn't linked to an account"
    );
  });
});

// ---------------------------------------------------------------------------
// Issue #471 D4: the composer's miss copy tells the truth about WHY a typed
// name cannot be addressed.
// ---------------------------------------------------------------------------

describe("SignoffAsks — pending grantee vs a real miss (#471 D4)", () => {
  const PENDING =
    "They haven't opened this document yet, so they can't be asked by name. They've already been sent the share invitation.";
  const MISS = "This name doesn't match anyone with access to this document — they won't be notified.";

  function typeName(value: string): string | null | undefined {
    fireEvent.change(screen.getByLabelText("Someone else's name"), { target: { value } });
    return document.querySelector("[data-dm-signoff-unnotifiable]")?.textContent;
  }

  it("names a pending grantee as someone who has not opened the document yet", () => {
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        participants={[{ name: "Dana", principalId: "p-dana" }]}
        pendingGrantees={[{ name: "Gil Ortega", email: "gil@partnerco.example" }]}
        onAsk={() => {}}
        openAskNonce={1}
      />
    );
    // By a word of the display label, by the address's local part, by the
    // whole address — the same word rule the composer resolves names with.
    expect(typeName("Gil Ortega")).toBe(PENDING);
    expect(typeName("gil")).toBe(PENDING);
    expect(typeName("gil@partnerco.example")).toBe(PENDING);
    // Never the domain: that would match everyone invited from the company.
    expect(typeName("partnerco.example")).toBe(MISS);
    // Still a warning, never a refusal.
    expect(isDisabled(document.querySelector("[data-dm-signoff-send]")!)).toBe(false);
    // A name that matches nobody is still the plain miss.
    expect(typeName("Sam")).toBe(MISS);
  });

  it("never claims a pending grantee without the evidence (a non-owner passes none)", () => {
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        participants={[]}
        onAsk={() => {}}
        openAskNonce={1}
      />
    );
    expect(typeName("Gil")).toBe(MISS);
  });

  it("speaks for each half when a picked name-only row misses and the typed name is pending", () => {
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        // A marker-derived, id-less participant: checking it is a real miss.
        participants={[{ name: "Sam" }]}
        // The server labels an unbound row by its address.
        pendingGrantees={[{ name: "gil@partnerco.example", email: "gil@partnerco.example" }]}
        onAsk={() => {}}
        openAskNonce={1}
      />
    );
    fireEvent.click(screen.getByRole("checkbox"));
    expect(typeName("Gil")).toBe(`${MISS} ${PENDING}`);
  });
});

// ---------------------------------------------------------------------------
// Issue #471 D5: a name-only ask is re-sent to the account its name now
// resolves to in one click — by the asker or an editor, never on its own.
// ---------------------------------------------------------------------------

describe("SignoffAsks — one-click re-send (#471 D5)", () => {
  const DANA: CurrentPrincipal = {
    principalId: "p-dana",
    displayName: "Dana",
    email: null,
    principalKind: "user",
  };
  const RAJ: PrincipalRef = { name: "Raj Mehta", principalId: "user_01RAJ", principalKind: "user" };
  function nameOnlyAsk(over: { note?: string; dueDate?: string; requires?: Annotation["requires"] } = {}): Annotation {
    const m = requestMarker({
      id: "r-name",
      author: "Dana",
      assignedTo: { name: "Raj" },
      ...(over.note !== undefined ? { note: over.note } : {}),
    });
    if (over.requires !== undefined) m.requires = over.requires;
    if (over.dueDate !== undefined) {
      m.payload = { ...(m.payload as Record<string, unknown>), dueDate: over.dueDate };
    }
    return m;
  }
  function resendButton(card: HTMLElement): HTMLButtonElement | null {
    return card.querySelector("[data-dm-signoff-resend]");
  }

  it("offers the ASKER a re-send to the one person the name resolves to, carrying note and due date", () => {
    const onResend = vi.fn();
    render(
      <SignoffAsks
        openRequests={[nameOnlyAsk({ note: "Check §3.", dueDate: "2026-10-01" })]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[RAJ, { name: "Priya", principalId: "p-priya" }]}
        onResend={onResend}
      />
    );
    const card = onlyCard();
    const button = resendButton(card);
    expect(button?.textContent).toBe("Re-send to Raj Mehta");
    // The hint no longer sends the reader to do by hand what the button does.
    const hint = card.querySelector("[data-dm-signoff-ask-unlinked-hint]")?.textContent ?? "";
    expect(hint).toContain("isn't linked to an account");
    expect(hint).not.toContain("Ask again");
    // Nothing is sent until the click.
    expect(onResend).not.toHaveBeenCalled();
    fireEvent.click(button!);
    expect(onResend).toHaveBeenCalledWith({
      markerId: "r-name",
      requestee: RAJ,
      note: "Check §3.",
      dueDate: "2026-10-01",
    });
  });

  it("a re-send keeps the request's requirement: a human-required ask is re-sent human-required", () => {
    // The re-send cancels the original (supersedes). Dropping `requires` here
    // would lift the requirement without anyone choosing to.
    const onResend = vi.fn();
    render(
      <SignoffAsks
        openRequests={[nameOnlyAsk({ requires: "human" })]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[RAJ]}
        onResend={onResend}
      />
    );
    fireEvent.click(resendButton(onlyCard())!);
    expect(onResend).toHaveBeenCalledWith({ markerId: "r-name", requestee: RAJ, requires: "human" });
  });

  it("does not offer re-send to a now-suspended person", () => {
    const people = parseMentionables({ people: [{name:"Raj Mehta",principalId:"user_01RAJ",principalKind:"user",suspended:true,assignable:false}], groups:[], agents:[] })!.people;
    render(<SignoffAsks openRequests={[nameOnlyAsk()]} opState={{status:"idle"}} self={PRIYA} canEdit participants={people} onResend={vi.fn()} />);
    expect(resendButton(onlyCard())).toBeNull();
  });

  it("offers an EDITOR the re-send on someone else's ask", () => {
    render(
      <SignoffAsks
        openRequests={[nameOnlyAsk()]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canDecide={true}
        canEdit={true}
        participants={[RAJ]}
        onResend={() => {}}
      />
    );
    expect(resendButton(onlyCard())?.textContent).toBe("Re-send to Raj Mehta");
  });

  it("offers nothing to a viewer who holds no reassign right", () => {
    render(
      <SignoffAsks
        openRequests={[nameOnlyAsk()]}
        opState={{ status: "idle" }}
        self={PRIYA}
        // canDecide via some OTHER ask addressed to Priya is not the right to
        // cancel this one.
        canDecide={true}
        canEdit={false}
        participants={[RAJ]}
        onResend={() => {}}
      />
    );
    expect(resendButton(onlyCard())).toBeNull();
  });

  it("keeps today's hint when the name does not resolve to exactly one account", () => {
    const { rerender } = render(
      <SignoffAsks
        openRequests={[nameOnlyAsk()]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[
          { name: "Raj Mehta", principalId: "p-raj-1" },
          { name: "Raj Patel", principalId: "p-raj-2" },
        ]}
        onResend={() => {}}
      />
    );
    let card = onlyCard();
    expect(resendButton(card)).toBeNull();
    expect(card.querySelector("[data-dm-signoff-ask-unlinked-hint]")?.textContent).toContain(
      "Ask again and pick the person from the list"
    );
    // Matched, but only by an id-less row: nothing to address either.
    rerender(
      <SignoffAsks
        openRequests={[nameOnlyAsk()]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[{ name: "Raj Mehta" }]}
        onResend={() => {}}
      />
    );
    card = onlyCard();
    expect(resendButton(card)).toBeNull();
  });

  it("does not offer a second re-send once an open ask already names that account", () => {
    render(
      <SignoffAsks
        openRequests={[
          nameOnlyAsk(),
          requestMarker({ id: "r-id", author: "Dana", assignedTo: RAJ }),
        ]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[RAJ]}
        onResend={() => {}}
      />
    );
    expect(document.querySelector("[data-dm-signoff-resend]")).toBeNull();
  });

  it("a re-send's outcome never clears or reopens the viewer's unsent composition", () => {
    const props = {
      openRequests: [nameOnlyAsk()],
      opState: { status: "idle" } as const,
      self: DANA,
      canDecide: false,
      participants: [RAJ, { name: "Priya", principalId: "p-priya" }],
      onAsk: () => {},
      onResend: () => {},
      openAskNonce: 1,
    };
    const { rerender } = render(<SignoffAsks {...props} />);
    fireEvent.change(screen.getByLabelText("What should they look at?"), {
      target: { value: "Half-written" },
    });
    rerender(
      <SignoffAsks
        {...props}
        requestState={{ status: "succeeded", ws: "ws", path: "spec.md", versionId: "v-9", resend: true }}
      />
    );
    expect((screen.getByLabelText("What should they look at?") as HTMLInputElement).value).toBe(
      "Half-written"
    );
    expect(screen.getByText("Sign-off re-sent")).toBeTruthy();
  });

  it("releases a re-send whose save preflight fails and keeps an unrelated composition", async () => {
    const onResend = vi.fn().mockResolvedValueOnce({ ok: false });
    render(
      <SignoffAsks
        openRequests={[nameOnlyAsk({ note: "Original request" })]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[RAJ, { name: "Priya", principalId: "p-priya" }]}
        onAsk={() => {}}
        onResend={onResend}
        openAskNonce={1}
      />
    );
    fireEvent.change(screen.getByLabelText("What should they look at?"), {
      target: { value: "Half-written unrelated ask" },
    });
    const button = resendButton(onlyCard())!;
    fireEvent.click(button);
    expect(isDisabled(button)).toBe(true);
    await act(async () => { await Promise.resolve(); });
    expect(isDisabled(button)).toBe(false);
    expect(onlyCard().querySelector("[data-dm-signoff-resend-save-failed]")?.textContent).toContain(
      "couldn't save your changes"
    );
    expect((screen.getByLabelText("What should they look at?") as HTMLInputElement).value).toBe(
      "Half-written unrelated ask"
    );
    fireEvent.click(button);
    expect(onResend).toHaveBeenCalledTimes(2);
  });

  // Review fix 1: the ask's OWN addressee is in the real candidate list —
  // deriveParticipants lists every marker's assignedTo — as an id-less "Raj".
  // It must not win resolveTypedRef's exact-label tie-break.
  it("resolves past the ask's own id-less echo in candidates built the real way", () => {
    const ask = nameOnlyAsk();
    const participants = dedupePrincipalRefs([RAJ, ...deriveParticipants([ask], DANA)]);
    // The precondition this test exists for: the echo IS a candidate.
    expect(participants.some((p) => p.name === "Raj" && p.principalId === undefined)).toBe(true);
    render(
      <SignoffAsks
        openRequests={[ask]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={participants}
        onResend={() => {}}
      />
    );
    expect(resendButton(onlyCard())?.textContent).toBe("Re-send to Raj Mehta");
  });

  it("another id-less row answering to the name still counts as ambiguity", () => {
    render(
      <SignoffAsks
        openRequests={[nameOnlyAsk()]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[RAJ, { name: "Raj Patel" }]}
        onResend={() => {}}
      />
    );
    expect(resendButton(onlyCard())).toBeNull();
  });

  it("demands an exact full-name match while the roster is partial", () => {
    const { rerender } = render(
      <SignoffAsks
        openRequests={[nameOnlyAsk()]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[RAJ]}
        rosterPartial={true}
        onResend={() => {}}
      />
    );
    // "Raj" → the one "Raj Mehta" we can see is no proof on a partial list.
    expect(resendButton(onlyCard())).toBeNull();
    const fullName = requestMarker({ id: "r-name", author: "Dana", assignedTo: { name: "raj mehta" } });
    rerender(
      <SignoffAsks
        openRequests={[fullName]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[RAJ]}
        rosterPartial={true}
        onResend={() => {}}
      />
    );
    expect(resendButton(onlyCard())?.textContent).toBe("Re-send to Raj Mehta");
  });

  it("treats an open ask to the same full name under another id as already asked", () => {
    render(
      <SignoffAsks
        openRequests={[
          nameOnlyAsk(),
          // The same person by their principal row id, where the roster lists
          // them by WorkOS user id — the web cannot map one to the other.
          requestMarker({
            id: "r-id",
            author: "Dana",
            assignedTo: { name: "Raj Mehta", principalId: "01RAJROW" },
          }),
        ]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[RAJ]}
        onResend={() => {}}
      />
    );
    expect(document.querySelector("[data-dm-signoff-resend]")).toBeNull();
  });

  it("says the request goes out as you, and is described by its hint", () => {
    render(
      <SignoffAsks
        openRequests={[nameOnlyAsk()]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[RAJ]}
        onResend={() => {}}
      />
    );
    const card = onlyCard();
    const button = resendButton(card)!;
    expect(button.getAttribute("title")).toBe(
      "Sends a new sign-off request to Raj Mehta as you, and closes this one."
    );
    const hint = card.querySelector("[data-dm-signoff-ask-unlinked-hint]") as HTMLElement;
    expect(hint.id).not.toBe("");
    expect(button.getAttribute("aria-describedby")).toBe(hint.id);
  });

  it("stays disabled after a click until the refreshed markers arrive; a failure releases it", () => {
    const onResend = vi.fn();
    const props = {
      openRequests: [nameOnlyAsk()],
      opState: { status: "idle" } as const,
      self: DANA,
      canDecide: false,
      participants: [RAJ],
      onResend,
    };
    const { rerender } = render(<SignoffAsks {...props} />);
    fireEvent.click(resendButton(onlyCard())!);
    expect(onResend).toHaveBeenCalledTimes(1);
    // Succeeded, but the refreshed markers have not landed yet.
    rerender(
      <SignoffAsks
        {...props}
        requestState={{ status: "succeeded", ws: "ws", path: "spec.md", versionId: "v-9", resend: true }}
      />
    );
    const button = resendButton(onlyCard())!;
    expect(isDisabled(button)).toBe(true);
    fireEvent.click(button);
    expect(onResend).toHaveBeenCalledTimes(1);

    // A failed re-send on a fresh mount: the card is released for a retry.
    cleanup();
    const second = render(<SignoffAsks {...props} />);
    fireEvent.click(resendButton(onlyCard())!);
    second.rerender(
      <SignoffAsks
        {...props}
        requestState={{
          status: "failed",
          ws: "ws",
          path: "spec.md",
          failed: [RAJ],
          failure: { kind: "unreachable" },
          resend: true,
        }}
      />
    );
    expect(isDisabled(resendButton(onlyCard())!)).toBe(false);
  });

  it("says so when the new ask landed but the old one could not be closed", () => {
    render(
      <SignoffAsks
        openRequests={[nameOnlyAsk()]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        participants={[RAJ]}
        onResend={() => {}}
        requestState={{
          status: "succeeded",
          ws: "ws",
          path: "spec.md",
          versionId: "v-9",
          resend: true,
          cancelFailed: true,
          sentTo: "Raj Mehta",
        }}
      />
    );
    expect(document.querySelector("[data-dm-signoff-resend-cancel-failed]")?.textContent).toBe(
      "Sent to Raj Mehta, but the earlier name-only request couldn't be closed and is still open."
    );
    // Not dressed up as a clean success.
    expect(screen.queryByText("Sign-off re-sent")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Issue #445: a card that names the viewer but carries no decide control says
// WHY and WHAT TO DO — never blank. The remedy follows the door's own rule.
// ---------------------------------------------------------------------------

describe("SignoffAsks — why a named viewer cannot decide (#445)", () => {
  function blocked(card: HTMLElement): HTMLElement | null {
    return card.querySelector("[data-dm-signoff-ask-blocked]");
  }

  it("tells a name-matched viewer below edit to ask the sender for a by-identity re-send", () => {
    render(
      <SignoffAsks
        openRequests={[requestMarker({ id: "r-name", author: "Dana", assignedTo: { name: "Priya" } })]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canDecide={false}
        onDecide={() => {}}
      />
    );
    const card = onlyCard();
    expect(within(card).queryByRole("button", { name: /^Review/ })).toBeNull();
    const note = blocked(card);
    expect(note?.getAttribute("data-dm-signoff-ask-blocked")).toBe("name_only");
    expect(note?.textContent).toContain("typed name, not to your account");
    expect(note?.textContent).toContain("ask Dana to send it again and pick you from the list");
    // The remedy is a re-send, never an edit-access grant it does not need.
    expect(note?.textContent).not.toContain("edit access");
  });

  it("names the capability rung on a card addressed by id that the viewer cannot answer", () => {
    // Addressed to Priya by id, but the ask carries Priya's own creator stamp:
    // asking yourself admits nobody (#269).
    const own: Annotation = {
      ...requestMarker({ id: "r-own", author: "Priya", assignedTo: { name: "Priya", principalId: "p-priya" } }),
      principalId: "p-priya",
    };
    render(
      <SignoffAsks openRequests={[own]} opState={{ status: "idle" }} self={PRIYA} canDecide={false} onDecide={() => {}} />
    );
    const card = onlyCard();
    // Home's "Review…" lands on this card: it still says it is yours...
    expect(card.getAttribute("data-dm-signoff-ask-mine")).toBe("true");
    expect(within(card).queryByRole("button", { name: /^Review/ })).toBeNull();
    // ...and now says why there is no control, and what to do.
    const note = blocked(card);
    expect(note?.getAttribute("data-dm-signoff-ask-blocked")).toBe("own_ask");
    expect(note?.textContent).toContain("You sent this sign-off request yourself");
    expect(note?.textContent).toContain("edit access");
  });

  it("tells an auditor nothing a grant can do lifts it", () => {
    render(
      <SignoffAsks
        openRequests={[
          requestMarker({ id: "r-aud", author: "Dana", assignedTo: { name: "Priya", principalId: "p-priya" } }),
        ]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canDecide={false}
        roleAdmitted
        onDecide={() => {}}
      />
    );
    const note = blocked(onlyCard());
    expect(note?.getAttribute("data-dm-signoff-ask-blocked")).toBe("auditor");
    expect(note?.textContent).toContain("auditor role");
    expect(note?.textContent).toContain("no grant will");
  });

  it("says nothing on a card the viewer can answer, or one that names someone else", () => {
    render(
      <SignoffAsks
        openRequests={[
          requestMarker({ id: "r-a", author: "Dana", assignedTo: { name: "Priya", principalId: "p-priya" } }),
          requestMarker({ id: "r-b", author: "Dana", assignedTo: { name: "Raj", principalId: "p-raj" } }),
        ]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canDecide={true}
        onDecide={() => {}}
      />
    );
    expect(document.querySelectorAll("[data-dm-signoff-ask-blocked]")).toHaveLength(0);
  });

  it("says nothing on a card that names someone else when the viewer cannot decide", () => {
    render(
      <SignoffAsks
        openRequests={[requestMarker({ id: "r-b", author: "Dana", assignedTo: { name: "Raj", principalId: "p-raj" } })]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canDecide={false}
        onDecide={() => {}}
      />
    );
    expect(blocked(onlyCard())).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Issue #469: sign-off due dates (spec owner-review-loop-design §2–§3)
// ---------------------------------------------------------------------------

describe("SignoffAsks — due dates (#469)", () => {
  // Local noon on Wed 30 Sep 2026: "today" for every case below.
  const NOW = new Date(2026, 8, 30, 12, 0, 0).getTime();

  function withDue(id: string, dueDate: string | undefined, assignedTo: PrincipalRef): Annotation {
    const marker = requestMarker({ id, author: "Dana", assignedTo });
    return dueDate === undefined
      ? marker
      : { ...marker, payload: { ...(marker.payload as object), dueDate } };
  }

  it("sends the picked due day with the ask", () => {
    const onAsk = vi.fn();
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        self={PRIYA}
        participants={[{ name: "Dana", principalId: "p-dana" }]}
        onAsk={onAsk}
        openAskNonce={1}
        now={NOW}
      />
    );
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByLabelText("Due by (optional)"), { target: { value: "2026-10-01" } });
    fireEvent.click(screen.getByText("Send request"));
    expect(onAsk).toHaveBeenCalledWith({
      requestees: [{ name: "Dana", principalId: "p-dana" }],
      dueDate: "2026-10-01",
    });
  });

  it("prints Due / Due today / Overdue on the card, and none for an undated ask", () => {
    render(
      <SignoffAsks
        openRequests={[
          withDue("r-none", undefined, { name: "Sam", principalId: "p-sam" }),
          withDue("r-up", "2026-10-01", { name: "Sam", principalId: "p-sam" }),
          withDue("r-today", "2026-09-30", { name: "Sam", principalId: "p-sam" }),
          withDue("r-late", "2026-09-24", { name: "Sam", principalId: "p-sam" }),
          // Hand-edited junk never reaches the screen as "Due Invalid Date".
          withDue("r-junk", "next week", { name: "Sam", principalId: "p-sam" }),
        ]}
        opState={{ status: "idle" }}
        self={PRIYA}
        now={NOW}
      />
    );
    const lines = [...document.querySelectorAll("[data-dm-signoff-request-due]")].map((el) => [
      el.getAttribute("data-dm-signoff-request-due"),
      el.textContent,
    ]);
    // Sorted: dated asks first by due day (overdue leads), undated after.
    expect(lines).toEqual([
      ["overdue", "Overdue · was due Thu, Sep 24"],
      ["due-today", "Due today · Wed, Sep 30"],
      ["upcoming", "Due Thu, Oct 1"],
    ]);
    expect(cards()).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------
// #741: the ask card's popover offers "See changes since vN" too.
// ---------------------------------------------------------------------------

describe("SignoffAsks — See changes since vN (#741)", () => {
  const MINE = [
    requestMarker({
      id: "r-mine",
      author: "Dana",
      assignedTo: { name: "Priya", principalId: "p-priya" },
    }),
  ];
  const TARGET = {
    versionId: "v1",
    decision: "approved" as const,
    sinceOrdinal: 10,
    markerId: "a-mine",
    decidedAt: "2026-08-14T10:00:00.000Z",
  };
  function loaders() {
    return {
      loadVersionContent: vi.fn(async () => ({ status: "ok" as const, value: "Old text.\n" })),
      loadCurrentRead: vi.fn(async () => ({
        status: "ok" as const,
        value: { content: "New text.\n", versionId: "v14", contentHash: CURRENT },
      })),
    };
  }
  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("an asked card's popover offers See changes when the seeChangesTarget prop is given, and not otherwise", () => {
    const l = loaders();
    render(
      <SignoffAsks
        openRequests={MINE}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
        seeChangesTarget={TARGET}
        loadVersionContent={l.loadVersionContent}
        loadCurrentRead={l.loadCurrentRead}
      />
    );
    fireEvent.click(within(onlyCard()).getByRole("button", { name: "Review…" }));
    expect(onlyCard().querySelector("[data-dm-review-see-changes]")?.textContent).toBe(
      "See changes since v10"
    );
    cleanup();
    render(
      <SignoffAsks
        openRequests={MINE}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
        seeChangesTarget={null}
        loadVersionContent={l.loadVersionContent}
        loadCurrentRead={l.loadCurrentRead}
      />
    );
    fireEvent.click(within(onlyCard()).getByRole("button", { name: "Review…" }));
    expect(onlyCard().querySelector("[data-dm-review-popover]")).not.toBeNull();
    expect(onlyCard().querySelector("[data-dm-review-see-changes]")).toBeNull();
  });

  it("Close returns to the card's popover with its note intact", async () => {
    const l = loaders();
    render(
      <SignoffAsks
        openRequests={MINE}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={() => {}}
        seeChangesTarget={TARGET}
        loadVersionContent={l.loadVersionContent}
        loadCurrentRead={l.loadCurrentRead}
      />
    );
    fireEvent.click(within(onlyCard()).getByRole("button", { name: "Review…" }));
    fireEvent.change(onlyCard().querySelector("[data-dm-approval-note-input]")!, {
      target: { value: "Checking." },
    });
    fireEvent.click(onlyCard().querySelector("[data-dm-review-see-changes]")!);
    await flush();
    expect(l.loadVersionContent).toHaveBeenCalledWith("v1");
    const dlg = document.querySelector("[data-dm-version-compare]");
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent).toContain("Changes since your approval of v10");
    expect(onlyCard().querySelector("[data-dm-review-popover]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(document.querySelector("[data-dm-version-compare]")).toBeNull();
    const pop = onlyCard().querySelector("[data-dm-review-popover]");
    expect(pop).not.toBeNull();
    expect(
      (onlyCard().querySelector("[data-dm-approval-note-input]") as HTMLTextAreaElement).value
    ).toBe("Checking.");
  });

  it("Approve after the card's compare sends the frozen pin", async () => {
    const l = loaders();
    const onDecide = vi.fn();
    render(
      <SignoffAsks
        openRequests={MINE}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={onDecide}
        seeChangesTarget={TARGET}
        loadVersionContent={l.loadVersionContent}
        loadCurrentRead={l.loadCurrentRead}
      />
    );
    fireEvent.click(within(onlyCard()).getByRole("button", { name: "Review…" }));
    fireEvent.click(onlyCard().querySelector("[data-dm-review-see-changes]")!);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(onlyCard().querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([
      ["approved", undefined, { versionId: "v14", contentHash: CURRENT }],
    ]);
  });
  it("a pinned card decision that never submits drops the pin (#741 round 1)", async () => {
    const l = loaders();
    // The host's flush refused: no store outcome will ever arrive.
    const onDecide = vi.fn(async (): Promise<boolean> => false);
    render(
      <SignoffAsks
        openRequests={MINE}
        opState={{ status: "idle" }}
        self={PRIYA}
        onDecide={onDecide}
        seeChangesTarget={TARGET}
        loadVersionContent={l.loadVersionContent}
        loadCurrentRead={l.loadCurrentRead}
      />
    );
    fireEvent.click(within(onlyCard()).getByRole("button", { name: "Review…" }));
    fireEvent.click(onlyCard().querySelector("[data-dm-review-see-changes]")!);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(onlyCard().querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([
      ["approved", undefined, { versionId: "v14", contentHash: CURRENT }],
    ]);
    await flush();
    // A later decision made WITHOUT the compare must not inherit the old pin.
    onDecide.mockClear();
    fireEvent.click(within(onlyCard()).getByRole("button", { name: "Review…" }));
    fireEvent.click(onlyCard().querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([["approved"]]);
  });
  it("a refused pinned decision on the card keeps the pin for the retry", async () => {
    const l = loaders();
    const onDecide = vi.fn();
    const props = {
      openRequests: MINE,
      self: PRIYA,
      onDecide,
      seeChangesTarget: TARGET,
      loadVersionContent: l.loadVersionContent,
      loadCurrentRead: l.loadCurrentRead,
    };
    const { rerender } = render(<SignoffAsks {...props} opState={{ status: "idle" }} />);
    fireEvent.click(within(onlyCard()).getByRole("button", { name: "Review…" }));
    fireEvent.change(onlyCard().querySelector("[data-dm-approval-note-input]")!, {
      target: { value: "Fine by me." },
    });
    fireEvent.click(onlyCard().querySelector("[data-dm-review-see-changes]")!);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(onlyCard().querySelector("[data-dm-approval-confirm-button]")!);
    const pin = { versionId: "v14", contentHash: CURRENT };
    expect(onDecide.mock.calls).toEqual([["approved", "Fine by me.", pin]]);
    rerender(
      <SignoffAsks {...props} opState={{ status: "posting", ws: "w", path: "p", decision: "approved" }} />
    );
    rerender(
      <SignoffAsks {...props} opState={{ status: "content-changed", ws: "w", path: "p", decision: "approved" }} />
    );
    // The note brought the card's popover back; the retry carries the pin.
    onDecide.mockClear();
    fireEvent.click(onlyCard().querySelector("[data-dm-approval-confirm-button]")!);
    expect(onDecide.mock.calls).toEqual([["approved", "Fine by me.", pin]]);
  });
});

 describe("suspended sign-off candidates", () => {
  it("keeps suspended people visible but refuses checkbox and typed-name selection", () => {
    const people = parseMentionables({ people: [{ name: "Dana", principalId: "p-dana", principalKind: "user", suspended: true, assignable: false }], groups: [], agents: [] })!.people;
    const onAsk = vi.fn();
    render(<SignoffAsks openRequests={[]} opState={{ status: "idle" }} participants={people} onAsk={onAsk} openAskNonce={1} />);
    expect(screen.getByText("Suspended")).toBeTruthy();
    expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Someone else's name" }), { target: { value: "Dana" } });
    const send = screen.getByRole("button", { name: /Send request/i }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(onAsk).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Issue #944 D4: Cancel request — the exit for an ask nobody can answer.
// Offered to whoever holds the close right (the asker, or `canEdit`, which
// includes the owner); never to the addressee or a non-party commenter.
// ---------------------------------------------------------------------------

describe("SignoffAsks — Cancel request (#944 D4)", () => {
  const OWNER: CurrentPrincipal = {
    principalId: "user_01SASHA",
    displayName: "Sasha Harper",
    email: null,
    principalKind: "user",
  };
  const DANA: CurrentPrincipal = {
    principalId: "p-dana",
    displayName: "Dana",
    email: null,
    principalKind: "user",
  };
  const RAJ_SELF: CurrentPrincipal = {
    principalId: "user_01RAJ",
    displayName: "Raj Mehta",
    email: null,
    principalKind: "user",
  };
  // The incident's shape: addressed by a device-local id the host knows no
  // account for. `requestMarker` stamps Dana as the asker.
  const LOCAL = "01KW7KVRYTQ25S1H85D3SBV4HQ";
  const deadAsk = (): Annotation =>
    requestMarker({ id: "r-dead", author: "Dana", assignedTo: { name: "Sasha Harper", principalId: LOCAL } });
  const rajAsk = (): Annotation =>
    requestMarker({ id: "r-raj", author: "Dana", assignedTo: { name: "Raj Mehta", principalId: "user_01RAJ" } });
  const cancelButton = (card: HTMLElement): HTMLButtonElement | null =>
    card.querySelector("[data-dm-signoff-cancel]");

  it("is offered to the owner on an ask addressed to an off-roster id", () => {
    render(
      <SignoffAsks
        openRequests={[deadAsk()]}
        opState={{ status: "idle" }}
        self={OWNER}
        canDecide={true}
        canEdit={true}
        onCancel={() => {}}
      />
    );
    const card = onlyCard();
    // Not theirs to answer — the id is not one the host knows them by.
    expect(card.getAttribute("data-dm-signoff-ask-mine")).toBe("false");
    expect(card.querySelector("[data-dm-signoff-review-button]")).toBeNull();
    expect(cancelButton(card)?.textContent).toBe("Cancel request");
  });

  it("is offered to an edit grantee on someone else's ask", () => {
    render(
      <SignoffAsks
        openRequests={[rajAsk()]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canDecide={true}
        canEdit={true}
        onCancel={() => {}}
      />
    );
    expect(cancelButton(onlyCard())).not.toBeNull();
  });

  it("is offered to the asker, whatever their level", () => {
    render(
      <SignoffAsks
        openRequests={[rajAsk()]}
        opState={{ status: "idle" }}
        self={DANA}
        canDecide={false}
        canEdit={false}
        onCancel={() => {}}
      />
    );
    expect(cancelButton(onlyCard())).not.toBeNull();
  });

  it("is NOT offered to a comment-level viewer who is neither asker nor addressee", () => {
    render(
      <SignoffAsks
        openRequests={[rajAsk()]}
        opState={{ status: "idle" }}
        self={PRIYA}
        // canDecide via some OTHER ask is not the close right on this one.
        canDecide={true}
        canEdit={false}
        onCancel={() => {}}
      />
    );
    expect(cancelButton(onlyCard())).toBeNull();
  });

  it("is NOT offered to the addressee — they answer, they don't cancel — even with edit", () => {
    render(
      <SignoffAsks
        openRequests={[rajAsk()]}
        opState={{ status: "idle" }}
        self={RAJ_SELF}
        canDecide={true}
        canEdit={true}
        onDecide={() => {}}
        onCancel={() => {}}
      />
    );
    const card = onlyCard();
    expect(card.getAttribute("data-dm-signoff-ask-mine")).toBe("true");
    expect(cancelButton(card)).toBeNull();
  });

  it("is absent without the host's onCancel", () => {
    render(
      <SignoffAsks openRequests={[deadAsk()]} opState={{ status: "idle" }} self={OWNER} canEdit={true} />
    );
    expect(cancelButton(onlyCard())).toBeNull();
  });

  it("asks once inline; Keep it backs out, and confirming PATCHes a bare close", async () => {
    // The card wired to the REAL store, so what is asserted is the wire.
    const calls: { url: string; method: string | undefined; body: unknown }[] = [];
    const store = createSignoffRequestOpStore({
      request: async (url, init) => {
        calls.push({ url, method: init?.method, body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ versionId: "v-2" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const onCancel = vi.fn(({ markerId }: { markerId: string }) =>
      store.cancel({ ws: "ws", path: "spec.md", baseVersionId: "v-1", markerId })
    );
    render(
      <SignoffAsks
        openRequests={[deadAsk()]}
        opState={{ status: "idle" }}
        self={OWNER}
        canEdit={true}
        onCancel={onCancel}
      />
    );
    fireEvent.click(cancelButton(onlyCard())!);
    const confirm = onlyCard().querySelector("[data-dm-signoff-cancel-confirm]") as HTMLElement;
    expect(confirm.textContent).toContain("Cancel this sign-off request? Nobody is notified.");
    expect(onCancel).not.toHaveBeenCalled();

    fireEvent.click(confirm.querySelector("[data-dm-signoff-cancel-keep]")!);
    expect(onlyCard().querySelector("[data-dm-signoff-cancel-confirm]")).toBeNull();
    expect(onCancel).not.toHaveBeenCalled();

    fireEvent.click(cancelButton(onlyCard())!);
    await act(async () => {
      fireEvent.click(onlyCard().querySelector("[data-dm-signoff-cancel-yes]")!);
    });
    expect(onCancel).toHaveBeenCalledWith({ markerId: "r-dead" });
    expect(calls).toEqual([
      {
        url: markerPatchPath("ws", "spec.md", "r-dead"),
        method: "PATCH",
        body: { baseVersionId: "v-1", status: "resolved" },
      },
    ]);
  });

  it("removes nothing optimistically: the card stays (disabled) until the refreshed markers drop it", () => {
    const props = {
      opState: { status: "idle" } as const,
      self: OWNER,
      canEdit: true,
      onCancel: vi.fn(),
    };
    const { rerender } = render(<SignoffAsks {...props} openRequests={[deadAsk()]} />);
    fireEvent.click(cancelButton(onlyCard())!);
    fireEvent.click(onlyCard().querySelector("[data-dm-signoff-cancel-yes]")!);
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    rerender(
      <SignoffAsks
        {...props}
        openRequests={[deadAsk()]}
        requestState={{ status: "succeeded", ws: "ws", path: "spec.md", versionId: "v-2", cancels: "r-dead" }}
      />
    );
    expect(isDisabled(cancelButton(onlyCard())!)).toBe(true);
    // Not an ask's success: no "Sign-off requested".
    expect(screen.queryByText("Sign-off requested")).toBeNull();
    // The refreshed markers no longer hold it open.
    rerender(
      <SignoffAsks
        {...props}
        openRequests={[]}
        requestState={{ status: "succeeded", ws: "ws", path: "spec.md", versionId: "v-2", cancels: "r-dead" }}
      />
    );
    expect(cards()).toHaveLength(0);
    expect(document.querySelector("[data-dm-signoff-asks]")).toBeNull();
  });

  it("a refusal keeps the card, says why in the shared wording, and releases the button", () => {
    const props = {
      openRequests: [deadAsk()],
      opState: { status: "idle" } as const,
      self: DANA,
      canEdit: false,
      onCancel: vi.fn(),
    };
    const { rerender } = render(<SignoffAsks {...props} />);
    fireEvent.click(cancelButton(onlyCard())!);
    fireEvent.click(onlyCard().querySelector("[data-dm-signoff-cancel-yes]")!);
    expect(isDisabled(cancelButton(onlyCard())!)).toBe(true);
    const policy = classifyError("forbidden");
    rerender(
      <SignoffAsks
        {...props}
        requestState={{
          status: "failed",
          ws: "ws",
          path: "spec.md",
          failed: [],
          failure: {
            kind: "envelope",
            envelope: {
              code: "forbidden",
              action: policy.action,
              message: "nope",
              retryable: policy.retryable,
              reason: "not_addressee",
            },
          },
          cancels: "r-dead",
        }}
      />
    );
    const card = onlyCard();
    expect(card.querySelector("[data-dm-signoff-cancel-failed]")?.textContent).toBe(
      "Only the person who asked, or someone with edit access, can cancel this sign-off request, so it is still open."
    );
    expect(isDisabled(cancelButton(card)!)).toBe(false);
    // The ask-failure alert is the composer's; a cancel never wears it.
    expect(document.querySelector("[data-dm-signoff-request-failed]")).toBeNull();
  });

  it("a cancel's outcome never clears or reopens the viewer's unsent composition", () => {
    const props = {
      openRequests: [deadAsk()],
      opState: { status: "idle" } as const,
      self: OWNER,
      canEdit: true,
      participants: [{ name: "Priya", principalId: "p-priya" }],
      onAsk: () => {},
      onCancel: () => {},
      openAskNonce: 1,
    };
    const { rerender } = render(<SignoffAsks {...props} />);
    fireEvent.change(screen.getByLabelText("What should they look at?"), {
      target: { value: "Half-written" },
    });
    rerender(
      <SignoffAsks
        {...props}
        requestState={{ status: "succeeded", ws: "ws", path: "spec.md", versionId: "v-2", cancels: "r-dead" }}
      />
    );
    expect((screen.getByLabelText("What should they look at?") as HTMLInputElement).value).toBe(
      "Half-written"
    );
    expect(screen.getByText("Sign-off request cancelled")).toBeTruthy();
  });

  it("releases a cancel whose save preflight fails and keeps an unrelated composition", async () => {
    const onCancel = vi.fn().mockResolvedValueOnce({ ok: false });
    render(
      <SignoffAsks
        openRequests={[deadAsk()]}
        opState={{ status: "idle" }}
        self={OWNER}
        canEdit={true}
        participants={[{ name: "Priya", principalId: "p-priya" }]}
        onAsk={() => {}}
        onCancel={onCancel}
        openAskNonce={1}
      />
    );
    fireEvent.change(screen.getByLabelText("What should they look at?"), {
      target: { value: "Half-written unrelated ask" },
    });
    fireEvent.click(cancelButton(onlyCard())!);
    fireEvent.click(onlyCard().querySelector("[data-dm-signoff-cancel-yes]")!);
    await act(async () => { await Promise.resolve(); });
    const button = cancelButton(onlyCard())!;
    expect(isDisabled(button)).toBe(false);
    expect(onlyCard().querySelector("[data-dm-signoff-cancel-save-failed]")?.textContent).toContain(
      "couldn't save your changes"
    );
    expect((screen.getByLabelText("What should they look at?") as HTMLInputElement).value).toBe(
      "Half-written unrelated ask"
    );
    fireEvent.click(button);
    fireEvent.click(onlyCard().querySelector("[data-dm-signoff-cancel-yes]")!);
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it("shows the latest failed save instead of a previous Cancel mutation failure", async () => {
    const onCancel = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false });
    const props = {
      openRequests: [deadAsk()],
      opState: { status: "idle" } as const,
      self: OWNER,
      canEdit: true,
      onCancel,
    };
    const { rerender } = render(<SignoffAsks {...props} />);
    fireEvent.click(cancelButton(onlyCard())!);
    fireEvent.click(onlyCard().querySelector("[data-dm-signoff-cancel-yes]")!);
    await act(async () => { await Promise.resolve(); });
    rerender(<SignoffAsks {...props} requestState={{
      status: "failed", ws: "ws", path: "spec.md", failed: [],
      failure: { kind: "unreachable" }, cancels: "r-dead",
    }} />);
    expect(onlyCard().querySelector("[data-dm-signoff-cancel-failed]")).not.toBeNull();
    expect(isDisabled(cancelButton(onlyCard())!)).toBe(false);

    // The retry's failed flush does not change the operation store, so that
    // prior mutation failure still exists when the newer preflight settles.
    fireEvent.click(cancelButton(onlyCard())!);
    fireEvent.click(onlyCard().querySelector("[data-dm-signoff-cancel-yes]")!);
    await act(async () => { await Promise.resolve(); });
    expect(onlyCard().querySelector("[data-dm-signoff-cancel-save-failed]")?.textContent).toContain(
      "couldn't save your changes"
    );
    expect(onlyCard().querySelector("[data-dm-signoff-cancel-failed]")).toBeNull();
    expect(isDisabled(cancelButton(onlyCard())!)).toBe(false);
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Issue #944 D5: "(unknown account)" — only on the host's own evidence (a
// reviewer row with `accountKnown: false`), and Re-send on the #471 D5 rules.
// ---------------------------------------------------------------------------

describe("SignoffAsks — an addressee the host knows no account for (#944 D5)", () => {
  const OWNER: CurrentPrincipal = {
    principalId: "user_01SASHA",
    displayName: "Sasha Harper",
    email: null,
    principalKind: "user",
  };
  const LOCAL = "01KW7KVRYTQ25S1H85D3SBV4HQ";
  const deadAsk = (name = "Sasha Harper"): Annotation =>
    requestMarker({ id: "r-dead", author: "Dana", assignedTo: { name, principalId: LOCAL } });
  const verb = (card: HTMLElement): HTMLElement =>
    card.querySelector("[data-dm-signoff-ask-verb]") as HTMLElement;
  const resendButton = (card: HTMLElement): HTMLButtonElement | null =>
    card.querySelector("[data-dm-signoff-resend]");

  it("labels the addressee (unknown account), with the explaining tooltip, on evidence", () => {
    render(
      <SignoffAsks
        openRequests={[deadAsk()]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canEdit={true}
        unknownAccountIds={new Set([LOCAL])}
      />
    );
    const v = verb(onlyCard());
    expect(v.textContent).toBe("asked Sasha Harper (unknown account) to sign off");
    expect(v.getAttribute("title")).toBe(
      "This request names an account this workspace doesn't know, so nobody can answer it. Cancel it, or re-send it to the right person."
    );
    expect(v.hasAttribute("data-dm-signoff-ask-unknown-account")).toBe(true);
  });

  it("without the evidence (a non-owner, no rollup) the card reads exactly as before", () => {
    render(
      <SignoffAsks openRequests={[deadAsk()]} opState={{ status: "idle" }} self={PRIYA} canEdit={true} />
    );
    const v = verb(onlyCard());
    expect(v.textContent).toBe("asked Sasha Harper to sign off");
    expect(v.getAttribute("title")).toBe("asked Sasha Harper to sign off");
    expect(v.hasAttribute("data-dm-signoff-ask-unknown-account")).toBe(false);
  });

  it("never labels a known principal — one reached by role with no grant has no accountKnown:false row", () => {
    render(
      <SignoffAsks
        openRequests={[
          requestMarker({ id: "r-raj", author: "Dana", assignedTo: { name: "Raj Mehta", principalId: "user_01RAJ" } }),
        ]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canEdit={true}
        unknownAccountIds={new Set([LOCAL])}
      />
    );
    expect(verb(onlyCard()).textContent).toBe("asked Raj Mehta to sign off");
  });

  it("never labels the viewer's own card", () => {
    render(
      <SignoffAsks
        openRequests={[
          requestMarker({ id: "r-me", author: "Dana", assignedTo: { name: "Sasha Harper", principalId: OWNER.principalId } }),
        ]}
        opState={{ status: "idle" }}
        self={OWNER}
        canDecide={true}
        onDecide={() => {}}
        // Even a (wrong) claim about the viewer's own id cannot label "you".
        unknownAccountIds={new Set([OWNER.principalId])}
      />
    );
    expect(verb(onlyCard()).textContent).toBe("asked you to sign off");
  });

  it("offers Re-send to the one OTHER account the name resolves to — past the dead id's own echo", () => {
    const REAL: PrincipalRef = { name: "Sasha Harper", principalId: "user_01SASHA", principalKind: "user" };
    const ask = deadAsk();
    // Built the real way: deriveParticipants echoes the ask's own addressee,
    // dead id and all — it must not be "re-sent" to itself.
    const participants = dedupePrincipalRefs([REAL, ...deriveParticipants([ask], PRIYA)]);
    expect(participants.some((p) => p.principalId === LOCAL)).toBe(true);
    const onResend = vi.fn();
    render(
      <SignoffAsks
        openRequests={[ask]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canEdit={true}
        participants={participants}
        unknownAccountIds={new Set([LOCAL])}
        onResend={onResend}
      />
    );
    const button = resendButton(onlyCard())!;
    expect(button.textContent).toBe("Re-send to Sasha Harper");
    fireEvent.click(button);
    expect(onResend).toHaveBeenCalledWith({ markerId: "r-dead", requestee: REAL });
  });

  it("an id-addressed ask without the evidence is never re-sent", () => {
    render(
      <SignoffAsks
        openRequests={[deadAsk()]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canEdit={true}
        participants={[{ name: "Sasha Harper", principalId: "user_01SASHA" }]}
        onResend={() => {}}
      />
    );
    expect(resendButton(onlyCard())).toBeNull();
  });

  it("never re-sends to the viewer — the incident: the owner gets Cancel alone", () => {
    render(
      <SignoffAsks
        openRequests={[deadAsk()]}
        opState={{ status: "idle" }}
        self={OWNER}
        canDecide={true}
        canEdit={true}
        participants={[{ name: "Sasha Harper", principalId: OWNER.principalId }]}
        unknownAccountIds={new Set([LOCAL])}
        onResend={() => {}}
        onCancel={() => {}}
      />
    );
    const card = onlyCard();
    expect(resendButton(card)).toBeNull();
    expect(card.querySelector("[data-dm-signoff-cancel]")).not.toBeNull();
    expect(verb(card).textContent).toBe("asked Sasha Harper (unknown account) to sign off");
  });

  it("keeps the partial-roster exact-name rule and the already-asked guard", () => {
    const REAL: PrincipalRef = { name: "Sasha Harper", principalId: "user_01SASHA" };
    const { rerender } = render(
      <SignoffAsks
        openRequests={[deadAsk("Sasha")]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canEdit={true}
        participants={[REAL]}
        rosterPartial={true}
        unknownAccountIds={new Set([LOCAL])}
        onResend={() => {}}
      />
    );
    // "Sasha" → the one "Sasha Harper" we can see is no proof on a partial list.
    expect(resendButton(onlyCard())).toBeNull();
    rerender(
      <SignoffAsks
        openRequests={[deadAsk(), requestMarker({ id: "r-real", author: "Dana", assignedTo: REAL })]}
        opState={{ status: "idle" }}
        self={PRIYA}
        canEdit={true}
        participants={[REAL]}
        unknownAccountIds={new Set([LOCAL])}
        onResend={() => {}}
      />
    );
    expect(document.querySelector("[data-dm-signoff-resend]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// OSS: no guest links and no email. A gl_-shaped id is an ordinary candidate,
// and a typed note or due day adds no email line.
// ---------------------------------------------------------------------------

describe("SignoffAsks — no guest-link or email copy", () => {
  const OWNER: CurrentPrincipal = {
    principalId: "p-dana",
    displayName: "Dana",
    email: null,
    principalKind: "user",
  };

  it("a gl_ candidate gets no guest-link chip or hint, and a note adds no email line", () => {
    const onAsk = vi.fn();
    const link: PrincipalRef = { name: "Elena (Northwind)", principalId: "gl_01JGUESTLINKSUGGESTWHOLE01" };
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        self={OWNER}
        participants={[{ name: "Raj", principalId: "p-raj" }, link]}
        onAsk={onAsk}
        openAskNonce={1}
      />
    );
    const row = screen.getByText("Elena (Northwind)").closest("label")!;
    expect(row.querySelector("[data-dm-signoff-candidate-guest]")).toBeNull();
    fireEvent.click(within(row).getByRole("checkbox"));
    expect(document.querySelector("[data-dm-signoff-ask-guest-hint]")).toBeNull();
    fireEvent.change(screen.getByLabelText("What should they look at?"), { target: { value: "Section 2" } });
    expect(document.querySelector("[data-dm-ask-email-disclosure]")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(/email|guest link/i);
    fireEvent.click(screen.getByText("Send request"));
    expect(onAsk).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Issue #1484: an owner approves her own document through the same ask. The
// picker lists the asker first, as "Me", for a viewer whose grant approves.
// ---------------------------------------------------------------------------

describe("SignoffAsks — asking yourself (#1484)", () => {
  const MARISOL: CurrentPrincipal = {
    principalId: "user_01MARISOL",
    displayName: "Marisol Vega",
    email: null,
    principalKind: "user",
    // The cloud host: the roster addresses her by the principal ROW id.
    aliases: ["p-marisol-row"],
  };
  const people: PrincipalRef[] = [
    { name: "Dana", principalId: "p-dana" },
    { name: "Marisol Vega", principalId: "p-marisol-row", principalKind: "user" },
  ];
  const selfIds = new Set([MARISOL.principalId, ...(MARISOL.aliases ?? [])]);
  /** Each tickable row's name span (its kind badge aside), in order. */
  const pickerRows = (): string[] =>
    [...document.querySelectorAll("[data-dm-signoff-picker] label")]
      .filter((l) => l.querySelector('input[type="checkbox"]') !== null)
      .map((l) => l.querySelector("input + span")?.textContent ?? "");

  it("lists the asker first, labelled Me with her name beside it", () => {
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        self={MARISOL}
        selfCanApprove
        participants={people}
        onAsk={() => {}}
        openAskNonce={1}
      />
    );
    const rows = pickerRows();
    expect(rows[0]).toBe("Me (Marisol Vega)");
    expect(rows.filter((r) => r.includes("Marisol"))).toHaveLength(1);
    expect(rows[1]).toBe("Dana");
    // Findable by name, for a screen reader as for the eye.
    expect(screen.getByRole("checkbox", { name: /Marisol Vega/ })).toBeTruthy();
  });

  it("picking Me sends a request addressed to her own principal id", () => {
    const onAsk = vi.fn();
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        self={MARISOL}
        selfCanApprove
        participants={people}
        onAsk={onAsk}
        openAskNonce={1}
      />
    );
    fireEvent.click(screen.getByRole("checkbox", { name: /^Me/ }));
    fireEvent.click(screen.getByText("Send request"));
    expect(onAsk).toHaveBeenCalledTimes(1);
    const { requestees } = onAsk.mock.calls[0]![0] as { requestees: PrincipalRef[] };
    expect(requestees).toHaveLength(1);
    expect(requestees[0]!.name).toBe("Marisol Vega");
    expect(selfIds.has(requestees[0]!.principalId ?? "")).toBe(true);
  });

  it("is listed from her identity when the roster does not carry her", () => {
    const onAsk = vi.fn();
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        self={MARISOL}
        selfCanApprove
        participants={[{ name: "Dana", principalId: "p-dana" }]}
        onAsk={onAsk}
        openAskNonce={1}
      />
    );
    expect(pickerRows()[0]).toBe("Me (Marisol Vega)");
    fireEvent.click(screen.getByRole("checkbox", { name: /^Me/ }));
    fireEvent.click(screen.getByText("Send request"));
    const { requestees } = onAsk.mock.calls[0]![0] as { requestees: PrincipalRef[] };
    expect(requestees[0]!.principalId).toBe("user_01MARISOL");
  });

  it("typing her own name resolves to her account, not a name-only ref", () => {
    const onAsk = vi.fn();
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        self={MARISOL}
        selfCanApprove
        participants={people}
        onAsk={onAsk}
        openAskNonce={1}
      />
    );
    fireEvent.change(screen.getByLabelText("Someone else's name"), {
      target: { value: "Marisol Vega" },
    });
    // Resolved, so no "doesn't match anyone" warning.
    expect(screen.queryByText(/doesn't match anyone/)).toBeNull();
    // Ticking Me as well is still ONE request, not two.
    fireEvent.click(screen.getByRole("checkbox", { name: /^Me/ }));
    fireEvent.click(screen.getByText("Send request"));
    const { requestees } = onAsk.mock.calls[0]![0] as { requestees: PrincipalRef[] };
    expect(requestees).toHaveLength(1);
    expect(selfIds.has(requestees[0]!.principalId ?? "")).toBe(true);
  });

  describe("a typed first name she shares with one colleague", () => {
    const DANA_LEE: CurrentPrincipal = {
      principalId: "p-dana-lee",
      displayName: "Dana Lee",
      email: null,
      principalKind: "user",
    };
    const danas: PrincipalRef[] = [
      { name: "Dana Lee", principalId: "p-dana-lee", principalKind: "user" },
      { name: "Dana Park", principalId: "p-dana-park", principalKind: "user" },
    ];
    function sendTyped(typed: string, selfCanApprove: boolean): PrincipalRef[] {
      const onAsk = vi.fn();
      render(
        <SignoffAsks
          openRequests={[]}
          opState={{ status: "idle" }}
          self={DANA_LEE}
          selfCanApprove={selfCanApprove}
          participants={danas}
          onAsk={onAsk}
          openAskNonce={1}
        />
      );
      fireEvent.change(screen.getByLabelText("Someone else's name"), { target: { value: typed } });
      fireEvent.click(screen.getByText("Send request"));
      return (onAsk.mock.calls[0]![0] as { requestees: PrincipalRef[] }).requestees;
    }

    it("resolves to the colleague, id and all, as it does without Me", () => {
      const requestees = sendTyped("Dana", true);
      expect(requestees).toHaveLength(1);
      expect(requestees[0]!.name).toBe("Dana Park");
      expect(requestees[0]!.principalId).toBe("p-dana-park");
    });

    it("says nothing about matching too many people", () => {
      render(
        <SignoffAsks
          openRequests={[]}
          opState={{ status: "idle" }}
          self={DANA_LEE}
          selfCanApprove
          participants={danas}
          onAsk={() => {}}
          openAskNonce={1}
        />
      );
      fireEvent.change(screen.getByLabelText("Someone else's name"), { target: { value: "Dana" } });
      expect(document.querySelector('[role="status"]')?.textContent ?? "").not.toMatch(
        /more than one|too many|doesn't match/
      );
    });

    it("matches the selfCanApprove=false result", () => {
      const requestees = sendTyped("Dana", false);
      expect(requestees[0]!.principalId).toBe("p-dana-park");
    });

    it("her whole name, in any case, still picks Me", () => {
      const requestees = sendTyped("dana lee", true);
      expect(requestees).toHaveLength(1);
      expect(requestees[0]!.principalId).toBe("p-dana-lee");
    });
  });

  it("is not listed for a viewer whose grant cannot approve", () => {
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        self={MARISOL}
        selfCanApprove={false}
        participants={people}
        onAsk={() => {}}
        openAskNonce={1}
      />
    );
    expect(pickerRows()).toEqual(["Dana"]);
  });

  it("her own self-addressed ask reads 'asked yourself', can be reviewed, and can be withdrawn", () => {
    const selfAsk: Annotation = {
      ...requestMarker({
        id: "r-self",
        author: "Marisol Vega",
        assignedTo: { name: "Marisol Vega", principalId: "p-marisol-row" },
      }),
      principalId: "user_01MARISOL",
    };
    render(
      <SignoffAsks
        openRequests={[selfAsk]}
        opState={{ status: "idle" }}
        self={MARISOL}
        canDecide
        canEdit
        selfCanApprove
        onDecide={() => {}}
        onCancel={() => {}}
      />
    );
    const card = onlyCard();
    expect(card.getAttribute("data-dm-signoff-ask-mine")).toBe("true");
    expect(card.querySelector("[data-dm-signoff-ask-verb]")?.textContent).toBe(
      "asked yourself to sign off"
    );
    expect(within(card).getByRole("button", { name: "Review…" })).toBeTruthy();
    expect(card.querySelector("[data-dm-signoff-cancel]")?.textContent).toBe("Cancel request");
  });
});

// Phase 4: "Who decides" on a sign-off request, and the badge on a card.
describe("SignoffAsks — Who decides (Phase 4)", () => {
  function renderComposer(onAsk = vi.fn()) {
    render(
      <SignoffAsks
        openRequests={[]}
        opState={{ status: "idle" }}
        self={PRIYA}
        participants={[
          { name: "Dana", principalId: "p-dana" },
          { name: "Raj", principalId: "p-raj" },
        ]}
        onAsk={onAsk}
        openAskNonce={1}
      />
    );
    return onAsk;
  }
  // Checkboxes in roster order: Dana, Raj.
  const box = (i: number): HTMLElement => screen.getAllByRole("checkbox")[i]!;
  const select = (): HTMLSelectElement => screen.getByRole("combobox", { name: "Who decides" }) as HTMLSelectElement;
  const addresseeOption = (): HTMLOptionElement =>
    screen.getByRole("option", { name: "Only the addressee" }) as HTMLOptionElement;

  it("defaults to anyone and sends no requirement", () => {
    const onAsk = renderComposer();
    expect(select().value).toBe("");
    fireEvent.click(box(0));
    fireEvent.click(screen.getByText("Send request"));
    expect(onAsk).toHaveBeenCalledWith({ requestees: [{ name: "Dana", principalId: "p-dana" }] });
  });

  it("sends requires:'human' for A person", () => {
    const onAsk = renderComposer();
    fireEvent.click(box(0));
    fireEvent.click(box(1));
    fireEvent.change(select(), { target: { value: "human" } });
    fireEvent.click(screen.getByText("Send request"));
    expect(onAsk.mock.calls[0]![0].requires).toBe("human");
  });

  it("enables Only the addressee for exactly one addressee, and sends it", () => {
    const onAsk = renderComposer();
    expect(addresseeOption().disabled).toBe(true);
    fireEvent.click(box(0));
    expect(addresseeOption().disabled).toBe(false);
    fireEvent.click(box(1));
    expect(addresseeOption().disabled).toBe(true);
    fireEvent.click(box(1));
    fireEvent.change(select(), { target: { value: "addressee" } });
    fireEvent.click(screen.getByText("Send request"));
    expect(onAsk.mock.calls[0]![0].requires).toBe("addressee");
  });

  it("drops Only the addressee when a second addressee is ticked after choosing it", () => {
    const onAsk = renderComposer();
    fireEvent.click(box(0));
    fireEvent.change(select(), { target: { value: "addressee" } });
    fireEvent.click(box(1));
    fireEvent.click(screen.getByText("Send request"));
    expect("requires" in onAsk.mock.calls[0]![0]).toBe(false);
  });

  it("a clean send resets the choice to anyone for the next ask", () => {
    const onAsk = vi.fn();
    const props = {
      openRequests: [] as Annotation[],
      opState: { status: "idle" } as const,
      participants: [{ name: "Dana", principalId: "p-dana" }],
      onAsk,
      openAskNonce: 1,
    };
    const { rerender } = render(<SignoffAsks {...props} requestState={{ status: "idle" }} />);
    fireEvent.click(box(0));
    fireEvent.change(select(), { target: { value: "human" } });
    fireEvent.click(screen.getByText("Send request"));
    rerender(<SignoffAsks {...props} requestState={{ status: "succeeded", ws: "ws", path: "p.md", versionId: "v2" } as never} />);
    rerender(<SignoffAsks {...props} openAskNonce={2} requestState={{ status: "idle" }} />);
    expect(select().value).toBe("");
  });

  it("a request card carrying requires shows the badge; one without does not", () => {
    const withReq = { ...requestMarker({ id: "r-h", author: "Dana", assignedTo: { name: "Raj", principalId: "p-raj" } }), requires: "addressee" as const };
    const plain = requestMarker({ id: "r-p", author: "Dana", assignedTo: { name: "Sam", principalId: "p-sam" } });
    render(<SignoffAsks openRequests={[withReq, plain]} opState={{ status: "idle" }} self={PRIYA} />);
    const badge = document.querySelector('[data-dm-human-decision="r-h"]');
    expect(badge?.textContent).toBe("Decision by Raj");
    expect(badge?.getAttribute("title")).toBe("An agent cannot make this decision.");
    expect(document.querySelector('[data-dm-human-decision="r-p"]')).toBeNull();
  });
});
