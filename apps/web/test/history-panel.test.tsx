// @vitest-environment jsdom
//
// HistoryPanel / VersionRow.
//
// Two generations of rules live here, deliberately:
//
//  - IDENT-007 / #207 / #42 — the per-row attribution marks. The row's LAYOUT
//    was rebuilt for the inspector's History tab (epic #406 Phase 2), so the
//    queries moved from "the `by <name>` line" to the row's actor sentence and
//    its kicker; every RULE they guard is unchanged and still asserted.
//  - #406 Phase 2 — the actor-led row, the sync-run collapse, the segmented
//    All/Decisions filter that exists only where a decision does, the version
//    ordinal that is omitted rather than guessed, and the compare dialog.
//
// Regression still guarded from IDENT-007: AuthorKindBadge renders a "human"
// badge whenever principalKind !== "agent" — INCLUDING when undefined. The row
// must gate the badge on `principalKind !== undefined` so a legacy/real-email
// row never paints a false human badge.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VersionHistoryItem } from "@draftmesh/engine/history/version-history";
import { serializeMarker } from "@draftmesh/contracts";
import { localTimeZoneLabel } from "@draftmesh/engine/history/labels";
import {
  HistoryPanel,
  ReadOnlyDocumentContent,
  VersionPreviewOverlay,
  VersionRow,
  historyWhenLabel,
  historyRowLabel,
  type VersionRowProps,
} from "../src/ui/history-panel";
import type { DocHistoryState, DocHistoryStore } from "../src/workspaces/doc-history-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import { HISTORY_FIXTURES } from "./fixtures/provenance-fixtures";
import { approvalVersionOrdinal } from "../src/workspaces/approval-version-ordinal";

afterEach(cleanup);

const baseItem: VersionHistoryItem = {
  versionId: "v1",
  when: "2 hours ago",
  whatChanged: "Saved version",
  principal: "Aria",
};

describe("history timestamps (issue #577)", () => {
  it("renders createdAt in the browser calendar day and falls back for an older host", () => {
    const now = new Date(2026, 4, 31, 0, 30).getTime();
    const createdAt = new Date(2026, 4, 30, 23, 49).toISOString();
    const currentHost = {
      ...baseItem,
      createdAt,
      // Simulate a cloud daemon whose process has already crossed into Today.
      when: "Today 4:49 AM UTC",
    };

    // #740 D12: a time of day names the browser's zone.
    expect(historyWhenLabel(currentHost, now)).toBe(
      `Yesterday 11:49 PM ${localTimeZoneLabel(Date.parse(createdAt))}`
    );
    expect(historyWhenLabel({ ...baseItem, when: "Today 4:49 AM UTC" }, now)).toBe(
      "Today 4:49 AM UTC"
    );
  });
});

function baseProps(item: VersionHistoryItem): VersionRowProps {
  return {
    item,
    isCurrent: false,
    isSelected: false,
    armed: false,
    dirty: false,
    canRestore: true,
    restoring: false,
    onSelect: vi.fn(),
    onArm: vi.fn(),
    onCancelArm: vi.fn(),
    onConfirmRestore: vi.fn(),
  };
}

function renderRow(item: VersionHistoryItem, opts?: { verifiedAccount?: boolean }): void {
  render(
    <ul role="list">
      <VersionRow {...baseProps(item)} verifiedAccount={opts?.verifiedAccount ?? false} />
    </ul>
  );
}

/**
 * The row's one sentence. Queried by hook rather than by text: the sentence
 * nests a bold actor span, so a text matcher would also match every ancestor
 * whose textContent starts with the same words.
 */
function actorText(): string {
  return document.querySelector("[data-dm-history-actor]")?.textContent ?? "";
}

/** The bold half of that sentence — the actor's name, and only the name. */
function actorBold(): string {
  return document.querySelector("[data-dm-history-actor] b")?.textContent ?? "";
}

