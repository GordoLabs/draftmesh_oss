// @vitest-environment jsdom
//
// The reviewer strip's wording (issue #209 D3) — Dana's vocabulary, pinned.

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReviewerStatusRow } from "@draftmesh/contracts";
import { formatWhen, localTimeZoneLabel } from "@draftmesh/engine/history/labels";
import {
  REVIEWER_STRIP_COLLAPSE_AT,
  ReviewerStatusStrip,
  reviewerLine,
} from "../src/ui/reviewer-status-strip";

afterEach(cleanup);

// "Now" is a fixed instant so `formatWhen` renders deterministic day labels.
const NOW = Date.parse("2026-09-05T12:00:00.000Z");
const TODAY = "2026-09-05T09:30:00.000Z";
const YESTERDAY = "2026-09-04T16:00:00.000Z";

function person(over: Partial<ReviewerStatusRow> = {}): ReviewerStatusRow {
  return {
    key: `p:${over.name ?? "Raj"}`,
    kind: "person",
    name: "Raj",
    principalId: "01RAJ",
    email: "raj@example.com",
    reach: ["direct"],
    capability: "comment",
    invitedAt: YESTERDAY,
    request: null,
    opened: null,
    commented: null,
    decided: null,
    status: "invited",
    resolvable: true,
    ...over,
  };
}

describe("reviewerLine", () => {
  it("invited, not opened", () => {
    expect(reviewerLine(person(), { now: NOW, ordinal: null })).toMatch(/^invited Yesterday .*, not opened$/);
  });

  it("asked to sign off, not opened — when the ask is still open", () => {
    const line = reviewerLine(
      person({ request: { markerId: "r", requestedAt: YESTERDAY, requestedBy: "Dana", open: true } }),
      { now: NOW, ordinal: null }
    );
    expect(line).toMatch(/^asked to sign off Yesterday .*, not opened$/);
  });

  it("opened, no comment — with the count when more than once", () => {
    expect(
      reviewerLine(
        person({ status: "opened", opened: { firstAt: YESTERDAY, lastAt: TODAY, count: 1 } }),
        { now: NOW, ordinal: null }
      )
    ).toMatch(/^opened Today .*, no comment$/);
    expect(
      reviewerLine(
        person({
          status: "opened",
          opened: { firstAt: YESTERDAY, lastAt: TODAY, count: 3 },
          request: { markerId: "r", requestedAt: null, requestedBy: "Dana", open: true },
        }),
        { now: NOW, ordinal: null }
      )
    ).toMatch(/^opened \(3×\) Today .*, no comment · sign-off still open$/);
  });

  it("commented, with a count and the last time", () => {
    expect(
      reviewerLine(person({ status: "commented", commented: { count: 3, lastAt: TODAY } }), {
        now: NOW,
        ordinal: null,
      })
    ).toMatch(/^commented \(3\) · last Today /);
    expect(
      reviewerLine(person({ status: "commented", commented: { count: 1, lastAt: null } }), {
        now: NOW,
        ordinal: null,
      })
    ).toBe("commented");
  });

  it("approved v3 · content changed since", () => {
    expect(
      reviewerLine(
        person({
          status: "decided",
          decided: { decision: "approved", at: YESTERDAY, versionId: "v", stale: true, external: false },
        }),
        { now: NOW, ordinal: 3 }
      )
    ).toMatch(/^approved v3 · Yesterday .* · content changed since$/);
    // #740 D12: the decision's time of day names its zone.
    expect(
      reviewerLine(
        person({
          status: "decided",
          decided: { decision: "approved", at: YESTERDAY, versionId: "v", stale: false, external: false },
        }),
        { now: NOW, ordinal: 3 }
      )
    ).toBe(`approved v3 · ${formatWhen(Date.parse(YESTERDAY), NOW)} ${localTimeZoneLabel(Date.parse(YESTERDAY))}`);
    expect(
      reviewerLine(
        person({
          status: "decided",
          decided: { decision: "changes_requested", at: null, versionId: null, stale: false, external: false },
        }),
        { now: NOW, ordinal: null }
      )
    ).toBe("requested changes");
  });

  it("a sticky-note addressee says the name matches nobody", () => {
    expect(reviewerLine(person({ resolvable: false, principalId: null, email: null }), { now: NOW, ordinal: null })).toBe(
      "asked to sign off — this name doesn't match anyone with access"
    );
  });
});

