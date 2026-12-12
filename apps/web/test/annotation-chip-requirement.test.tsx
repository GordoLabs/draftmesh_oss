// @vitest-environment jsdom
//
// Phase 4 hand-offs on the annotation chip:
//   - "Remove requirement" (a `requires: null` patch) in the "⋯" menu, for
//     the callers the server lets lower it (an editor, or the creator);
//   - the Assign control never offers an addressee the engine's shape check
//     (`checkRequirementShape`) answers 400: no agent under any requirement,
//     no Unassign and no name-only person under `addressee`.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import {
  AnnotationChip,
  assigneeAllowedByRequirement,
  storedChipRequirement,
} from "../src/ui/annotation-chip";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const MAYA: PrincipalRef = { name: "Maya", principalId: "01HMAYA", principalKind: "user" };
const RAJ: PrincipalRef = { name: "Raj", principalId: "01HRAJ", principalKind: "user" };
const BOT: PrincipalRef = { name: "release-bot", principalId: "01HBOT", principalKind: "agent" };
const STAMPED_BOT: PrincipalRef = { name: "local-bot", principalId: "agent-local-bot" };
const NAME_ONLY: PrincipalRef = { name: "Priya" };
const ROSTER = [MAYA, RAJ, BOT, STAMPED_BOT, NAME_ONLY];

const DANA: CurrentPrincipal = {
  principalId: "01HDANA",
  displayName: "Dana",
  email: null,
  principalKind: "user",
};
const OTHER: CurrentPrincipal = { ...DANA, principalId: "01HOTHER", displayName: "Other" };

function question(over: Partial<Annotation> = {}): Annotation {
  return {
    type: "question",
    id: "q-1",
    author: "Dana",
    principalId: "01HDANA",
    status: "open",
    replies: [],
    payload: { prompt: "Ship it?" },
    spliceByteOffset: 0,
    ...over,
  };
}

function openMenu(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
  return screen.getByRole("menu", { name: "Thread actions" });
}

/** Open Assign… and arm the picker; returns the popover. */
function openAssign(): HTMLElement {
  fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Assign…" }));
  const popover = document.querySelector("[data-dm-chip-assign-popover]") as HTMLElement;
  const arm = within(popover).queryByRole("button", { name: "Change" }) ?? within(popover).getByRole("button", { name: "Assign to" });
  fireEvent.click(arm);
  return popover;
}

function candidateNames(popover: HTMLElement): string[] {
  const group = within(popover).getByRole("group", { name: "Assign to" });
  return within(group)
    .getAllByRole("button")
    .map((b) => b.getAttribute("aria-label"))
    .filter((n): n is string => n !== null);
}

describe("assigneeAllowedByRequirement — mirrors checkRequirementShape", () => {
  it("no requirement admits anyone, and Unassign", () => {
    for (const p of ROSTER) expect(assigneeAllowedByRequirement(undefined, p)).toBe(true);
    expect(assigneeAllowedByRequirement(undefined, null)).toBe(true);
  });
  it("human: people and Unassign; never an agent (by kind or by stamp id)", () => {
    expect(assigneeAllowedByRequirement("human", MAYA)).toBe(true);
    expect(assigneeAllowedByRequirement("human", NAME_ONLY)).toBe(true);
    expect(assigneeAllowedByRequirement("human", null)).toBe(true);
    expect(assigneeAllowedByRequirement("human", BOT)).toBe(false);
    expect(assigneeAllowedByRequirement("human", STAMPED_BOT)).toBe(false);
  });
  it("addressee: only a person with a principal id; never Unassign", () => {
    expect(assigneeAllowedByRequirement("addressee", MAYA)).toBe(true);
    expect(assigneeAllowedByRequirement("addressee", NAME_ONLY)).toBe(false);
    expect(assigneeAllowedByRequirement("addressee", { name: "Blank", principalId: "  " })).toBe(false);
    expect(assigneeAllowedByRequirement("addressee", BOT)).toBe(false);
    expect(assigneeAllowedByRequirement("addressee", STAMPED_BOT)).toBe(false);
    expect(assigneeAllowedByRequirement("addressee", null)).toBe(false);
  });
  it("the stored requirement is read whatever the status, fail-closed, and only on types that take one", () => {
    expect(storedChipRequirement(question({ status: "resolved", requires: "addressee" }))).toBe("addressee");
    expect(storedChipRequirement(question({ requires: "bogus" as never }))).toBe("human");
    expect(storedChipRequirement(question())).toBeUndefined();
    expect(storedChipRequirement({ type: "comment", requires: "human" })).toBeUndefined();
  });
});

