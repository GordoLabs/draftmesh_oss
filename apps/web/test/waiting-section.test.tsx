// @vitest-environment jsdom
//
// "Waiting on you" — the desktop landing's first section (epic #406 Phase 2).
//
// Four rules, each of which a later change could plausibly get wrong:
//
//   - only items ADDRESSED to the viewer become rows; `replied` and
//     `unanswered` are activity, not tasks, and must not inflate the count the
//     header badge prints
//   - one button per row, its verb chosen by LANE, and ONE style for every
//     lane (#768) — the kind is said in the row's text, not the button
//   - a guest's ask says so on the meta line — a self-asserted display name
//     cannot carry that
//   - at zero the section is absent, not empty

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WaitingOnOthersSection,
  WAITING_ACTION_BUTTON,
  WaitingSection,
  othersWaitLine,
  waitingAction,
  waitingItems,
  waitingMetaLine,
  waitingRows,
} from "../src/ui/waiting-section";
import type {
  InboxItem,
  InboxLane,
  InboxReason,
  WaitingOnOthersItem,
} from "../src/inbox/inbox-partition";
import { itemAtRiskLine } from "../src/inbox/inbox-item-view";
import { marker } from "./helpers";
import { MARKER_STAMP_FIXTURES } from "./fixtures/provenance-fixtures";

const DOC = "requirements/personas.md";
const NOW = Date.UTC(2026, 8, 22, 12, 0, 0);

function item(over: {
  docPath?: string;
  reason: InboxReason;
  lane?: InboxLane;
  at?: number;
  id?: string;
  author?: string;
  principalId?: string;
  principalKind?: "user" | "agent";
}): InboxItem {
  return {
    id: over.id ?? `${over.reason}:${over.at ?? 0}`,
    lane: over.lane ?? "comment",
    docPath: over.docPath ?? DOC,
    marker: marker({
      author: over.author ?? "Dana Whitfield",
      ...(over.principalId === undefined ? {} : { principalId: over.principalId }),
      ...(over.principalKind === undefined ? {} : { principalKind: over.principalKind }),
    }),
    reason: over.reason,
    at: over.at ?? NOW - 30 * 60_000,
  };
}

function renderSection(items: InboxItem[], onOpen = vi.fn()) {
  render(
    <WaitingSection
      items={items}
      titleFor={() => "Personas — DraftMesh"}
      now={NOW}
      onOpen={onOpen}
    />
  );
  return onOpen;
}

afterEach(cleanup);

describe("waitingItems — what counts as waiting on you", () => {
  it("keeps the four addressed reasons and drops the two that are merely news", () => {
    const rows = waitingItems([
      item({ reason: "signoff-requested", lane: "approval" }),
      item({ reason: "assigned" }),
      item({ reason: "mentioned" }),
      item({ reason: "asked", lane: "question" }),
      item({ reason: "replied" }),
      item({ reason: "unanswered", lane: "question" }),
    ]);
    expect(rows.map((r) => r.reason)).toEqual([
      "signoff-requested",
      "assigned",
      "mentioned",
      "asked",
    ]);
  });
});