describe("ReviewerStatusStrip", () => {
  it("renders nothing for no rows", () => {
    const { container } = render(<ReviewerStatusStrip rows={[]} now={NOW} />);
    expect(container.querySelector("[data-dm-reviewers]")).toBeNull();
  });

  it("renders one line per row with the name, the reach hint, and the status", () => {
    render(
      <ReviewerStatusStrip
        now={NOW}
        rows={[
          person({ name: "Raj", reach: [{ group: "Legal" }] }),
          person({
            key: "p:e",
            name: "Elena — pricing review",
            reach: ["direct"],
            status: "opened",
            opened: { firstAt: TODAY, lastAt: TODAY, count: 6 },
          }),
          person({ key: "p:w", name: "Wren", reach: ["workspace"] }),
        ]}
        history={{ versions: [{ versionId: "v" }], complete: true }}
      />
    );
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain("Raj");
    expect(rows[0]?.textContent).toContain("(via Legal)");
    expect(rows[0]?.textContent).toContain("not opened");
    expect(rows[1]?.textContent).toContain("Elena — pricing review");
    expect(rows[1]?.textContent).toContain("opened (6×)");
    expect(rows[2]?.textContent).toContain("(whole workspace)");
    expect(rows[0]?.getAttribute("data-dm-reviewer-status")).toBe("invited");
    expect(rows[1]?.getAttribute("data-dm-reviewer-kind")).toBe("person");
  });

  // Issue #277: the line leads with the server's `name` and nothing else — a
  // resolved display name is what Dana screenshots into a status update, and
  // the address the row also carries is never printed beside it.
  it("prints the row's name and never its address", () => {
    render(
      <ReviewerStatusStrip
        now={NOW}
        rows={[person({ name: "Raj Mehta", email: "raj@acme.example" })]}
      />
    );
    const row = screen.getByRole("listitem");
    expect(row.textContent).toContain("Raj Mehta");
    expect(row.textContent).not.toContain("raj@acme.example");
  });

  it("collapses past the threshold to a summary line and expands on request", () => {
    const rows: ReviewerStatusRow[] = [];
    for (let i = 0; i < REVIEWER_STRIP_COLLAPSE_AT + 1; i += 1) {
      rows.push(
        person({
          key: `p:${i}`,
          name: `R${i}`,
          ...(i === 0
            ? { status: "decided", decided: { decision: "approved", at: null, versionId: null, stale: false, external: false } }
            : {}),
        })
      );
    }
    render(<ReviewerStatusStrip rows={rows} now={NOW} />);
    const summary = document.querySelector("[data-dm-reviewers-summary]");
    expect(summary?.textContent).toBe(
      `${REVIEWER_STRIP_COLLAPSE_AT + 1} reviewers · ${REVIEWER_STRIP_COLLAPSE_AT} not opened · 1 approved`
    );
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(REVIEWER_STRIP_COLLAPSE_AT + 1);
  });

  it("renders an unresolvable row as the amber sticky-note line", () => {
    render(
      <ReviewerStatusStrip
        now={NOW}
        rows={[person({ key: "n:raj", resolvable: false, principalId: null, email: null })]}
      />
    );
    const item = screen.getByRole("listitem");
    expect(item.textContent).toContain("this name doesn't match anyone with access");
    expect(item.className).toContain("text-amber-800");
  });

  // Issue #471 D4: the same page carries the evidence. A name-only ask whose
  // name matches a PENDING grantee's row (shared, no account yet) is not a
  // stranger — "doesn't match anyone with access" would be false.
  it("says a name-only ask to a pending grantee cannot reach them YET, not that they lack access", () => {
    render(
      <ReviewerStatusStrip
        now={NOW}
        rows={[
          person({ key: "n:gil", name: "Gil", resolvable: false, principalId: null, email: null }),
          person({
            key: "e:gil@partnerco.example",
            name: "gil@partnerco.example",
            principalId: null,
            email: "gil@partnerco.example",
          }),
        ]}
      />
    );
    const [sticky] = screen.getAllByRole("listitem");
    expect(sticky?.textContent).toContain(
      "asked to sign off by name — they haven't opened this document yet, so the ask can't reach them"
    );
    expect(sticky?.textContent).not.toContain("doesn't match anyone");
  });

  it("a BOUND grantee is no evidence of a pending one — the miss stays a miss", () => {
    render(
      <ReviewerStatusStrip
        now={NOW}
        rows={[
          person({ key: "n:gil", name: "Gil", resolvable: false, principalId: null, email: null }),
          person({ key: "p:01GIL", name: "Gil Ortega", principalId: "01GIL", email: "gil@x.example" }),
        ]}
      />
    );
    const [sticky] = screen.getAllByRole("listitem");
    expect(sticky?.textContent).toContain("this name doesn't match anyone with access");
  });
});