describe("chip Assign — requirement-held questions", () => {
  it("human: the picker lists no agent, and keeps Clear", () => {
    render(
      <AnnotationChip
        marker={question({ requires: "human", assignedTo: MAYA })}
        participants={ROSTER}
        onAssign={vi.fn()}
      />
    );
    const popover = openAssign();
    expect(candidateNames(popover)).toEqual(["Maya", "Raj", "Priya"]);
    fireEvent.click(within(popover).getByRole("button", { name: "Cancel" }));
    expect(within(popover).queryByRole("button", { name: "Clear" })).not.toBeNull();
  });

  it("addressee: no agent, no name-only person, and no Clear", () => {
    render(
      <AnnotationChip
        marker={question({ requires: "addressee", assignedTo: MAYA })}
        participants={ROSTER}
        onAssign={vi.fn()}
      />
    );
    const popover = openAssign();
    expect(candidateNames(popover)).toEqual(["Maya", "Raj"]);
    fireEvent.click(within(popover).getByRole("button", { name: "Cancel" }));
    expect(within(popover).queryByRole("button", { name: "Clear" })).toBeNull();
  });

  it("addressee on a RESOLVED question still narrows the list (the engine reads the stored requirement)", () => {
    render(
      <AnnotationChip
        marker={question({ status: "resolved", requires: "addressee", assignedTo: MAYA })}
        participants={ROSTER}
        onAssign={vi.fn()}
      />
    );
    const popover = openAssign();
    expect(candidateNames(popover)).toEqual(["Maya", "Raj"]);
  });

  it("no requirement: the whole roster and Clear, unchanged", () => {
    render(<AnnotationChip marker={question({ assignedTo: MAYA })} participants={ROSTER} onAssign={vi.fn()} />);
    const popover = openAssign();
    expect(candidateNames(popover)).toEqual(["Maya", "Raj", "release-bot", "local-bot", "Priya"]);
    fireEvent.click(within(popover).getByRole("button", { name: "Cancel" }));
    expect(within(popover).queryByRole("button", { name: "Clear" })).not.toBeNull();
  });

  it("the one-click re-send never targets a stamp-id agent under `human`", () => {
    // `resendTarget` already skips `principalKind: "agent"`; an `agent-…`
    // stamp id with no kind is what the requirement filter adds.
    const props = { participants: [MAYA, STAMPED_BOT], onAssign: vi.fn(), canEdit: true, self: DANA };
    const unfiltered = render(<AnnotationChip marker={question({ assignedTo: { name: "local-bot" } })} {...props} />);
    expect(unfiltered.container.querySelector("[data-dm-chip-resend]")).not.toBeNull();
    cleanup();
    const held = render(
      <AnnotationChip marker={question({ requires: "human", assignedTo: { name: "local-bot" } })} {...props} />
    );
    expect(held.container.querySelector("[data-dm-chip-assignee-unlinked-hint]")).not.toBeNull();
    expect(held.container.querySelector("[data-dm-chip-resend]")).toBeNull();
  });
});

describe("chip menu — Remove requirement", () => {
  it("an editor sees it on a requirement-held question; clicking sends the lift", () => {
    const onRemoveRequirement = vi.fn();
    render(
      <AnnotationChip
        marker={question({ requires: "human" })}
        onRemoveRequirement={onRemoveRequirement}
        canEdit={true}
        self={OTHER}
      />
    );
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Remove requirement" }));
    expect(onRemoveRequirement).toHaveBeenCalledWith("q-1");
    expect(screen.queryByRole("menu", { name: "Thread actions" })).toBeNull();
  });

  it("the request's creator sees it without edit", () => {
    render(
      <AnnotationChip
        marker={question({ requires: "addressee", assignedTo: MAYA })}
        onRemoveRequirement={vi.fn()}
        canEdit={false}
        self={DANA}
      />
    );
    expect(within(openMenu()).queryByRole("menuitem", { name: "Remove requirement" })).not.toBeNull();
  });

  it("a non-editor who did not ask does not see it", () => {
    render(
      <AnnotationChip
        marker={question({ requires: "human" })}
        onRemoveRequirement={vi.fn()}
        canEdit={false}
        self={OTHER}
      />
    );
    expect(within(openMenu()).queryByRole("menuitem", { name: "Remove requirement" })).toBeNull();
  });

  it("absent on a question with no requirement, on a comment, and without the handler", () => {
    render(<AnnotationChip marker={question()} onRemoveRequirement={vi.fn()} canEdit={true} />);
    expect(within(openMenu()).queryByRole("menuitem", { name: "Remove requirement" })).toBeNull();
    cleanup();
    render(
      <AnnotationChip
        marker={{ ...question({ requires: "human" }), type: "comment", payload: { text: "hi" } }}
        onRemoveRequirement={vi.fn()}
        canEdit={true}
      />
    );
    expect(within(openMenu()).queryByRole("menuitem", { name: "Remove requirement" })).toBeNull();
    cleanup();
    render(<AnnotationChip marker={question({ requires: "human" })} canEdit={true} />);
    expect(within(openMenu()).queryByRole("menuitem", { name: "Remove requirement" })).toBeNull();
  });
});

describe("chip Assign — sign-off requests", () => {
  it("never offers Assign on an approval_request (its addressee cannot be patched)", () => {
    render(
      <AnnotationChip
        marker={question({ type: "approval_request", payload: {}, assignedTo: MAYA })}
        participants={ROSTER}
        onAssign={vi.fn()}
      />
    );
    expect(within(openMenu()).queryByRole("menuitem", { name: "Assign…" })).toBeNull();
  });
});
