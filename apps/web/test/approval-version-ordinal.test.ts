// Issue #45 T1, #740 D1: the badge's "v7" is the approved version's
// text-version number in THIS document's history — never derived from the
// opaque versionId, and omitted whenever the loaded history cannot honestly
// supply it.

import { describe, expect, it } from "vitest";
import {
  approvalVersionOrdinal,
  currentVersionOrdinal,
  textEditedOrdinal,
} from "../src/workspaces/approval-version-ordinal";

// Three text versions, newest first.
const NEWEST_FIRST = [
  { versionId: "v9", textChange: true },
  { versionId: "v5", textChange: true },
  { versionId: "v1", textChange: true },
];

// Raj's PRD (#740): one text, then three comments, an ask and his approval.
// Then Dana edits (t2) and someone comments on the new text.
const ANNOTATED = [
  { versionId: "c-on-2", textChange: false },
  { versionId: "t2", textChange: true },
  { versionId: "approval", textChange: false },
  { versionId: "ask", textChange: false },
  { versionId: "c3", textChange: false },
  { versionId: "c2", textChange: false },
  { versionId: "c1", textChange: false },
  { versionId: "t1", textChange: true },
];

describe("text-version numbering (#740 D1)", () => {
  it("an annotation-only version carries the number of the text it sits on", () => {
    for (const id of ["t1", "c1", "c2", "c3", "ask", "approval"]) {
      expect(approvalVersionOrdinal(ANNOTATED, true, id)).toBe(1);
    }
  });

  it("a text edit advances the number, and annotations on it share the new one", () => {
    expect(approvalVersionOrdinal(ANNOTATED, true, "t2")).toBe(2);
    expect(approvalVersionOrdinal(ANNOTATED, true, "c-on-2")).toBe(2);
  });

  it("comments after v1 leave currentVersionOrdinal at 1", () => {
    const beforeEdit = ANNOTATED.slice(2);
    expect(currentVersionOrdinal(beforeEdit, true, "approval")).toBe(1);
    // HEAD moved on a sibling document: still the newest capture's number.
    expect(currentVersionOrdinal(beforeEdit, true, "head-of-sibling")).toBe(1);
    expect(currentVersionOrdinal(ANNOTATED, true, null)).toBe(2);
  });

  it("the chip's pin, the approval's own History row and Review vN agree", () => {
    const beforeEdit = ANNOTATED.slice(2);
    // The pin is the document's version before the approval write (the ask).
    const chip = approvalVersionOrdinal(beforeEdit, true, "ask");
    const historyRow = approvalVersionOrdinal(beforeEdit, true, "approval");
    const review = currentVersionOrdinal(beforeEdit, true, "approval");
    expect([chip, historyRow, review]).toEqual([1, 1, 1]);
  });

  it("an item missing textChange yields null for every number from that list", () => {
    const partly = [{ versionId: "b", textChange: false }, { versionId: "a" }];
    expect(approvalVersionOrdinal(partly, true, "b")).toBeNull();
    expect(approvalVersionOrdinal(partly, true, "a")).toBeNull();
    expect(currentVersionOrdinal(partly, true, null)).toBeNull();
    expect(approvalVersionOrdinal([{ versionId: "a" }], true, "a")).toBeNull();
  });
});

describe("approvalVersionOrdinal", () => {
  it("numbers from the oldest when the full history is loaded", () => {
    expect(approvalVersionOrdinal(NEWEST_FIRST, true, "v1")).toBe(1);
    expect(approvalVersionOrdinal(NEWEST_FIRST, true, "v5")).toBe(2);
    expect(approvalVersionOrdinal(NEWEST_FIRST, true, "v9")).toBe(3);
  });

  it("refuses to guess on a partial history", () => {
    // Newest-first paging means an incomplete list cannot count from the
    // oldest — the badge omits the number instead.
    expect(approvalVersionOrdinal(NEWEST_FIRST, false, "v9")).toBeNull();
  });

  it("returns null when the version is not in the loaded history", () => {
    // payload.versionId is workspace-global; a version that never touched
    // this document legitimately won't appear in its filtered history.
    expect(approvalVersionOrdinal(NEWEST_FIRST, true, "elsewhere")).toBeNull();
  });

  it("returns null for absent or empty versionId (older markers)", () => {
    expect(approvalVersionOrdinal(NEWEST_FIRST, true, undefined)).toBeNull();
    expect(approvalVersionOrdinal(NEWEST_FIRST, true, "")).toBeNull();
    expect(approvalVersionOrdinal([], true, "v1")).toBeNull();
  });
});

// Epic #406: the version ON SCREEN. A document read reports the workspace-
// global HEAD, which leaves this document's history the moment a sibling
// document is captured — the bytes on screen are still this document's
// newest version, so that is the ordinal the kicker and "Review vN…" print.
describe("currentVersionOrdinal", () => {
  it("is the direct ordinal when the read's version is this document's own capture", () => {
    expect(currentVersionOrdinal(NEWEST_FIRST, true, "v9")).toBe(3);
    expect(currentVersionOrdinal(NEWEST_FIRST, true, "v5")).toBe(2);
  });

  it("names the newest capture when HEAD moved on another document", () => {
    expect(currentVersionOrdinal(NEWEST_FIRST, true, "head-of-sibling")).toBe(3);
    expect(currentVersionOrdinal(NEWEST_FIRST, true, undefined)).toBe(3);
    expect(currentVersionOrdinal(NEWEST_FIRST, true, null)).toBe(3);
  });

  it("still refuses to guess on a partial or empty history", () => {
    expect(currentVersionOrdinal(NEWEST_FIRST, false, "head-of-sibling")).toBeNull();
    expect(currentVersionOrdinal(NEWEST_FIRST, false, "v9")).toBeNull();
    expect(currentVersionOrdinal([], true, "v9")).toBeNull();
  });
});