// ADR-008 Amendment (2026-09-06) §B — an external decision says so on the
// row, and the collapsed summary counts it apart and names the wait.
describe("reviewer strip — external sign-off (ADR-008 amendment)", () => {
  it("reviewerLine appends '(external)' to an external decision", () => {
    expect(
      reviewerLine(
        person({
          status: "decided",
          decided: { decision: "approved", at: null, versionId: null, stale: false, external: true },
        }),
        { now: NOW, ordinal: null }
      )
    ).toBe("approved (external)");
    expect(
      reviewerLine(
        person({
          status: "decided",
          decided: { decision: "changes_requested", at: null, versionId: "v", stale: true, external: true },
        }),
        { now: NOW, ordinal: 2 }
      )
    ).toBe("requested changes (external) v2 · content changed since");
  });

  it("the summary counts external approvals apart and says an internal sign-off is awaited", () => {
    const rows: ReviewerStatusRow[] = [];
    for (let i = 0; i < REVIEWER_STRIP_COLLAPSE_AT + 1; i += 1) {
      rows.push(
        person({
          key: `p:${i}`,
          name: `R${i}`,
          ...(i === 0
            ? { status: "decided", decided: { decision: "approved", at: null, versionId: null, stale: false, external: true } }
            : {}),
        })
      );
    }
    render(<ReviewerStatusStrip rows={rows} now={NOW} />);
    const summary = document.querySelector("[data-dm-reviewers-summary]");
    expect(summary?.textContent).toBe(
      `${REVIEWER_STRIP_COLLAPSE_AT + 1} reviewers · ${REVIEWER_STRIP_COLLAPSE_AT} not opened · 1 approved (external) · awaiting an internal sign-off`
    );
  });
});

// Issue #887 spec D10 ("an author must approve"): a Reviewer-seat approval is
// "reviewed", never "approved", in the line and in the summary.
describe("reviewer strip — a reviewer's approval awaits an author (#887 D10)", () => {
  const reviewedDecision = {
    decision: "approved" as const,
    at: null,
    versionId: "v",
    stale: false,
    external: false,
    reviewer: true,
  };

  it("reviewerLine says 'reviewed' for a reviewer-stamped approval, 'requested changes' unchanged", () => {
    expect(
      reviewerLine(person({ status: "decided", decided: reviewedDecision }), { now: NOW, ordinal: 3 })
    ).toBe("reviewed v3");
    expect(
      reviewerLine(
        person({ status: "decided", decided: { ...reviewedDecision, decision: "changes_requested" } }),
        { now: NOW, ordinal: null }
      )
    ).toBe("requested changes");
  });

  function rowsWith(decided: ReviewerStatusRow["decided"][]): ReviewerStatusRow[] {
    const rows: ReviewerStatusRow[] = [];
    for (let i = 0; i < REVIEWER_STRIP_COLLAPSE_AT + 1; i += 1) {
      const d = decided[i];
      rows.push(
        person({
          key: `p:${i}`,
          name: `R${i}`,
          ...(d !== undefined && d !== null ? { status: "decided", decided: d } : {}),
        })
      );
    }
    return rows;
  }

  it("the summary counts reviewed apart and says an author's approval is awaited", () => {
    render(<ReviewerStatusStrip rows={rowsWith([reviewedDecision])} now={NOW} />);
    expect(document.querySelector("[data-dm-reviewers-summary]")?.textContent).toBe(
      `${REVIEWER_STRIP_COLLAPSE_AT + 1} reviewers · ${REVIEWER_STRIP_COLLAPSE_AT} not opened · 1 reviewed · awaiting an author's approval`
    );
  });

  it("an author's approval beside a reviewer's needs nothing more", () => {
    const { reviewer: _reviewer, ...author } = reviewedDecision;
    render(<ReviewerStatusStrip rows={rowsWith([reviewedDecision, author])} now={NOW} />);
    expect(document.querySelector("[data-dm-reviewers-summary]")?.textContent).toBe(
      `${REVIEWER_STRIP_COLLAPSE_AT + 1} reviewers · ${REVIEWER_STRIP_COLLAPSE_AT - 1} not opened · 1 approved · 1 reviewed`
    );
  });
});