describe("VersionRow — author kind badge", () => {
  it("renders the agent badge (AI) when principalKind is 'agent'", () => {
    renderRow({ ...baseItem, principalKind: "agent" });
    const badge = screen.getByLabelText("agent");
    expect(badge).toBeTruthy();
    expect(badge.textContent).toBe("AI");
  });

  it("renders the human badge (Human) when principalKind is 'user'", () => {
    renderRow({ ...baseItem, principalKind: "user" });
    const badge = screen.getByLabelText("human");
    expect(badge).toBeTruthy();
    expect(badge.textContent).toBe("Human");
  });

  it("renders name-only with NO badge when principalKind is undefined (legacy/real-email row)", () => {
    renderRow({ ...baseItem });
    expect(actorText()).toContain("Aria");
    expect(screen.queryByLabelText("agent")).toBeNull();
    expect(screen.queryByLabelText("human")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The row itself (epic #406 Phase 2) — actor first, everything else demoted.
// ---------------------------------------------------------------------------

describe("VersionRow — the row leads with the actor (epic #406)", () => {
  it("opens with who did what, with the name bold and the verb not", () => {
    renderRow({ ...baseItem, principal: "Dana Whitfield", whatChanged: "Edited plan.md" });
    // The name leads the sentence…
    expect(actorText().startsWith("Dana Whitfield")).toBe(true);
    // …and it is the bold half.
    expect(actorBold()).toBe("Dana Whitfield");
    // The change is in the same sentence, not on a line of its own.
    expect(actorText()).toContain("edited plan.md");
  });

  it("puts the time, the ordinal and the current marker on the kicker", () => {
    render(
      <ul role="list">
        <VersionRow {...baseProps(baseItem)} isCurrent={true} ordinal={41} />
      </ul>
    );
    expect(screen.getByText("2 hours ago")).toBeTruthy();
    expect(screen.getByText("v41")).toBeTruthy();
    expect(screen.getByText("Current")).toBeTruthy();
  });

  it("omits the version number entirely when the ordinal is unknown — never a placeholder", () => {
    render(
      <ul role="list">
        <VersionRow {...baseProps(baseItem)} ordinal={null} />
      </ul>
    );
    expect(document.querySelector("[data-dm-history-ordinal]")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(/\bv\d|v\?/);
  });

  it("never bolds a name for an event that no person performed", () => {
    renderRow({
      ...baseItem,
      principal: "DraftMesh Sync",
      attribution: "system",
    });
    expect(actorText()).toBe("DraftMesh Sync pulled remote changes");
    expect(actorBold()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Per-row attribution (issue #207 B/C)
//
// Before this, the panel said "attribution is self-asserted" ONCE for the whole
// list, and the only row that carried any marking was the account-less guest —
// the exact inverse of what a reader needs. Assurance is a property of the ROW.
// ---------------------------------------------------------------------------

const GUEST_ID = "gl_01LINK00000000000000000000_n0nce";

describe("VersionRow — per-row attribution (issue #207)", () => {
  it("marks a guest row unverified using the gl_ id, not the name", () => {
    renderRow({
      ...baseItem,
      principal: "A visitor",
      principalKind: "user",
      principalId: GUEST_ID,
      attribution: "guest",
    });
    const badge = screen.getByLabelText("guest, unverified");
    expect(badge.textContent).toBe("Guest · unverified");
    // The badge already says it; the row must not stutter a second hint.
    expect(document.querySelector("[data-dm-history-attribution]")).toBeNull();
  });

  it("badges a verified-account row as human and says so ONLY on the cloud host", () => {
    // The bug: a cloud account commit derives no kind from its email domain, so
    // Dana and Raj got no badge at all while the guest got one.
    renderRow(
      { ...baseItem, principal: "Dana", principalKind: "user", attribution: "account" },
      { verifiedAccount: true }
    );
    expect(screen.getByLabelText("human").textContent).toBe("Human");
    const hint = document.querySelector('[data-dm-history-attribution="account"]');
    expect(hint).toBeTruthy();
    expect(hint!.textContent).toContain("verified account");
  });

  it("keeps the badge but drops the verified claim on a local host", () => {
    // Issue #42 / ADR-007 §4: signed in on a LOCAL daemon is an unsigned
    // overlay over a self-asserted principal — never the word "verified".
    renderRow(
      { ...baseItem, principal: "Dana", principalKind: "user", attribution: "account" },
      { verifiedAccount: false }
    );
    expect(screen.getByLabelText("human")).toBeTruthy();
    expect(screen.queryByText(/verified account/)).toBeNull();
    expect(document.querySelector("[data-dm-history-attribution]")).toBeNull();
  });

  it("names the event, not a person, for a change that arrived on disk", () => {
    renderRow({
      ...baseItem,
      principal: "Changed on disk",
      attribution: "disk",
    });
    expect(screen.getByText("Changed on disk · unattributed")).toBeTruthy();
    // Never "by <name>" — the whole point is that no identity claimed it.
    expect(screen.queryByText(/^by /)).toBeNull();
    expect(actorBold()).toBe("");
    expect(screen.queryByLabelText("human")).toBeNull();
    expect(screen.queryByLabelText("agent")).toBeNull();
  });

  it("marks a DraftMesh-authored row as system", () => {
    renderRow({ ...baseItem, principal: "DraftMesh Sync", attribution: "system" });
    expect(actorText()).toContain("DraftMesh Sync");
    const hint = document.querySelector('[data-dm-history-attribution="system"]');
    expect(hint).toBeTruthy();
    expect(hint!.textContent).toContain("system");
    expect(screen.queryByLabelText("human")).toBeNull();
  });

  it("marks a local principal's own row self-asserted", () => {
    renderRow({
      ...baseItem,
      principal: "Sasha",
      principalKind: "user",
      principalId: "01LOCAL0000000000000000AA",
      attribution: "self-asserted",
    });
    expect(screen.getByLabelText("human")).toBeTruthy();
    expect(
      document.querySelector('[data-dm-history-attribution="self-asserted"]')!.textContent
    ).toContain("self-asserted");
  });

  it("renders an older daemon's rows exactly as before (no attribution field at all)", () => {
    renderRow({ ...baseItem, principalKind: "agent" });
    expect(actorText()).toContain("Aria");
    expect(screen.getByLabelText("agent").textContent).toBe("AI");
    expect(document.querySelector("[data-dm-history-attribution]")).toBeNull();
  });
});

describe("historyRowLabel — attribution is spoken, not only shown", () => {
  it("speaks the disk wording instead of naming the sentinel as an author", () => {
    const label = historyRowLabel(
      { ...baseItem, principal: "Changed on disk", attribution: "disk" },
      false
    );
    expect(label).toContain("Changed on disk");
    expect(label).toContain("unattributed");
    expect(label).not.toContain("by Changed on disk");
    // The visual separator must not reach a screen reader as a word.
    expect(label).not.toContain("·");
  });

  it("speaks the guest treatment, which the badge's own label cannot reach", () => {
    const label = historyRowLabel(
      { ...baseItem, principal: "A visitor", principalKind: "user", principalId: GUEST_ID, attribution: "guest" },
      false
    );
    expect(label).toContain("by A visitor");
    expect(label).toContain("guest, unverified");
  });

  it("speaks 'verified account' only when the host actually verified it", () => {
    const item: VersionHistoryItem = {
      ...baseItem,
      principal: "Dana",
      principalKind: "user",
      attribution: "account",
    };
    expect(historyRowLabel(item, false, true)).toContain("verified account");
    expect(historyRowLabel(item, false, false)).not.toContain("verified");
  });

  it("is unchanged for an older daemon's row", () => {
    expect(historyRowLabel({ ...baseItem }, false)).toBe(
      "2 hours ago, by Aria, Saved version"
    );
  });

  it("speaks the version ordinal when it is known, and nothing when it is not", () => {
    expect(historyRowLabel({ ...baseItem }, false, false, 41)).toContain("version 41");
    expect(historyRowLabel({ ...baseItem }, false, false, null)).not.toContain("version ");
  });
});

// ---------------------------------------------------------------------------
// HistoryPanel — free-tier attribution advisory (IDENT-008 placement)
//
// Product decision: the same honest-not-verified advisory shown in the
// identity affordance must ALSO appear in the version-history panel, single
// -sourced from identity-affordance.tsx (imported, never copied) so a future
// wording change updates both places at once.
// ---------------------------------------------------------------------------

function fakeDocHistoryStore(state: DocHistoryState): DocHistoryStore {
  return {
    getState: () => state,
    subscribe: () => () => {},
    open: vi.fn().mockResolvedValue(undefined),
    loadMore: vi.fn().mockResolvedValue(undefined),
    retry: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue({ result: { kind: "noop" }, token: { gen: 0 } }),
    isRollbackCurrent: () => true,
    reset: vi.fn(),
  };
}

function renderHistoryPanel(
  versions: VersionHistoryItem[],
  opts?: {
    verifiedAccount?: boolean;
    /** Non-null ⇒ the history is INCOMPLETE and no ordinal may be printed. */
    nextCursor?: string | null;
    currentContent?: string;
    request?: DaemonRequest;
    dirty?: boolean;
    /** #1185 D6: omitted ⇒ the prop is not passed (the default). */
    canRestore?: boolean;
    /** Defaults to a Markdown document. */
    path?: string;
    /** #596: the Free history window withheld older versions. */
    historyWindowStart?: string;
  }
): void {
  const store = fakeDocHistoryStore({
    status: "loaded",
    ws: "01WS0000000000000000000AA",
    path: "notes.md",
    versions,
    nextCursor: opts?.nextCursor ?? null,
    searchTruncated: false,
    ...(opts?.historyWindowStart === undefined ? {} : { historyWindowStart: opts.historyWindowStart }),
    loadingMore: false,
    loadMoreFailure: null,
  });
  const request: DaemonRequest = opts?.request ?? (vi.fn() as unknown as DaemonRequest);

  render(
    <HistoryPanel
      docHistoryStore={store}
      ws="01WS0000000000000000000AA"
      path={opts?.path ?? "notes.md"}
      dirty={opts?.dirty ?? false}
      request={request}
      onRestored={vi.fn()}
      onPreviewContent={vi.fn()}
      verifiedAccount={opts?.verifiedAccount ?? false}
      {...(opts?.currentContent === undefined ? {} : { currentContent: opts.currentContent })}
      {...(opts?.canRestore === undefined ? {} : { canRestore: opts.canRestore })}
    />
  );
}

/**
 * A store whose loaded page can be replaced in place, so a test can watch the
 * panel survive the list changing under it (a restore prepends a version).
 */
function mutableStore(versions: VersionHistoryItem[]): DocHistoryStore & {
  setVersions: (next: VersionHistoryItem[]) => void;
} {
  const listeners = new Set<() => void>();
  let state: DocHistoryState = {
    status: "loaded",
    ws: "01WS0000000000000000000AA",
    path: "notes.md",
    versions,
    nextCursor: null,
    searchTruncated: false,
    loadingMore: false,
    loadMoreFailure: null,
  };
  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open: vi.fn().mockResolvedValue(undefined),
    loadMore: vi.fn().mockResolvedValue(undefined),
    retry: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue({ result: { kind: "noop" }, token: { gen: 0 } }),
    isRollbackCurrent: () => true,
    reset: vi.fn(),
    setVersions: (next) => {
      state = { ...state, versions: next } as DocHistoryState;
      for (const l of listeners) l();
    },
  };
}

// ---------------------------------------------------------------------------
// Issue #45 T2/T3 — decisions are legible in history and filterable.
// ---------------------------------------------------------------------------

describe("VersionRow — decision rows (issue #45 T2)", () => {
  it("renders an approval as a decision, not an edit", () => {
    renderRow({ ...baseItem, whatChanged: "Edited docs/plan.md", kind: "approval", decision: "approved" });
    // The sentence says what happened — a decision, never an edit summary.
    // Phase 4: through the shared decision byline.
    expect(actorText()).toBe("Approved by Aria");
    expect(screen.queryByText("Edited docs/plan.md")).toBeNull();
    expect(document.querySelector('[data-dm-history-decision="approved"]')).toBeTruthy();
    // And the mark beside it is the decision mark, not the clock.
    expect(document.querySelector('[data-dm-history-mark="decision"]')).toBeTruthy();
  });

  it("renders a changes-requested decision distinctly", () => {
    renderRow({ ...baseItem, kind: "approval", decision: "changes_requested" });
    expect(actorText()).toBe("Changes requested by Aria");
    expect(document.querySelector('[data-dm-history-decision="changes_requested"]')).toBeTruthy();
  });

  it("degrades to the generic summary when the daemon supplies no classification", () => {
    renderRow({ ...baseItem, whatChanged: "Edited docs/plan.md" });
    expect(actorText()).toContain("edited docs/plan.md");
    expect(document.querySelector("[data-dm-history-decision]")).toBeNull();
    expect(document.querySelector('[data-dm-history-mark="event"]')).toBeTruthy();
  });

  it("speaks the decision in the accessible row label", () => {
    const label = historyRowLabel(
      { ...baseItem, kind: "approval", decision: "approved" },
      false
    );
    expect(label).toContain("Approved this version");
    expect(label).not.toContain("Saved version");
  });
});

describe("HistoryPanel — All / Decisions filter (issue #45 T3, rebuilt for #406)", () => {
  const edit = (id: string): VersionHistoryItem => ({ ...baseItem, versionId: id });
  const approval = (id: string): VersionHistoryItem => ({
    ...baseItem,
    versionId: id,
    kind: "approval",
    decision: "approved",
  });

  it("narrows to decision rows and restores the full list on toggle-off", () => {
    renderHistoryPanel([edit("v3"), approval("v2"), edit("v1")]);
    const toggle = screen.getByRole("button", { name: /Switch to decisions only/ });

    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    fireEvent.click(toggle);
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(document.querySelector('[data-dm-history-decision="approved"]')).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Switch to all versions/ }));
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("is a two-button segmented control whose pressed state names the current view", () => {
    renderHistoryPanel([edit("v2"), approval("v1")]);
    const group = screen.getByRole("group", { name: "History filter" });
    expect(group).toBeTruthy();
    const all = screen.getByRole("button", { name: /Switch to all versions/ });
    const decisions = screen.getByRole("button", { name: /Switch to decisions only/ });
    expect(all.getAttribute("aria-pressed")).toBe("true");
    expect(decisions.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(decisions);
    expect(all.getAttribute("aria-pressed")).toBe("false");
    expect(decisions.getAttribute("aria-pressed")).toBe("true");
  });

  it("filtering never re-crowns a decision row as the current version", () => {
    // v3 (an edit) is current; filtering it out must not make v2 "Current".
    renderHistoryPanel([edit("v3"), approval("v2"), edit("v1")]);
    fireEvent.click(screen.getByRole("button", { name: /Switch to decisions only/ }));
    expect(screen.queryByText("Current")).toBeNull();
  });

  it("offers no filter at all on a document nobody has decided on", () => {
    // ADR-007's absence-not-disablement rule: a control that could only ever
    // empty the list teaches the reader the feature does not work. The old
    // behaviour was a always-present "Show: All versions" button plus an empty
    // -state sentence; both are gone.
    renderHistoryPanel([edit("v2"), edit("v1")]);
    expect(screen.queryByRole("group", { name: "History filter" })).toBeNull();
    expect(document.querySelector("[data-dm-history-decisions-toggle]")).toBeNull();
    expect(screen.queryByText(/No decisions recorded/)).toBeNull();
    // The rows themselves are unaffected.
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });
});

describe("HistoryPanel — Text changes and Annotations (#740 D6) and on vN (D1/D4)", () => {
  const text = (id: string): VersionHistoryItem => ({ ...baseItem, versionId: id, textChange: true });
  const note = (id: string): VersionHistoryItem => ({
    ...baseItem,
    versionId: id,
    whatChanged: "Commented on notes.md",
    textChange: false,
  });
  const approval = (id: string): VersionHistoryItem => ({
    ...baseItem,
    versionId: id,
    kind: "approval",
    decision: "approved",
    textChange: false,
  });
  const ordinals = (): string[] =>
    [...document.querySelectorAll("[data-dm-history-ordinal]")].map((el) => el.textContent ?? "");

  it("offers All · Text changes · Annotations · Decisions on a fully flagged list holding both kinds", () => {
    renderHistoryPanel([approval("a4"), note("c3"), text("t2"), text("t1")]);
    const group = screen.getByRole("group", { name: "History filter" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "All",
      "Text changes",
      "Annotations",
      "Decisions",
    ]);
  });

  it("Text changes hides comment and decision rows without renumbering", () => {
    renderHistoryPanel([approval("a4"), note("c3"), text("t2"), text("t1")]);
    // Two texts; the comment and the sign-off sit on the second.
    expect(ordinals()).toEqual(["on v2", "on v2", "v2", "v1"]);
    fireEvent.click(screen.getByRole("button", { name: "Switch to text changes only" }));
    expect(ordinals()).toEqual(["v2", "v1"]);
    fireEvent.click(screen.getByRole("button", { name: "Switch to annotations only" }));
    expect(ordinals()).toEqual(["on v2", "on v2"]);
    expect(screen.getByRole("button", { name: "Switch to annotations only" }).getAttribute("aria-pressed")).toBe(
      "true"
    );
  });

  it("drops the text split when any item lacks the flag, keeping Decisions", () => {
    renderHistoryPanel([approval("a3"), note("c2"), { ...baseItem, versionId: "old1" }]);
    expect(screen.queryByRole("button", { name: "Switch to text changes only" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Switch to annotations only" })).toBeNull();
    expect(screen.getByRole("button", { name: /Switch to decisions only/ })).toBeTruthy();
  });

  it("offers the split alone on a document nobody has decided on", () => {
    renderHistoryPanel([note("c2"), text("t1")]);
    expect(screen.getByRole("button", { name: "Switch to text changes only" })).toBeTruthy();
    expect(document.querySelector("[data-dm-history-decisions-toggle]")).toBeNull();
  });

  it("an annotation row reads on vN, and the approval row and the chip show the same number", () => {
    const versions = [approval("a4"), note("c3"), text("t2"), text("t1")];
    renderHistoryPanel(versions);
    const rows = [...document.querySelectorAll("[data-dm-history-ordinal]")];
    expect(rows[0]!.textContent).toBe("on v2");
    expect(rows[0]!.getAttribute("data-dm-history-ordinal")).toBe("2");
    // The chip numbers the approval's PIN (the document's version before the
    // approval write, here the comment); History numbers the approval's own
    // row. One rule, one number.
    expect(approvalVersionOrdinal(versions, true, "c3")).toBe(2);
    expect(approvalVersionOrdinal(versions, true, "a4")).toBe(2);
    // The row label speaks it, and no row carries a same-text clause.
    expect(screen.getAllByRole("button", { name: /, on version 2$/ })).toHaveLength(2);
    expect(screen.getByRole("button", { name: /Saved version, version 2$/ })).toBeTruthy();
    expect(document.querySelector("[data-dm-history-same-text]")).toBeNull();
  });

  it("#596: a list a history window cut short numbers as the host does and ends with one neutral line", () => {
    // The doc has v1 (withheld by the store's window), v2 and v3. The page
    // ends with a null cursor, so counting it would call v3 "v2".
    const numbered = (item: VersionHistoryItem, n: number): VersionHistoryItem => ({ ...item, versionOrdinal: n });
    renderHistoryPanel([numbered(note("c3"), 3), numbered(text("t3"), 3), numbered(text("t2"), 2)], {
      historyWindowStart: "2026-08-14T00:00:00.000Z",
    });
    expect(ordinals()).toEqual(["on v3", "v3", "v2"]);
    expect(screen.getByText("Older versions aren't shown here.")).toBeTruthy();
    expect(screen.queryByText("That's the full history.")).toBeNull();
    const shown = document.body.textContent ?? "";
    expect(shown).not.toMatch(/Free/);
    expect(shown.replace(/plan\.md/g, "")).not.toMatch(/plan/i);
    expect(shown).not.toMatch(/\$|per month|\/mo/);
  });

  it("#596: a windowed list the host did not number prints no number rather than counting the window", () => {
    renderHistoryPanel([text("t3"), text("t2")], { historyWindowStart: "2026-08-14T00:00:00.000Z" });
    expect(ordinals()).toEqual([]);
  });

  it("Dana's eight annotation writes show v1 once, and Text changes shows one row", () => {
    renderHistoryPanel([
      note("c8"), note("c7"), note("c6"), note("c5"), note("c4"), note("c3"), note("c2"), note("c1"), text("t1"),
    ]);
    expect(ordinals()).toEqual(["on v1", "on v1", "on v1", "on v1", "on v1", "on v1", "on v1", "on v1", "v1"]);
    fireEvent.click(screen.getByRole("button", { name: "Switch to text changes only" }));
    expect(ordinals()).toEqual(["v1"]);
  });

  it("prints no number on an incomplete or partly flagged history", () => {
    renderHistoryPanel([approval("a4"), note("c3"), text("t2"), text("t1")], { nextCursor: "more" });
    expect(ordinals()).toEqual([]);
    cleanup();
    // One item from an older host: omitted everywhere, never mixed (I4).
    renderHistoryPanel([{ ...approval("a2"), textChange: undefined }, text("t1")]);
    expect(ordinals()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Sync runs collapse (epic #406 Phase 2)
// ---------------------------------------------------------------------------

describe("HistoryPanel — a run of sync versions is one row until it is opened", () => {
  const sync = (id: string, when: string): VersionHistoryItem => ({
    versionId: id,
    when,
    whatChanged: "Saved version",
    principal: "DraftMesh Sync",
    attribution: "system",
    textChange: true,
  });
  const edit = (id: string, when: string): VersionHistoryItem => ({
    ...baseItem,
    versionId: id,
    when,
    textChange: true,
  });

  const run = [
    edit("v5", "2h"),
    sync("v4", "4h"),
    sync("v3", "5h"),
    sync("v2", "Sep 12"),
    edit("v1", "Sep 10"),
  ];

  it("collapses the run, says how many and over what span, and expands in place", () => {
    renderHistoryPanel(run);

    // 2 version rows + 1 collapsed group row.
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    const toggle = screen.getByRole("button", { name: /3 sync updates/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("4h – Sep 12 · v4–v2 · Expand")).toBeTruthy();

    fireEvent.click(toggle);

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // The three members are now listed under it — folded, never hidden.
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
    expect(screen.getAllByText("DraftMesh Sync pulled remote changes")).toHaveLength(3);
    expect(screen.getByText("4h – Sep 12 · v4–v2 · Collapse")).toBeTruthy();
  });

  it("a run that only annotated one text reads on vN, and its members do too (#740 D4)", () => {
    const quiet = run.map((item) => (item.attribution === "system" ? { ...item, textChange: false } : item));
    renderHistoryPanel(quiet);
    // v1 is the first text; the three sync versions annotated it; v5 is the second.
    const toggle = screen.getByRole("button", { name: /3 sync updates/ });
    expect(screen.getByText("4h – Sep 12 · on v1 · Expand")).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByText("4h · on v1")).toBeTruthy();
    expect(
      [...document.querySelectorAll("[data-dm-history-ordinal]")].map((el) => el.textContent)
    ).toEqual(["v2", "v1"]);
  });

  it("leaves a lone sync version as an ordinary row", () => {
    renderHistoryPanel([edit("v3", "2h"), sync("v2", "4h"), edit("v1", "5h")]);
    expect(screen.queryByRole("button", { name: /sync updates/ })).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("hides sync groups under the Decisions filter", () => {
    const approval: VersionHistoryItem = {
      ...baseItem,
      versionId: "v0",
      when: "Sep 9",
      kind: "approval",
      decision: "approved",
    };
    renderHistoryPanel([...run, approval]);

    fireEvent.click(screen.getByRole("button", { name: /Switch to decisions only/ }));

    expect(screen.queryByRole("button", { name: /sync updates/ })).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("omits the version range while the history is still incomplete", () => {
    renderHistoryPanel(run, { nextCursor: "opaque-cursor" });
    expect(screen.getByText("4h – Sep 12 · Expand")).toBeTruthy();
    expect(document.querySelector("[data-dm-history-ordinal]")).toBeNull();
  });
});

describe("HistoryPanel — local editing groups (#604)", () => {
  const edit = (
    id: string,
    createdAt: string,
    over?: Partial<VersionHistoryItem>
  ): VersionHistoryItem => ({
    ...baseItem,
    versionId: id,
    when: createdAt,
    createdAt,
    whatChanged: "Edited notes.md",
    principal: "Maya Chen",
    principalId: "01MAYA",
    attribution: "account",
    plainEdit: true,
    textChange: true,
    ...over,
  });

  const run = [
    edit("v3", "2026-09-20T09:05:00.000Z"),
    edit("v2", "2026-09-20T09:02:00.000Z"),
    edit("v1", "2026-09-20T09:00:00.000Z"),
  ];

  it("collapses the session with Current and expands every exact version action", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ content: "old bytes" }),
    }) as unknown as DaemonRequest;
    renderHistoryPanel(run, { request, currentContent: "current bytes" });

    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    const toggle = screen.getByRole("button", { name: /Maya Chen made 3 edits/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Current");

    fireEvent.click(toggle);
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const memberButtons = screen.getAllByRole("button").filter((button) =>
      button.getAttribute("aria-label")?.includes("version")
    );
    expect(memberButtons).toHaveLength(3);
    await act(async () => { fireEvent.click(memberButtons[2]!); });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(request).toHaveBeenCalledWith(expect.stringContaining("versionId=v1"));
    expect(screen.getByRole("button", { name: "Restore version" })).toBeTruthy();
  });

  it("excludes editing groups from the Decisions view", () => {
    const approval: VersionHistoryItem = {
      ...baseItem,
      versionId: "decision",
      kind: "approval",
      decision: "approved",
    };
    renderHistoryPanel([...run, approval]);
    fireEvent.click(screen.getByRole("button", { name: /Switch to decisions only/ }));
    expect(screen.queryByRole("button", { name: /made 3 edits/ })).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("keeps the guest and unverified cue visible while the group is collapsed", () => {
    const guestRun = [
      edit("g2", "2026-09-20T09:05:00.000Z", {
        principal: "Outside reviewer",
        principalId: "gl_01LINK_nonce",
        principalKind: "user",
        attribution: "guest",
      }),
      edit("g1", "2026-09-20T09:02:00.000Z", {
        principal: "Outside reviewer",
        principalId: "gl_01LINK_nonce",
        principalKind: "user",
        attribution: "guest",
      }),
    ];
    renderHistoryPanel(guestRun);

    expect(screen.getByRole("button", { name: /Outside reviewer made 2 edits/ })).toBeTruthy();
    expect(screen.getByLabelText("guest, unverified").textContent).toBe("Guest · unverified");
  });
});

// ---------------------------------------------------------------------------
// Ordinals (epic #406) — counted from the oldest, omitted when unknowable.
// ---------------------------------------------------------------------------

describe("HistoryPanel — version ordinals", () => {
  const item = (id: string): VersionHistoryItem => ({ ...baseItem, versionId: id, textChange: true });

  it("numbers every row from the oldest once the whole history is loaded", () => {
    renderHistoryPanel([item("v3"), item("v2"), item("v1")]);
    expect(
      Array.from(document.querySelectorAll("[data-dm-history-ordinal]")).map(
        (n) => n.textContent
      )
    ).toEqual(["v3", "v2", "v1"]);
  });

  it("omits every ordinal while the history is incomplete — never guesses from the loaded page", () => {
    renderHistoryPanel([item("v3"), item("v2")], { nextCursor: "opaque-cursor" });
    expect(document.querySelectorAll("[data-dm-history-ordinal]")).toHaveLength(0);
    expect(document.body.textContent ?? "").not.toMatch(/\bv\d/);
  });
});

// ---------------------------------------------------------------------------
// Selection: preview, compare, restore (epic #406 Phase 2)
// ---------------------------------------------------------------------------

describe("HistoryPanel — a selected prior version offers compare and restore", () => {
  const CURRENT = "Theo meets DraftMesh as an MCP server.\nUnchanged line.";
  const OLD = "Theo meets DraftMesh through the shim.\nUnchanged line.";

  const item = (id: string): VersionHistoryItem => ({ ...baseItem, versionId: id, textChange: true });

  function requestReturning(content: string): DaemonRequest {
    return vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ content }),
    }) as unknown as DaemonRequest;
  }

  async function selectSecondRow(): Promise<void> {
    const rows = screen.getAllByRole("listitem");
    const button = rows[1]!.querySelector("button")!;
    await act(async () => {
      fireEvent.click(button);
    });
  }

  it("offers both verbs on a selected non-current row", async () => {
    renderHistoryPanel([item("v2"), item("v1")], {
      currentContent: CURRENT,
      request: requestReturning(OLD),
    });
    await selectSecondRow();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Compare with current" })).toBeTruthy();
    });
    // "Restore…" reads as the board prints it, but keeps the accessible name
    // every existing caller (and every existing test) asks for.
    const restore = screen.getByRole("button", { name: "Restore version" });
    expect(restore.textContent).toBe("Restore…");
  });

  it("opens the compare dialog with the changed words marked, and closes it on Escape", async () => {
    renderHistoryPanel([item("v2"), item("v1")], {
      currentContent: CURRENT,
      request: requestReturning(OLD),
    });
    await selectSecondRow();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Compare with current" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Compare with current" }));

    const dialog = screen.getByRole("dialog", { name: "v1 compared with current" });
    expect(dialog).toBeTruthy();
    const dels = Array.from(document.querySelectorAll("del.dm-suggest-del"))
      .map((n) => n.textContent ?? "")
      .join(" ");
    const inses = Array.from(document.querySelectorAll("ins.dm-suggest-ins"))
      .map((n) => n.textContent ?? "")
      .join(" ");
    expect(dels).toContain("through the shim");
    expect(inses).toContain("as an MCP server");

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the dialog's restore verb closes it and hands off to the ROW's two-step confirm", async () => {
    // The seam neither file's own suite crosses: the dialog only calls back,
    // and the row only receives. A second aria-modal here would break the
    // global shortcut gate (see version-compare.tsx's header note).
    renderHistoryPanel([item("v2"), item("v1")], {
      currentContent: CURRENT,
      request: requestReturning(OLD),
    });
    await selectSecondRow();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Compare with current" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Compare with current" }));
    fireEvent.click(screen.getByRole("button", { name: "Restore this version…" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByText("Restore this version? It becomes the new current — nothing is erased.")
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("collapsing state follows the group, not its position, so a prepended version cannot swap it", () => {
    const sync = (id: string, when: string): VersionHistoryItem => ({
      versionId: id,
      when,
      whatChanged: "Saved version",
      principal: "DraftMesh Sync",
      attribution: "system",
    });
    const before = [item("v5"), sync("v4", "4h"), sync("v3", "5h"), item("v1")];
    const store = mutableStore(before);
    render(
      <HistoryPanel
        docHistoryStore={store}
        ws="01WS0000000000000000000AA"
        path="notes.md"
        dirty={false}
        request={vi.fn() as unknown as DaemonRequest}
        onRestored={vi.fn()}
        onPreviewContent={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /2 sync updates/ }));
    expect(
      screen.getByRole("button", { name: /2 sync updates/ }).getAttribute("aria-expanded")
    ).toBe("true");

    // A restore prepends a version: every index shifts, the group's ids do not.
    act(() => {
      store.setVersions([item("v6"), ...before]);
    });

    expect(
      screen.getByRole("button", { name: /2 sync updates/ }).getAttribute("aria-expanded")
    ).toBe("true");
  });

  it("offers no compare at all when the host supplied no current content", async () => {
    renderHistoryPanel([item("v2"), item("v1")], { request: requestReturning(OLD) });
    await selectSecondRow();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Restore version" })).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Compare with current" })).toBeNull();
  });

  it("keeps the two-step restore confirm behind the Restore… link", async () => {
    renderHistoryPanel([item("v2"), item("v1")], { request: requestReturning(OLD) });
    await selectSecondRow();

    const restore = await screen.findByRole("button", { name: "Restore version" });
    fireEvent.click(restore);

    expect(
      screen.getByText("Restore this version? It becomes the new current — nothing is erased.")
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Restore version" }).textContent).toBe("Restore…");
  });

  it("blocks restore while the buffer is dirty, and offers no restore control at all", async () => {
    renderHistoryPanel([item("v2"), item("v1")], {
      dirty: true,
      currentContent: CURRENT,
      request: requestReturning(OLD),
    });
    await selectSecondRow();

    expect(screen.getByText("Save your edits first to restore a version")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore version" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Compare with current" })).toBeNull();
  });

  // #1185 D6: the server refuses a rollback below `edit`, so a reader who
  // cannot edit is never offered the verb — but still compares.
  it("canRestore={false}: Compare stays, Restore is gone from the row and the compare dialog", async () => {
    renderHistoryPanel([item("v2"), item("v1")], {
      currentContent: CURRENT,
      request: requestReturning(OLD),
      canRestore: false,
    });
    await selectSecondRow();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Compare with current" })).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Restore version" })).toBeNull();
    expect(screen.queryByText("Restore…")).toBeNull();
    expect(screen.queryByText("Save your edits first to restore a version")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Compare with current" }));
    const dialog = screen.getByRole("dialog", { name: "v1 compared with current" });
    expect(dialog).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore this version…" })).toBeNull();
  });

  it("canRestore={false} with no current content offers no row action at all", async () => {
    renderHistoryPanel([item("v2"), item("v1")], { request: requestReturning(OLD), canRestore: false });
    await selectSecondRow();
    // Give the preview fetch a turn to land, then confirm nothing appeared.
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: "Restore version" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Compare with current" })).toBeNull();
  });

  it("an omitted canRestore keeps today's behaviour (both verbs, dialog restore)", async () => {
    renderHistoryPanel([item("v2"), item("v1")], {
      currentContent: CURRENT,
      request: requestReturning(OLD),
    });
    await selectSecondRow();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Compare with current" })).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "Restore version" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Compare with current" }));
    expect(screen.getByRole("button", { name: "Restore this version…" })).toBeTruthy();
  });

  it("offers neither verb on the current version", async () => {
    renderHistoryPanel([item("v2"), item("v1")], {
      currentContent: CURRENT,
      request: requestReturning(OLD),
    });
    const rows = screen.getAllByRole("listitem");
    await act(async () => {
      fireEvent.click(rows[0]!.querySelector("button")!);
    });
    expect(screen.queryByRole("button", { name: "Restore version" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Compare with current" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #741 D14: compare the text only, per version, opening at the change
// ---------------------------------------------------------------------------

describe("HistoryPanel — #741 D14 text-only compare and What changed in vN", () => {
  const MARKER = (() => {
    const ser = serializeMarker({
      type: "comment",
      id: "c1",
      author: "Kenji",
      status: "open",
      replies: [],
      anchor: "tolerance",
      spliceByteOffset: 0,
      payload: { text: "check this" },
    });
    if (!ser.ok) throw new Error(`test setup: ${ser.error}`);
    return ser.marker;
  })();
  const item = (id: string): VersionHistoryItem => ({ ...baseItem, versionId: id, textChange: true });

  /** Answers each `?versionId=` read with that version's content; counts calls per id. */
  function versionedRequest(contents: Record<string, string>): {
    request: DaemonRequest;
    calls: string[];
  } {
    const calls: string[] = [];
    const request = vi.fn(async (url: string) => {
      const id = new URL(url, "http://x").searchParams.get("versionId");
      if (id !== null) calls.push(id);
      const content = id === null ? undefined : contents[id];
      return content === undefined
        ? { ok: false, status: 404, json: async () => ({}) }
        : { ok: true, json: async () => ({ content }) };
    }) as unknown as DaemonRequest;
    return { request, calls };
  }

  async function selectRow(n: number): Promise<void> {
    const rows = screen.getAllByRole("listitem");
    await act(async () => {
      fireEvent.click(rows[n]!.querySelector("button")!);
    });
  }

  it("compare strips markers on both sides", async () => {
    const OLD = `The tolerance is ±0.10 mm.\n${MARKER}\nUnchanged line.`;
    const CURRENT = "The tolerance is ±0.05 mm.\nUnchanged line.";
    const { request } = versionedRequest({ v1: OLD });
    renderHistoryPanel([item("v2"), item("v1")], { currentContent: CURRENT, request });
    await selectRow(1);
    fireEvent.click(await screen.findByRole("button", { name: "Compare with current" }));

    const dialog = screen.getByRole("dialog", { name: "v1 compared with current" });
    expect(dialog.textContent).not.toContain("@draftmesh");
    expect(dialog.textContent).toContain("Comments and sign-offs are left out; only the text is compared.");
    expect(dialog.querySelector("[data-dm-history-compare-same]")).toBeNull();
    const dels = Array.from(dialog.querySelectorAll("del")).map((n) => n.textContent).join(" ");
    expect(dels).toContain("10");
  });

  it("a comments-only version says the text is the same", async () => {
    const CURRENT = `The tolerance is ±0.10 mm.\n${MARKER}\nUnchanged line.`;
    const { request } = versionedRequest({ v1: "The tolerance is ±0.10 mm.\nUnchanged line." });
    renderHistoryPanel([item("v2"), item("v1")], { currentContent: CURRENT, request });
    await selectRow(1);
    fireEvent.click(await screen.findByRole("button", { name: "Compare with current" }));

    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("[data-dm-history-compare-same]")?.textContent).toBe(
      "The text is the same. This version changed comments or sign-offs only."
    );
    // Nothing to step through.
    expect(dialog.querySelector("[data-dm-compare-stepper]")).toBeNull();
  });

  it("a format without markers is compared as it stands", async () => {
    const OLD = '{"note": "<!-- @draftmesh{} -->", "n": 1}';
    const { request } = versionedRequest({ v1: OLD });
    renderHistoryPanel([item("v2"), item("v1")], {
      currentContent: '{"note": "<!-- @draftmesh{} -->", "n": 2}',
      request,
      path: "data/config.json",
    });
    await selectRow(1);
    fireEvent.click(await screen.findByRole("button", { name: "Compare with current" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("@draftmesh");
    expect(dialog.querySelector("[data-dm-history-compare-scope]")).toBeNull();
  });

  it("What changed in vN compares with the previous row", async () => {
    const { request, calls } = versionedRequest({
      v3: "Alpha.\nBeta three.\nGamma.",
      v2: "Alpha.\nBeta two.\nGamma.",
      v1: "Alpha.\nBeta one.\nGamma.",
    });
    renderHistoryPanel([item("v3"), item("v2"), item("v1")], { currentContent: "Alpha.\nBeta three.\nGamma.", request });
    await selectRow(1);
    fireEvent.click(await screen.findByRole("button", { name: "What changed in v2" }));

    const dialog = await screen.findByRole("dialog", { name: "What changed in v2" });
    // v1 on the left, v2 on the right — never the current version.
    const dels = Array.from(dialog.querySelectorAll("del")).map((n) => n.textContent).join(" ");
    const inses = Array.from(dialog.querySelectorAll("ins")).map((n) => n.textContent).join(" ");
    expect(dels).toContain("one");
    expect(inses).toContain("two");
    expect(dialog.textContent).not.toContain("three");
    expect(dialog.textContent).toContain("v1");
    // The newer side reused the row's preview fetch; only the predecessor was read again.
    expect(calls.filter((id) => id === "v2")).toHaveLength(1);
    expect(calls.filter((id) => id === "v1")).toHaveLength(1);
    // Read-only: no Restore verb on this comparison.
    expect(screen.queryByRole("button", { name: "Restore this version…" })).toBeNull();

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the current row offers What changed, fetched by its own id; the oldest row offers none", async () => {
    const { request, calls } = versionedRequest({ v2: "New text.", v1: "Old text." });
    renderHistoryPanel([item("v2"), item("v1")], { currentContent: "Unsaved buffer.", request });
    await selectRow(0);
    fireEvent.click(await screen.findByRole("button", { name: "What changed in v2" }));
    const dialog = await screen.findByRole("dialog", { name: "What changed in v2" });
    expect(dialog.textContent).toContain("New");
    expect(dialog.textContent).not.toContain("Unsaved buffer");
    expect(calls).toEqual(expect.arrayContaining(["v2", "v1"]));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    await selectRow(1);
    await screen.findByRole("button", { name: "Restore version" });
    expect(screen.queryByRole("button", { name: /What changed/ })).toBeNull();
  });

  it("omits the number when the history is incomplete, and fails inline without a dialog", async () => {
    const { request } = versionedRequest({ v2: "Two." });
    renderHistoryPanel([item("v2"), item("v1")], { currentContent: "Two.", request, nextCursor: "more" });
    await selectRow(0);
    fireEvent.click(await screen.findByRole("button", { name: "What changed in this version" }));
    await waitFor(() => {
      expect(document.querySelector("[data-dm-what-changed-failed]")?.textContent).toBe(
        "Could not load the version before this one."
      );
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the dialog opens at the first change and Next moves to the second", async () => {
    const lines = (a: string, b: string): string =>
      ["One.", a, "Three.", "Four.", "Five.", b, "Seven."].join("\n");
    const { request } = versionedRequest({ v1: lines("Two.", "Six.") });
    renderHistoryPanel([item("v2"), item("v1")], { currentContent: lines("Two!", "Six!"), request });
    await selectRow(1);
    fireEvent.click(await screen.findByRole("button", { name: "Compare with current" }));

    const dialog = screen.getByRole("dialog");
    const position = dialog.querySelector("[data-dm-compare-position]")!;
    expect(position.textContent).toBe("Change 1 of 2");
    const active = (): string =>
      Array.from(dialog.querySelectorAll('[data-dm-compare-active="true"] [data-dm-compare-side="current"] ins'))
        .map((n) => n.textContent)
        .join("|");
    expect(active()).toBe("Two!");
    const previous = screen.getByRole("button", { name: "Previous change" });
    // aria-disabled, never disabled: a focused stepper must keep focus.
    expect(previous.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(previous);
    expect(position.textContent).toBe("Change 1 of 2");

    fireEvent.click(screen.getByRole("button", { name: "Next change" }));
    expect(position.textContent).toBe("Change 2 of 2");
    expect(active()).toBe("Six!");
    const next = screen.getByRole("button", { name: "Next change" }) as HTMLButtonElement;
    expect(next.getAttribute("aria-disabled")).toBe("true");
    expect(next.disabled).toBe(false);

    fireEvent.click(previous);
    expect(position.textContent).toBe("Change 1 of 2");
  });

  it("keeps the reader's place when the current side re-diffs underneath", async () => {
    const lines = (a: string, b: string): string => ["One.", a, "Three.", "Four.", "Five.", b, "Seven."].join("\n");
    const store = fakeDocHistoryStore({
      status: "loaded",
      ws: "01WS0000000000000000000AA",
      path: "notes.md",
      versions: [item("v2"), item("v1")],
      nextCursor: null,
      searchTruncated: false,
      loadingMore: false,
      loadMoreFailure: null,
    });
    const { request } = versionedRequest({ v1: lines("Two.", "Six.") });
    const props = {
      docHistoryStore: store,
      ws: "01WS0000000000000000000AA",
      path: "notes.md",
      dirty: false,
      request,
      onRestored: vi.fn(),
      onPreviewContent: vi.fn(),
    };
    const { rerender } = render(<HistoryPanel {...props} currentContent={lines("Two!", "Six!")} />);
    await selectRow(1);
    fireEvent.click(await screen.findByRole("button", { name: "Compare with current" }));
    fireEvent.click(screen.getByRole("button", { name: "Next change" }));
    const position = (): string | null | undefined =>
      document.querySelector("[data-dm-compare-position]")?.textContent;
    expect(position()).toBe("Change 2 of 2");
    // An agent saves: the current side moves, the reader stays on change 2.
    rerender(<HistoryPanel {...props} currentContent={lines("Two?", "Six?")} />);
    expect(position()).toBe("Change 2 of 2");
    // Fewer changes than the reader's place: clamped, never "Change 2 of 1".
    rerender(<HistoryPanel {...props} currentContent={lines("Two!", "Six.")} />);
    expect(position()).toBe("1 change");
  });

  it("a What changed still loading never opens over a Compare opened meanwhile", async () => {
    let releaseOlder: (() => void) | null = null;
    const request = vi.fn(async (url: string) => {
      const id = new URL(url, "http://x").searchParams.get("versionId");
      if (id === "v1") {
        await new Promise<void>((resolve) => {
          releaseOlder = resolve;
        });
        return { ok: true, json: async () => ({ content: "Old." }) };
      }
      return { ok: true, json: async () => ({ content: "Middle." }) };
    }) as unknown as DaemonRequest;
    renderHistoryPanel([item("v3"), item("v2"), item("v1")], { currentContent: "New.", request });
    await selectRow(1);
    fireEvent.click(await screen.findByRole("button", { name: "What changed in v2" }));
    fireEvent.click(screen.getByRole("button", { name: "Compare with current" }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    await act(async () => {
      releaseOlder?.();
      await Promise.resolve();
    });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "v2 compared with current" })).toBeTruthy();
  });

  it("Restore stays on History's compare only", async () => {
    const { request } = versionedRequest({ v2: "B.", v1: "A." });
    renderHistoryPanel([item("v2"), item("v1")], { currentContent: "B.", request });
    await selectRow(1);
    fireEvent.click(await screen.findByRole("button", { name: "Compare with current" }));
    expect(screen.getByRole("button", { name: "Restore this version…" })).toBeTruthy();
  });
});

describe("HistoryPanel — tier-aware attribution advisory (IDENT-008 placement, issue #42)", () => {
  it("renders the advisory text, screen-reader reachable and not inside a link/button", () => {
    renderHistoryPanel([{ ...baseItem, versionId: "v1" }]);

    const node = screen.getByText(/self-asserted, not verified/i);
    expect(node).toBeTruthy();
    expect(node.closest("button")).toBeNull();
    expect(node.closest("a")).toBeNull();
  });

  it("unverified (default, e.g. free/local or signed-in local host): shows the self-asserted line", () => {
    // verifiedAccount is false for the free/local tier AND for a signed-in LOCAL
    // host (unsigned account overlay) — both keep the honest line (issue #42).
    renderHistoryPanel([{ ...baseItem, versionId: "v1" }]);
    expect(screen.getByText(/self-asserted, not verified/i)).toBeTruthy();
    expect(screen.queryByText(/verified account/i)).toBeNull();
  });

  it("verified (cloud host): credits the verified account and drops the blanket free-tier line", () => {
    renderHistoryPanel([{ ...baseItem, versionId: "v1" }], { verifiedAccount: true });
    expect(screen.getByText(/verified account/i)).toBeTruthy();
    // The blanket "self-asserted, not verified" verdict must NOT be shown to a
    // verified account user (Dana's blocker, issue #42).
    expect(screen.queryByText(/attribution is self-asserted, not verified/i)).toBeNull();
  });

  it("verified (cloud host): still names the unverified-name caveat — never over-claims the mixed history", () => {
    // Priya's evidence-pack panel: older rows stay self-asserted forever
    // (ADR-007 §4), so the account copy must keep saying so (Option A
    // rejected). #1647 put the caveat in plain words: "a name nobody verified".
    renderHistoryPanel([{ ...baseItem, versionId: "v1" }], { verifiedAccount: true });
    const t = screen.getByText(/verified account/i).textContent!;
    expect(t.toLowerCase()).toContain("older versions may carry a name nobody verified");
  });

  it("never positively claims attribution is 'verified'", () => {
    renderHistoryPanel([{ ...baseItem, versionId: "v1" }]);

    const t = screen.getByText(/self-asserted, not verified/i).textContent!;
    expect(t.toLowerCase()).toContain("not verified");
    expect(/(?<!not )verified/i.test(t.replace(/not verified/gi, ""))).toBe(false);
  });

  it("renders exactly once for the panel, not once per version row", () => {
    renderHistoryPanel([
      { ...baseItem, versionId: "v1" },
      { ...baseItem, versionId: "v2" },
      { ...baseItem, versionId: "v3" },
    ]);

    expect(screen.getAllByText(/self-asserted, not verified/i)).toHaveLength(1);
  });
});

describe("script version previews", () => {
  const source =
    "﻿#!/bin/sh\r\n# **not prose**\n<h1 data-script-heading>not HTML</h1>\r";

  it.each(["python", "shell", "css", "javascript"] as const)(
    "renders a %s prior version as exact escaped pre/code source",
    (format) => {
      render(<VersionPreviewOverlay content={source} format={format} />);

      const preview = document.querySelector("[data-dm-script-preview]");
      expect(preview?.tagName).toBe("PRE");
      expect(preview?.querySelector("code")?.textContent).toBe(source);
      expect(document.querySelector("[data-script-heading]")).toBeNull();
      expect(document.querySelector(".dm-prose")).toBeNull();
    }
  );

  it.each(["python", "shell", "css", "javascript"] as const)("uses the same literal %s renderer available to the stale-save latest preview", (format) => {
    render(<ReadOnlyDocumentContent content={source} format={format} />);

    const preview = document.querySelector("[data-dm-script-preview]");
    expect(preview?.querySelector("code")?.textContent).toBe(source);
    expect(document.querySelector("[data-script-heading]")).toBeNull();
  });

  it("preserves the existing prose renderer for markdown previews", () => {
    render(<ReadOnlyDocumentContent content="# Heading" format="markdown" />);

    expect(screen.getByRole("heading", { name: "Heading" })).toBeTruthy();
    expect(document.querySelector("[data-dm-script-preview]")).toBeNull();
  });
});

describe("VersionRow — provenance (#765)", () => {
  type Fx = keyof typeof HISTORY_FIXTURES;
  function renderFixture(id: Fx, over?: Partial<VersionRowProps>): void {
    const { item, verifiedAccount } = HISTORY_FIXTURES[id];
    render(
      <ul role="list">
        <VersionRow {...baseProps(item)} verifiedAccount={verifiedAccount} {...over} />
      </ul>
    );
  }
  const rowLabel = (): string =>
    document.querySelector("li > button[aria-label]")?.getAttribute("aria-label") ?? "";
  const bolds = (): string[] =>
    Array.from(document.querySelectorAll("[data-dm-history-actor] b")).map((b) => b.textContent ?? "");
  const hint = (): string | null =>
    document.querySelector("[data-dm-history-attribution]")?.textContent ?? null;
  const via = (): Element | null => document.querySelector("[data-dm-history-via]");
  const badge = (): string | null =>
    document.querySelector("[aria-label='agent'],[aria-label='human'],[aria-label='guest, unverified']")?.textContent ??
    null;

  it("D1: the agent on behalf of the person, both names bold, AI badge", () => {
    renderFixture("D1");
    expect(actorText()).toBe("Claude on behalf of Sasha Harper suggested an edit to plan.md");
    expect(bolds()).toEqual(["Claude", "Sasha Harper"]);
    expect(badge()).toBe("AI");
    expect(hint()).toBeNull();
    expect(via()).toBeNull();
    expect(rowLabel()).toContain("by Claude, agent, on behalf of Sasha Harper");
  });

  it("D3 / D5: a delegated decision", () => {
    renderFixture("D3");
    expect(actorText()).toBe("Claude on behalf of Sasha Harper accepted a suggestion from Dana on plan.md");
    cleanup();
    renderFixture("D5");
    expect(actorText()).toBe(
      "Release bot (API token) on behalf of Sasha Harper accepted a suggestion from Dana on plan.md"
    );
    expect(rowLabel()).toContain("by Release bot (API token), agent, on behalf of Sasha Harper");
  });

  it("L1: a local agent row says self-asserted; the same row on the cloud host does not", () => {
    renderFixture("L1");
    expect(badge()).toBe("AI");
    expect(hint()).toBe("· self-asserted");
    expect(rowLabel()).toContain("by Claude Code, agent, self-asserted");
    cleanup();
    renderFixture("L1", { verifiedAccount: true });
    expect(hint()).toBeNull();
  });

  it("L2: the recorded agent, self-asserted, via the pushing account", () => {
    renderFixture("L2");
    expect(actorText()).toBe("Claude Code suggested an edit to plan.md");
    expect(bolds()).toEqual(["Claude Code"]);
    expect(badge()).toBe("AI");
    expect(hint()).toBe("· self-asserted");
    expect(via()?.textContent).toBe("· via Sasha Harper");
    expect(rowLabel()).toContain(
      "by Claude Code, agent, self-asserted name in the file, added through Sasha Harper's account"
    );
    expect(rowLabel()).not.toContain("verified account");
  });

  it("F: the via clause and the self-asserted hint both render and never truncate", () => {
    renderFixture("F");
    expect(actorText()).toBe("Claude commented on plan.md");
    expect(hint()).toBe("· self-asserted");
    const v = via();
    expect(v?.textContent).toBe("· via Morgan Member");
    // No truncation anywhere between the via span and the row.
    for (let el: Element | null = v; el !== null && el.tagName !== "LI"; el = el.parentElement) {
      expect(el.className).not.toMatch(/\btruncate\b|line-clamp|overflow-hidden|text-ellipsis/);
    }
    expect(v?.parentElement?.className).toContain("flex-wrap");
  });

  it("U: Unattributed, muted, no badge; Copy ID only on the selected row", () => {
    renderFixture("U");
    expect(actorText()).toBe("Unattributed commented on plan.md");
    expect(bolds()).toEqual([]);
    expect(document.querySelector("[data-dm-history-unattributed]")?.textContent).toBe("Unattributed");
    expect(badge()).toBeNull();
    expect(via()?.textContent).toBe("· via Sasha Harper");
    expect(rowLabel()).toContain("Unattributed, recorded id p_old");
    expect(screen.queryByRole("button", { name: /Copy ID/ })).toBeNull();
    cleanup();
    renderFixture("U", { isSelected: true });
    expect(screen.getByRole("button", { name: "Copy ID p_old" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restore version" })).toBeTruthy();
    cleanup();
    // The current version cannot be restored but still offers the id.
    renderFixture("U", { isSelected: true, isCurrent: true, canRestore: false });
    expect(screen.getByRole("button", { name: "Copy ID p_old" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore version" })).toBeNull();
  });

  it("never offers Copy ID on a named row", () => {
    for (const id of ["D1", "L2", "H", "F"] as const) {
      renderFixture(id, { isSelected: true });
      expect(screen.queryByRole("button", { name: /Copy ID/ })).toBeNull();
      cleanup();
    }
  });

  it("P1 / P2: a human reply or answer stays the human's, verified", () => {
    renderFixture("P1");
    expect(actorText()).toBe("Sasha Harper replied to a suggestion on plan.md");
    expect(badge()).toBe("Human");
    expect(hint()).toBe("· verified account");
    expect(via()).toBeNull();
    cleanup();
    renderFixture("P2");
    expect(actorText()).toBe("Sasha Harper answered a question on plan.md");
    expect(rowLabel()).toContain("by Sasha Harper, verified account");
  });

  it("M: an agent commit keeps the agent as subject", () => {
    renderFixture("M");
    expect(actorText()).toBe("Research bot commented on plan.md");
    expect(badge()).toBe("AI");
  });

  it("an older host's item renders today's copy", () => {
    const { actor: _a, ...older } = HISTORY_FIXTURES.L2.item as VersionHistoryItem & { actor?: unknown };
    render(
      <ul role="list">
        <VersionRow {...baseProps(older)} verifiedAccount={true} />
      </ul>
    );
    expect(actorText()).toBe("Sasha Harper suggested an edit to plan.md");
    expect(badge()).toBe("Human");
    expect(hint()).toBe("· verified account");
    expect(via()).toBeNull();
    expect(rowLabel()).toContain("by Sasha Harper, verified account");
  });

  it("historyRowLabel gates 'verified account' on the host", () => {
    expect(historyRowLabel(HISTORY_FIXTURES.H.item, false, true)).toContain("by Dana, verified account");
    expect(historyRowLabel(HISTORY_FIXTURES.H.item, false, false)).not.toContain("verified");
  });
});

describe("VersionRow — pushed device attribution (#812)", () => {
  const pusher = {
    ...baseItem,
    principal: "Sasha Harper",
    principalId: "row-sasha",
    principalKind: "user" as const,
    attribution: "account" as const,
  };

  for (const width of [375, 1280]) {
    it(`renders agent, disk and decision claims truthfully at ${width}px`, () => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
      renderRow({
        ...pusher,
        whatChanged: "Edited plan.md",
        actor: {
          name: "Claude Code",
          principalId: "agent-claude",
          principalKind: "agent",
          source: "device-claim",
          claim: "agent",
        },
      }, { verifiedAccount: true });
      expect(actorText()).toBe("Claude Code edited plan.md");
      expect(document.querySelector("[data-dm-history-attribution]")?.textContent).toBe("· self-asserted");
      expect(document.querySelector("[data-dm-history-via]")?.textContent).toBe("· via Sasha Harper");
      expect(document.querySelector("li > button")?.getAttribute("aria-label")).toContain(
        "name reported by the pushing device"
      );
      cleanup();

      renderRow({
        ...pusher,
        whatChanged: "Edited plan.md",
        actor: { name: null, source: "device-claim", claim: "disk" },
      }, { verifiedAccount: true });
      expect(actorText()).toBe("Changed on disk · unattributed");
      expect(document.querySelector("[data-dm-history-attribution]")?.textContent).toBe("· unattributed");
      expect(document.querySelector("[data-dm-history-via]")?.className).not.toMatch(/truncate|overflow-hidden/);
      cleanup();

      renderRow({
        ...pusher,
        whatChanged: "Accepted a suggestion from Claude Code (agent) on plan.md",
        deviceRecorded: true,
      }, { verifiedAccount: true });
      expect(actorText()).toContain("Sasha Harper accepted a suggestion");
      expect(document.querySelector("[data-dm-history-attribution]")?.textContent).toBe(
        "· recorded on a device"
      );
      const label = document.querySelector("li > button")?.getAttribute("aria-label") ?? "";
      expect(label).toContain("recorded on a device");
      expect(label).toContain("via Sasha Harper's account");
      expect(label).not.toContain("verified account");
    });
  }
});

// ---------------------------------------------------------------------------
// #1171: a rejected suggestion keeps its wording (and the reason) in History
// ---------------------------------------------------------------------------

describe("VersionRow — a rejected suggestion keeps its wording and reason (#1171)", () => {
  const rejectItem = (decision: VersionHistoryItem["suggestionDecision"]): VersionHistoryItem => ({
    ...baseItem,
    whatChanged: "Rejected a suggestion from Claude on doc.md",
    principal: "Kenji",
    ...(decision !== undefined ? { suggestionDecision: decision } : {}),
  });

  function rowOf(item: VersionHistoryItem): { li: HTMLElement; button: HTMLElement } {
    const { container } = render(
      <ul>
        <VersionRow {...baseProps(item)} />
      </ul>
    );
    const li = container.querySelector("li") as HTMLElement;
    const button = li.querySelector("button") as HTMLElement;
    return { li, button };
  }

  it("replace: the quote struck, an arrow, the replacement; then the reason — outside the row button", () => {
    const { li, button } = rowOf(
      rejectItem({
        action: "reject",
        markerId: "s-1",
        reason: "Out of scope for v1",
        suggestion: { op: "replace", quote: "ship by Q3", replacement: "ship by Q4" },
      })
    );
    const wording = li.querySelector("[data-dm-history-rejected-wording]") as HTMLElement;
    expect(wording).not.toBeNull();
    expect(wording.querySelector("del")?.textContent).toBe("ship by Q3");
    expect(wording.querySelector("ins")?.textContent).toBe("ship by Q4");
    expect(wording.textContent).toBe("ship by Q3 → ship by Q4");
    expect(wording.className).toContain("line-clamp-3");
    expect(wording.className).toContain("break-words");
    const reason = li.querySelector("[data-dm-history-reject-reason]") as HTMLElement;
    expect(reason.tagName).toBe("P");
    expect(reason.textContent).toBe("Reason: Out of scope for v1");
    // A sibling of the row button, never inside it: the button's accessible
    // name stays the row's one sentence.
    expect(button.contains(wording)).toBe(false);
    expect(button.contains(reason)).toBe(false);
    expect(button.getAttribute("aria-label") ?? "").not.toContain("Out of scope");
    const block = li.querySelector("[data-dm-history-rejected-suggestion]") as HTMLElement;
    expect(block.className).toContain("pl-[35px]");
    expect(block.className).toContain("text-xs");
  });

  it("insert reads 'Would have added …'; delete reads 'Would have removed …'", () => {
    const ins = rowOf(
      rejectItem({ action: "reject", markerId: "s-2", suggestion: { op: "insert", quote: "anchor", replacement: "A new line." } })
    );
    const insWording = ins.li.querySelector("[data-dm-history-rejected-wording]") as HTMLElement;
    expect(insWording.textContent).toBe("Would have added A new line.");
    expect(insWording.querySelector("ins")?.textContent).toBe("A new line.");
    expect(insWording.querySelector("del")).toBeNull();
    // No reason given: no reason line.
    expect(ins.li.querySelector("[data-dm-history-reject-reason]")).toBeNull();
    cleanup();

    const del = rowOf(
      rejectItem({ action: "reject", markerId: "s-3", suggestion: { op: "delete", quote: "Old sentence." } })
    );
    const delWording = del.li.querySelector("[data-dm-history-rejected-wording]") as HTMLElement;
    expect(delWording.textContent).toBe("Would have removed Old sentence.");
    expect(delWording.querySelector("del")?.textContent).toBe("Old sentence.");
    expect(delWording.querySelector("ins")).toBeNull();
  });

  it("marks shortened wording", () => {
    const { li } = rowOf(
      rejectItem({
        action: "reject",
        markerId: "s-4",
        suggestion: { op: "replace", quote: "a", replacement: "b", truncated: true },
      })
    );
    expect(li.querySelector("[data-dm-history-rejected-wording]")?.textContent).toBe("a → b (shortened)");
  });

  it("with no recoverable wording, shows only the reason", () => {
    const { li } = rowOf(rejectItem({ action: "reject", markerId: "s-5", reason: "Dup of #12" }));
    expect(li.querySelector("[data-dm-history-rejected-wording]")).toBeNull();
    expect(li.querySelector("[data-dm-history-reject-reason]")?.textContent).toBe("Reason: Dup of #12");
  });

  it("renders markup in the wording and reason as text, never HTML", () => {
    const { li } = rowOf(
      rejectItem({
        action: "reject",
        markerId: "s-6",
        reason: "<img src=x onerror=alert(1)>",
        suggestion: { op: "insert", quote: "q", replacement: "<b>bold</b>" },
      })
    );
    const block = li.querySelector("[data-dm-history-rejected-suggestion]") as HTMLElement;
    expect(block.querySelector("img")).toBeNull();
    expect(block.querySelector("b")).toBeNull();
    expect(block.querySelector("ins")?.textContent).toBe("<b>bold</b>");
    expect(li.querySelector("[data-dm-history-reject-reason]")?.textContent).toBe(
      "Reason: <img src=x onerror=alert(1)>"
    );
  });

  it("an accept row and a row without the field render exactly as before", () => {
    const plain = render(
      <ul>
        <VersionRow {...baseProps({ ...baseItem, whatChanged: "Rejected a suggestion from Claude on doc.md", principal: "Kenji" })} />
      </ul>
    );
    const plainHtml = plain.container.innerHTML;
    cleanup();
    const accepted = render(
      <ul>
        <VersionRow
          {...baseProps({
            ...baseItem,
            whatChanged: "Rejected a suggestion from Claude on doc.md",
            principal: "Kenji",
            suggestionDecision: {
              action: "accept",
              markerId: "s-7",
              suggestion: { op: "replace", quote: "x", replacement: "y" },
            },
          })}
        />
      </ul>
    );
    expect(accepted.container.innerHTML).toBe(plainHtml);
    expect(accepted.container.querySelector("[data-dm-history-rejected-suggestion]")).toBeNull();
    expect(plainHtml).not.toContain("data-dm-history-rejected");
  });
});