describe("waitingAction — one verb per lane", () => {
  it("names each lane by what it finishes", () => {
    expect(waitingAction("approval")).toEqual({ label: "Review…" });
    expect(waitingAction("question")).toEqual({ label: "Answer" });
    expect(waitingAction("suggestion")).toEqual({ label: "Review…" });
    expect(waitingAction("comment")).toEqual({ label: "Reply" });
  });

  it("names a version only when an authoritative ordinal is handed over (#768)", () => {
    expect(waitingAction("approval", 4)).toEqual({ label: "Review v4…" });
    // Absent, null, or not a real ordinal: never guessed.
    expect(waitingAction("approval", null)).toEqual({ label: "Review…" });
    expect(waitingAction("approval", undefined)).toEqual({ label: "Review…" });
    expect(waitingAction("approval", 0)).toEqual({ label: "Review…" });
    expect(waitingAction("approval", 2.5)).toEqual({ label: "Review…" });
    // A suggestion has no version to sign; the ordinal does not leak onto it.
    expect(waitingAction("suggestion", 4)).toEqual({ label: "Review…" });
  });

  it("#1168: a question the door would refuse me reads Reply; unknown or answerable reads Answer", () => {
    expect(waitingAction("question", null, false)).toEqual({ label: "Reply" });
    expect(waitingAction("question", null, true)).toEqual({ label: "Answer" });
    expect(waitingAction("question", null, undefined)).toEqual({ label: "Answer" });
    expect(waitingAction("question")).toEqual({ label: "Answer" });
  });

  it("#1168: a Home row for an answerable:false question renders Reply", () => {
    renderSection([{ ...item({ reason: "mentioned", lane: "question" }), answerable: false }]);
    const row = document.querySelector(`[data-dm-waiting-row="${DOC}"]`) as HTMLElement;
    expect(within(row).getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Answer" })).toBeNull();
  });
});

describe("waitingMetaLine", () => {
  it("is the path alone for a colleague, and names an external guest", () => {
    expect(waitingMetaLine(item({ reason: "asked", lane: "question" }))).toBe(DOC);
    expect(
      waitingMetaLine(item({ reason: "asked", lane: "question", principalId: "gl_abc123" }))
    ).toBe(`${DOC} · external guest`);
  });
});

describe("WaitingSection", () => {
  it("is absent at zero rather than an empty panel", () => {
    const { container } = render(
      <WaitingSection items={[]} titleFor={() => "x"} now={NOW} onOpen={vi.fn()} />
    );
    expect(container.firstChild).toBeNull();
  });

  it("is absent when every item is activity rather than a task", () => {
    const { container } = render(
      <WaitingSection
        items={[item({ reason: "replied" }), item({ reason: "unanswered", lane: "question" })]}
        titleFor={() => "x"}
        now={NOW}
        onOpen={vi.fn()}
      />
    );
    expect(container.firstChild).toBeNull();
  });

  it("counts the rows in its own heading", () => {
    renderSection([
      item({ reason: "signoff-requested", lane: "approval", id: "a" }),
      item({ reason: "asked", lane: "question", id: "b" }),
      // Not a row, and so not part of the count either.
      item({ reason: "replied", id: "c" }),
    ]);
    expect(screen.getByRole("heading", { name: "Waiting on you · 2" })).toBeTruthy();
  });

  it("renders who, what, which document, how long ago — and the lane's one button", () => {
    const onOpen = renderSection([
      item({ reason: "signoff-requested", lane: "approval", at: NOW - 30 * 60_000 }),
    ]);
    const row = screen.getByRole("listitem");
    expect(within(row).getByText("Dana Whitfield")).toBeTruthy();
    expect(within(row).getByText("requested your sign-off on")).toBeTruthy();
    expect(within(row).getByText("Personas — DraftMesh")).toBeTruthy();
    expect(within(row).getByText(DOC)).toBeTruthy();
    expect(within(row).getByText("30m")).toBeTruthy();
    // ONE action, not a menu of them.
    expect(within(row).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(within(row).getByRole("button", { name: "Review…" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0]?.[0]?.reason).toBe("signoff-requested");
  });

  it("gives each lane its own verb on the button", () => {
    renderSection([
      item({ reason: "signoff-requested", lane: "approval", id: "a" }),
      item({ reason: "asked", lane: "question", id: "b" }),
      item({ reason: "assigned", lane: "suggestion", id: "c" }),
      item({ reason: "mentioned", lane: "comment", id: "d" }),
    ]);
    expect(screen.getAllByRole("button", { name: "Review…" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    for (const label of ["Answer", "Reply"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
  });

  it("gives every row's action the SAME secondary style, whatever its kind (#768)", () => {
    renderSection([
      item({ reason: "signoff-requested", lane: "approval", id: "a" }),
      item({ reason: "asked", lane: "question", id: "b" }),
      item({ reason: "assigned", lane: "suggestion", id: "c" }),
      item({ reason: "mentioned", lane: "comment", id: "d" }),
    ]);
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(4);
    expect(new Set(buttons.map((b) => b.className)).size).toBe(1);
    expect(buttons[0]?.className).toBe(WAITING_ACTION_BUTTON);
    // Secondary, not the filled primary New document owns.
    expect(WAITING_ACTION_BUTTON).not.toMatch(/bg-blue-600/);
    // The kind is in the TEXT instead.
    expect(screen.getByText("requested your sign-off on")).toBeTruthy();
  });

  it("prints Review vN… only for a row whose ordinal the caller already holds (#768)", () => {
    render(
      <WaitingSection
        items={[
          item({ reason: "signoff-requested", lane: "approval", id: "known" }),
          item({ reason: "signoff-requested", lane: "approval", id: "unknown" }),
        ]}
        titleFor={() => "Personas — DraftMesh"}
        now={NOW}
        onOpen={vi.fn()}
        ordinalFor={(row) => (row.id === "known" ? 4 : null)}
      />
    );
    expect(screen.getByRole("button", { name: "Review v4…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Review…" })).toBeTruthy();
    cleanup();
    // No ordinal source at all — today's desktop — keeps "Review…".
    renderSection([item({ reason: "signoff-requested", lane: "approval" })]);
    expect(screen.getByRole("button", { name: "Review…" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Review v\d/ })).toBeNull();
  });

  it("marks an agent's row with AI, and leaves a person's unmarked", () => {
    renderSection([
      item({ reason: "assigned", lane: "suggestion", id: "ai", author: "Aria", principalKind: "agent" }),
      item({ reason: "mentioned", id: "human" }),
    ]);
    expect(screen.getAllByLabelText("agent")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Issue #469: due dates on rows, and "Waiting on others"
// ---------------------------------------------------------------------------

describe("Waiting on you — due dates (#469)", () => {
  it("sorts dated rows first by due day and leaves undated rows in partition order", () => {
    const rows = waitingItems([
      item({ reason: "mentioned", id: "undated-1" }),
      { ...item({ reason: "signoff-requested", lane: "approval", id: "later" }), dueDate: "2026-10-09" },
      item({ reason: "assigned", id: "undated-2" }),
      { ...item({ reason: "signoff-requested", lane: "approval", id: "overdue" }), dueDate: "2026-09-01" },
    ]);
    expect(rows.map((r) => r.id)).toEqual(["overdue", "later", "undated-1", "undated-2"]);
  });

  it("prints Overdue / Due on the row", () => {
    renderSection([
      { ...item({ reason: "signoff-requested", lane: "approval", id: "late" }), dueDate: "2026-09-10" },
      { ...item({ reason: "signoff-requested", lane: "approval", id: "soon" }), dueDate: "2026-10-01" },
    ]);
    const due = [...document.querySelectorAll("[data-dm-waiting-due]")].map((el) => [
      el.getAttribute("data-dm-waiting-due"),
      el.textContent,
    ]);
    expect(due).toEqual([
      ["overdue", "Overdue · was due Thu, Sep 10"],
      ["upcoming", "Due Thu, Oct 1"],
    ]);
  });
});

function other(over: Partial<WaitingOnOthersItem> & Pick<WaitingOnOthersItem, "lane" | "id">): WaitingOnOthersItem {
  return {
    docPath: DOC,
    marker: marker({ author: "Ada Lovelace" }),
    waitingOn: null,
    at: NOW - 60 * 60_000,
    ...over,
  };
}

describe("WaitingOnOthersSection (#469)", () => {
  it("#1167 D6: on a solo workspace it is headed Still open, rows unchanged", () => {
    render(
      <WaitingOnOthersSection
        items={[other({ id: "s", lane: "suggestion" })]}
        titleFor={() => "Plan"}
        now={NOW}
        onOpen={vi.fn()}
        solo
      />
    );
    const section = screen.getByRole("region", { name: "Still open" });
    expect(within(section).getByText("Still open · 1")).toBeTruthy();
    expect(within(section).getByText("· Your suggestion · not decided yet")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Waiting on others" })).toBeNull();
  });

  it("is absent at zero", () => {
    const { container } = render(
      <WaitingOnOthersSection items={[]} titleFor={() => "T"} now={NOW} onOpen={vi.fn()} />
    );
    expect(container.innerHTML).toBe("");
  });

  it("names what is being waited for and from whom, with the due line, and opens at the marker", () => {
    const onOpen = vi.fn();
    const ask = other({ id: "a", lane: "approval", waitingOn: "Priya", dueDate: "2026-09-10" });
    render(
      <WaitingOnOthersSection
        items={[ask, other({ id: "q", lane: "question" }), other({ id: "s", lane: "suggestion", waitingOn: "Raj" })]}
        titleFor={() => "Personas — DraftMesh"}
        now={NOW}
        onOpen={onOpen}
      />
    );
    const section = screen.getByRole("region", { name: "Waiting on others" });
    expect(within(section).getByText("Waiting on others · 3")).toBeTruthy();
    expect(within(section).getByText("· Waiting on Priya to sign off")).toBeTruthy();
    expect(within(section).getByText("· Your question · not answered yet")).toBeTruthy();
    expect(within(section).getByText("· Waiting on Raj to decide your suggestion")).toBeTruthy();
    expect(within(section).getByText("Overdue · was due Thu, Sep 10")).toBeTruthy();
    fireEvent.click(within(section).getAllByRole("button", { name: "Open" })[0]!);
    expect(onOpen).toHaveBeenCalledWith(ask);
  });

  it("othersWaitLine covers every lane with and without an addressee", () => {
    expect(othersWaitLine(other({ id: "1", lane: "approval" }))).toBe("Sign-off requested");
    expect(othersWaitLine(other({ id: "2", lane: "question", waitingOn: "Sam" }))).toBe(
      "Waiting on Sam to answer"
    );
    expect(othersWaitLine(other({ id: "3", lane: "suggestion" }))).toBe(
      "Your suggestion · not decided yet"
    );
  });

  it("uses phone-only wrapping and a 44px Open target without changing desktop rows", () => {
    const row = other({ id: "phone", lane: "question", waitingOn: "A person with a long name" });
    const view = render(
      <WaitingOnOthersSection items={[row]} titleFor={() => "A long document title that wraps"} now={NOW}
        onOpen={vi.fn()} presentation="phone" />
    );
    const section = screen.getByRole("region", { name: "Waiting on others" });
    expect(section.getAttribute("data-dm-waiting-others-presentation")).toBe("phone");
    expect(section.className).toContain("px-4");
    expect(within(section).getByRole("button", { name: "Open" }).className).toContain("min-h-11");
    view.rerender(<WaitingOnOthersSection items={[row]} titleFor={() => "T"} now={NOW} onOpen={vi.fn()} />);
    expect(screen.getByRole("region", { name: "Waiting on others" }).className).not.toContain("px-4");
    expect(screen.getByRole("button", { name: "Open" }).className).not.toContain("min-h-11");
  });
});

// #765 fixture U: a missing name reads "Unattributed" (muted, no avatar disc),
// never "Someone" — the same formatter as the cards and phone sheets.
describe("WaitingSection — provenance (#765)", () => {
  function unattributed(principalKind?: "agent"): InboxItem {
    const base = item({ reason: "assigned", id: "u-1" });
    return {
      ...base,
      marker: {
        ...base.marker,
        author: null,
        principalId: MARKER_STAMP_FIXTURES.U.principalId as string,
        ...(principalKind === undefined ? {} : { principalKind }),
      },
    };
  }

  it("U: reads a muted 'Unattributed' with no initials disc, never 'Someone'", () => {
    renderSection([unattributed()]);
    const row = document.querySelector(`[data-dm-waiting-row="${DOC}"]`) as HTMLElement;
    expect(row.textContent).toContain("Unattributed");
    expect(row.textContent).not.toContain("Someone");
    expect(row.textContent).not.toContain("?");
    const name = row.querySelector("[data-dm-unattributed]") as HTMLElement;
    expect(name.textContent).toBe("Unattributed");
    expect(name.className).toContain("text-zinc-500");
  });

  it("an unattributed agent stamp carries no AI badge", () => {
    renderSection([unattributed("agent")]);
    expect(screen.queryByLabelText("agent")).toBeNull();
  });

  it("D1: names the agent with the AI badge", () => {
    const D1 = MARKER_STAMP_FIXTURES.D1;
    renderSection([
      item({
        reason: "assigned",
        author: D1.author as string,
        principalId: D1.principalId as string,
        principalKind: "agent",
      }),
    ]);
    const row = document.querySelector(`[data-dm-waiting-row="${DOC}"]`) as HTMLElement;
    expect(row.textContent).toContain("Claude");
    expect(within(row).getByLabelText("agent").textContent).toBe("AI");
  });
});

// #741 D9 (Phase 1): Home names whose sign-off a suggestion puts at risk.
describe("WaitingSection — the at-risk line (#741)", () => {
  it.each([
    ["approved", false, "Would change what you approved on Sep 18"],
    ["changes_requested", false, "Would change the version you requested changes on, Sep 18"],
  ] as const)("reports %s freshness (stale=%s) on Home", (decision, stale, expected) => {
    renderSection([{ ...atRiskItem(decision), atRisk: { decision, decidedAt: "2026-09-18T12:00:00.000Z", stale } }]);
    expect(document.querySelector("[data-dm-waiting-at-risk]")?.textContent).toBe(expected);
    expect(expected).not.toMatch(/\bv\d+/);
  });

  // #1167 D5: an out-of-date decision is its own Updates row now; no
  // suggestion row carries that line.
  it.each(["approved", "changes_requested"] as const)(
    "prints no at-risk line on a %s suggestion whose decision is stale",
    (decision) => {
      const stale = { ...atRiskItem(decision), atRisk: { decision, decidedAt: "2026-09-18T12:00:00.000Z", stale: true } };
      expect(itemAtRiskLine(stale, NOW)).toBeNull();
      renderSection([stale]);
      expect(document.querySelector(`[data-dm-waiting-row="${DOC}"]`)).not.toBeNull();
      expect(document.querySelector("[data-dm-waiting-at-risk]")).toBeNull();
    }
  );

  function atRiskItem(decision: "approved" | "changes_requested"): InboxItem {
    return {
      ...item({ reason: "signoff-requested", lane: "suggestion", id: `s-${decision}` }),
      atRisk: { decision, decidedAt: "2026-09-18T12:00:00.000Z" },
    };
  }

  it("the at-risk line renders on Home and never says approved for changes_requested", () => {
    renderSection([atRiskItem("approved")]);
    expect(document.querySelector("[data-dm-waiting-at-risk]")?.textContent).toBe(
      "You approved this on Sep 18"
    );
    cleanup();
    renderSection([atRiskItem("changes_requested")]);
    const line = document.querySelector("[data-dm-waiting-at-risk]")?.textContent ?? "";
    expect(line).toBe("You requested changes on Sep 18");
    expect(line.toLowerCase()).not.toContain("approv");
    cleanup();
    renderSection([item({ reason: "mentioned", lane: "suggestion" })]);
    expect(document.querySelector("[data-dm-waiting-at-risk]")).toBeNull();
  });

  it("no ordinal on Home", () => {
    renderSection([atRiskItem("approved"), atRiskItem("changes_requested")]);
    for (const el of document.querySelectorAll("[data-dm-waiting-at-risk]")) {
      expect(el.textContent ?? "").not.toMatch(/\bv\d+/);
    }
  });
});

describe("#1188: a question row shows the prompt's first line", () => {
  const qMarker = () =>
    marker({ type: "question", author: "Dana Whitfield", payload: { prompt: "Which **region**?\nDetails follow." } as never });

  it("Waiting on you: a question row carries the line, a comment row does not", () => {
    renderSection([
      { ...item({ reason: "asked", lane: "question", id: "q" }), marker: qMarker() },
      item({ reason: "mentioned", id: "c" }),
    ]);
    const lines = document.querySelectorAll("[data-dm-question-line]");
    expect(lines.length).toBe(1);
    expect(lines[0]!.textContent).toBe("Which region?");
  });

  it("Waiting on others: a question row carries the line", () => {
    render(
      <WaitingOnOthersSection
        items={[other({ id: "q", lane: "question", marker: qMarker() }), other({ id: "s", lane: "suggestion" })]}
        titleFor={() => "T"}
        now={NOW}
        onOpen={vi.fn()}
      />
    );
    const lines = document.querySelectorAll("[data-dm-question-line]");
    expect(lines.length).toBe(1);
    expect(lines[0]!.textContent).toBe("Which region?");
  });
});

// ---------------------------------------------------------------------------
// Issue #1203 U4: the shell's ONE `waitingRows` — the marker items, nothing
// else, so the badge, the bell and this section count the same rows.
// ---------------------------------------------------------------------------

describe("waitingRows — the shell's rows", () => {
  const markers = [item({ reason: "assigned", id: "m1" }), item({ reason: "asked", lane: "question", id: "m2" })];

  it("are exactly waitingItems over the inbox", () => {
    expect(waitingRows(markers)).toEqual(waitingItems(markers));
  });

  it("render as the section's rows when handed in", () => {
    render(
      <WaitingSection
        items={markers}
        rows={waitingRows(markers)}
        titleFor={(p) => p}
        now={NOW}
        onOpen={vi.fn()}
      />
    );
    const section = screen.getByRole("region", { name: "Waiting on you" });
    expect(within(section).getByRole("heading").textContent).toBe("Waiting on you · 2");
    expect(section.querySelectorAll("[data-dm-waiting-row]")).toHaveLength(2);
  });
});