describe("textEditedOrdinal (#740 D13)", () => {
  const FLAGGED = [
    { versionId: "c4", textChange: false, principalId: "p-grace" },
    { versionId: "c3", textChange: true, principalId: "p-kenji" },
    { versionId: "c2", textChange: true, principalId: "p-grace" },
    { versionId: "c1", textChange: true, principalId: "p-dana" },
  ];

  it("finds the person's newest text change at or before the pin, ignoring their annotations", () => {
    expect(textEditedOrdinal(FLAGGED, true, "c4", new Set(["p-grace"]))).toBe(2);
    expect(textEditedOrdinal(FLAGGED, true, null, new Set(["p-kenji"]))).toBe(3);
    // c3 is newer than the pin c2: Kenji's edit came after, so it does not count.
    expect(textEditedOrdinal(FLAGGED, true, "c2", new Set(["p-kenji"]))).toBeNull();
  });

  it("never credits the committer with an edit someone else made through their account", () => {
    const pushed = [
      { versionId: "c2", textChange: true, principalId: "p-grace", actor: { name: "Claude", principalKind: "agent" } },
      { versionId: "c1", textChange: true, principalId: "p-grace", onBehalfOf: { name: "Grace" } },
      { versionId: "c0", textChange: true, principalId: "p-dana" },
    ];
    expect(textEditedOrdinal(pushed, true, null, new Set(["p-grace"]))).toBeNull();
  });

  it("matches any id form it is handed, and omits without a complete flagged list", () => {
    expect(textEditedOrdinal(FLAGGED, true, "c4", new Set(["user_grace", "p-grace"]))).toBe(2);
    expect(textEditedOrdinal(FLAGGED, false, "c4", new Set(["p-grace"]))).toBeNull();
    expect(textEditedOrdinal([{ versionId: "c1", principalId: "p-grace" }], true, null, new Set(["p-grace"]))).toBeNull();
    // One unflagged item anywhere in the list: no number, never a mixed count.
    expect(
      textEditedOrdinal(
        [{ versionId: "c2", textChange: true, principalId: "p-grace" }, { versionId: "c1" }],
        true,
        null,
        new Set(["p-grace"])
      )
    ).toBeNull();
    expect(textEditedOrdinal(FLAGGED, true, "c4", new Set())).toBeNull();
  });
});

// Issue #596: a Free workspace's history window withholds versions older than
// 90 days, so the client holds [v3, v2] of a three-version document. Counting
// that list from its oldest item calls v3 "v2". The host's own number, counted
// over the whole history, wins wherever an item carries it.
describe("the host's versionOrdinal (#596)", () => {
  const WINDOWED = [
    { versionId: "c3", textChange: true, versionOrdinal: 3, principalId: "p-grace" },
    { versionId: "c2-comment", textChange: false, versionOrdinal: 2 },
    { versionId: "c2", textChange: true, versionOrdinal: 2 },
  ];

  it("numbers a windowed list as the host does, not from the window's start", () => {
    expect(approvalVersionOrdinal(WINDOWED, false, "c3")).toBe(3);
    expect(approvalVersionOrdinal(WINDOWED, false, "c2-comment")).toBe(2);
    expect(approvalVersionOrdinal(WINDOWED, false, "c2")).toBe(2);
    // Even a caller that wrongly calls the list complete gets the host's number.
    expect(approvalVersionOrdinal(WINDOWED, true, "c3")).toBe(3);
  });

  it("currentVersionOrdinal and textEditedOrdinal read it too", () => {
    expect(currentVersionOrdinal(WINDOWED, false, "c3")).toBe(3);
    expect(currentVersionOrdinal(WINDOWED, false, "head-of-sibling")).toBe(3);
    expect(textEditedOrdinal(WINDOWED, false, null, new Set(["p-grace"]))).toBe(3);
    // An unflagged newer version could be the person's own later edit: no notice.
    expect(textEditedOrdinal([{ versionId: "c4", principalId: "p-grace" }, ...WINDOWED], false, null, new Set(["p-grace"]))).toBeNull();
  });

  it("without the host's number, a list that is not complete still answers null", () => {
    const unnumbered = WINDOWED.map(({ versionOrdinal: _n, ...rest }) => rest);
    expect(approvalVersionOrdinal(unnumbered, false, "c3")).toBeNull();
    expect(currentVersionOrdinal(unnumbered, false, "head-of-sibling")).toBeNull();
    expect(textEditedOrdinal(unnumbered, false, null, new Set(["p-grace"]))).toBeNull();
    expect(approvalVersionOrdinal(WINDOWED, false, "elsewhere")).toBeNull();
  });
});
