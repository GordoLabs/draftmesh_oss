// @vitest-environment jsdom
//
// "Recently edited" — the desktop landing's replacement for the full document
// dump (epic #406 Phase 2).
//
// The rules under test:
//
//   - the heading is the mobile recents rule's, not a constant: "Recently
//     edited" only when EVERY row carries a modifiedAt
//   - the second line is folder · state, with the separator only between two
//     present clauses, and a sign-off request winning over an open count
//   - the title comes from the listing when the host knew one for certain, and
//     from the file name otherwise — never an invented one
//   - a preview (five dated rows, ten A–Z rows), then Show all for the rest (#1190)

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import {
  OTHER_DOCS_HEADING,
  RecentDocsSection,
  folderPrefix,
  landingRecents,
  recentDocLine,
} from "../src/ui/recent-docs-section";
import type { DocActivity } from "../src/workspaces/doc-activity";

const NOW = Date.UTC(2026, 8, 22, 12, 0, 0);
const DAY = 86_400_000;

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

function activity(over: Partial<DocActivity>): DocActivity {
  return { open: 0, needsMe: 0, signoffRequested: false, latest: null, ...over };
}

function doc(path: string, over: Partial<DocListItem> = {}): DocListItem {
  return { path, ...over };
}

afterEach(cleanup);

describe("folderPrefix", () => {
  it("is the folder with its slash, and empty at the workspace root", () => {
    expect(folderPrefix("plans/2026-09-18-harness.md")).toBe("plans/");
    expect(folderPrefix("a/b/c.md")).toBe("a/b/");
    expect(folderPrefix("README.md")).toBe("");
  });
});

describe("recentDocLine", () => {
  it("joins folder and state, and never leaves a dangling separator", () => {
    expect(
      recentDocLine(doc("plans/harness.md", { modifiedAt: iso(30 * 3600_000) }), activity({ open: 3 }), NOW)
    ).toBe("plans/ · edited yesterday · 3 open");
    // A sign-off request WINS over the open count — one activity clause only.
    expect(
      recentDocLine(
        doc("specs/harness-design.md", { modifiedAt: iso(2 * DAY) }),
        activity({ open: 4, signoffRequested: true }),
        NOW
      )
    ).toBe("specs/ · edited 2d · sign-off requested");
    // Nothing waiting: just the age.
    expect(
      recentDocLine(doc("requirements/SUMMARY.md", { modifiedAt: iso(3 * DAY) }), undefined, NOW)
    ).toBe("requirements/ · edited 3d");
    // A root document on a host that sends no mtime has nothing to say at all.
    expect(recentDocLine(doc("README.md"), undefined, NOW)).toBe("");
    // A folder with no mtime keeps the folder and drops the separator.
    expect(recentDocLine(doc("plans/x.md"), undefined, NOW)).toBe("plans/");
  });
});

describe("RecentDocsSection", () => {
  const DATED = [
    doc("plans/harness.md", { modifiedAt: iso(30 * 3600_000), title: "Local harness experience" }),
    doc("specs/harness-design.md", { modifiedAt: iso(2 * DAY) }),
    doc("requirements/SUMMARY.md", { modifiedAt: iso(3 * DAY) }),
  ];

  function renderSection(over?: {
    docs?: DocListItem[];
    activity?: Map<string, DocActivity>;
    limit?: number;
    shownAbove?: string[];
    docsLoading?: boolean;
    onOpen?: Mock;
  }) {
    const onOpen = over?.onOpen ?? vi.fn();
    render(
      <RecentDocsSection
        docs={over?.docs ?? DATED}
        waitingPaths={over?.shownAbove ?? []}
        activity={over?.activity ?? new Map()}
        now={NOW}
        {...(over?.limit === undefined ? {} : { limit: over.limit })}
        {...(over?.shownAbove === undefined ? {} : { shownAbove: over.shownAbove })}
        {...(over?.docsLoading === undefined ? {} : { docsLoading: over.docsLoading })}
        onOpen={onOpen}
      />
    );
    return onOpen;
  }

  it("is absent with nothing to list", () => {
    const { container } = render(
      <RecentDocsSection docs={[]} waitingPaths={[]} activity={new Map()} now={NOW} onOpen={vi.fn()} />
    );
    expect(container.firstChild).toBeNull();
  });

  it("calls itself 'Recently edited' only when every row is dated", () => {
    renderSection();
    expect(screen.getByRole("heading", { name: "Recently edited" })).toBeTruthy();
    cleanup();
    // One undated row drops the whole section to a basis that makes no time
    // claim — the mobile rule, reused rather than restated.
    renderSection({ docs: [...DATED, doc("notes/loose.md")] });
    expect(screen.queryByRole("heading", { name: "Recently edited" })).toBeNull();
    expect(screen.getByRole("heading", { name: "A–Z" })).toBeTruthy();
  });

  it("orders newest first and prints each row's state line", () => {
    renderSection({
      activity: new Map([
        ["plans/harness.md", activity({ open: 3 })],
        ["specs/harness-design.md", activity({ signoffRequested: true })],
      ]),
    });
    const rows = [...document.querySelectorAll("[data-dm-recent-doc]")];
    expect(rows.map((r) => r.getAttribute("data-dm-recent-doc"))).toEqual([
      "plans/harness.md",
      "specs/harness-design.md",
      "requirements/SUMMARY.md",
    ]);
    expect(screen.getByText("plans/ · edited yesterday · 3 open")).toBeTruthy();
    expect(screen.getByText("specs/ · edited 2d · sign-off requested")).toBeTruthy();
    expect(screen.getByText("requirements/ · edited 3d")).toBeTruthy();
  });

  it("uses the listing's title when it has one, and the file name when it does not", () => {
    renderSection();
    expect(screen.getByText("Local harness experience")).toBeTruthy();
    expect(screen.getByText("harness-design.md")).toBeTruthy();
  });

  const rowPaths = (): (string | null)[] =>
    [...document.querySelectorAll("[data-dm-recent-doc]")].map((r) => r.getAttribute("data-dm-recent-doc"));
  const showAll = (): HTMLElement | null => document.querySelector<HTMLElement>("[data-dm-show-all-docs]");
  // Zero-padded so code-unit (A–Z) order is numeric order.
  const undated = (n: number): DocListItem[] =>
    Array.from({ length: n }, (_, i) => doc(`d${String(i).padStart(2, "0")}.md`));

  it("previews five rows on the dated basis, with Show all", () => {
    const many = Array.from({ length: 9 }, (_, i) =>
      doc(`plans/p${i}.md`, { modifiedAt: iso((i + 1) * DAY) })
    );
    renderSection({ docs: many });
    expect(rowPaths()).toHaveLength(5);
    const button = showAll();
    expect(button?.textContent).toBe("Show 4 more");
    expect(button?.getAttribute("aria-expanded")).toBe("false");
    expect(button?.hasAttribute("data-dm-recent-doc")).toBe(false);
    fireEvent.click(button!);
    expect(rowPaths()).toEqual(Array.from({ length: 9 }, (_, i) => `plans/p${i}.md`));
    expect(showAll()?.textContent).toBe("Show fewer");
    expect(showAll()?.getAttribute("aria-expanded")).toBe("true");
  });

  it("shows a nine-document A–Z workspace whole, with no Show all", () => {
    renderSection({ docs: [...undated(9)].reverse() });
    expect(screen.getByRole("heading", { name: "A–Z" })).toBeTruthy();
    expect(rowPaths()).toEqual(undated(9).map((d) => d.path));
    expect(showAll()).toBeNull();
  });

  it("previews ten A–Z rows of sixty, and Show all keeps them as its prefix", () => {
    renderSection({ docs: undated(60) });
    expect(rowPaths()).toHaveLength(10);
    expect(showAll()?.textContent).toBe("Show 50 more");
    const collapsed = rowPaths();
    fireEvent.click(showAll()!);
    const all = rowPaths();
    expect(all).toHaveLength(60);
    expect(all.slice(0, 10)).toEqual(collapsed);
    fireEvent.click(showAll()!);
    expect(rowPaths()).toEqual(collapsed);
    expect(showAll()?.getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves the documents above out before previewing (#766)", () => {
    const nine = undated(9);
    renderSection({ docs: nine, shownAbove: ["d00.md", "d04.md"] });
    const region = screen.getByRole("region", { name: "Other documents, A–Z" });
    expect(region.querySelectorAll("[data-dm-recent-doc]")).toHaveLength(7);
    expect(showAll()).toBeNull();
    cleanup();

    renderSection({ docs: undated(60), shownAbove: ["d00.md", "d30.md"] });
    expect(rowPaths()).toHaveLength(10);
    expect(showAll()?.textContent).toBe("Show 48 more");
    fireEvent.click(showAll()!);
    const all = rowPaths();
    expect(all).toHaveLength(58);
    expect(all).not.toContain("d00.md");
    expect(all).not.toContain("d30.md");
  });

  it("names no total while the list is still loading", () => {
    renderSection({ docs: undated(60), docsLoading: true });
    expect(rowPaths()).toHaveLength(10);
    expect(showAll()?.textContent).toBe("Show more");
  });

  it("opens the document it names", () => {
    const onOpen = renderSection();
    fireEvent.click(screen.getByText("Local harness experience"));
    expect(onOpen).toHaveBeenCalledWith("plans/harness.md");
  });
});

// ---------------------------------------------------------------------------
// #766: on the desktop landing, "Waiting on you" already lists the documents
// waiting on the reader. The A–Z list under it leaves them out instead of
// listing them a second time, says so in its heading, and disappears when
// every document is already above.
// ---------------------------------------------------------------------------
describe("landingRecents / shownAbove (#766)", () => {
  // Undated: the A–Z ("waiting") basis, where the duplicate lived.
  const UNDATED = [doc("b.md"), doc("a.md"), doc("c.md"), doc("waiting.md")];

  it("leaves the documents shown above out, in plain A–Z order, under an honest heading", () => {
    const result = landingRecents(UNDATED, ["waiting.md", "c.md"], ["waiting.md"], new Map());
    expect(result.heading).toBe(OTHER_DOCS_HEADING);
    expect(result.heading).toBe("Other documents, A–Z");
    // c.md had an inbox row that is NOT in Waiting (e.g. `replied`): it stays,
    // but in its A–Z place — the list is headed A–Z, so no bump.
    expect(result.docs.map((d) => d.path)).toEqual(["a.md", "b.md", "c.md"]);
  });

  it("lists every document NOT above, in A–Z order", () => {
    const many = [doc("w1.md"), doc("w2.md"), ...Array.from({ length: 6 }, (_, i) => doc(`d${i}.md`))];
    const result = landingRecents(many, ["w1.md", "w2.md"], ["w1.md", "w2.md"], new Map());
    expect(result.docs.map((d) => d.path)).toEqual(["d0.md", "d1.md", "d2.md", "d3.md", "d4.md", "d5.md"]);
  });

  it("is empty when every document is already above", () => {
    const result = landingRecents([doc("a.md")], ["a.md"], ["a.md"], new Map());
    expect(result.docs).toEqual([]);
    const { container } = render(
      <RecentDocsSection
        docs={[doc("a.md")]}
        waitingPaths={["a.md"]}
        shownAbove={["a.md"]}
        activity={new Map([["a.md", activity({ needsMe: 1 })]])}
        now={NOW}
        onOpen={vi.fn()}
      />
    );
    expect(container.firstChild).toBeNull();
  });

  it("without shownAbove is exactly the phone rule — waiting first", () => {
    const result = landingRecents(
      UNDATED,
      ["waiting.md"],
      undefined,
      new Map([["waiting.md", activity({ needsMe: 1 })]])
    );
    expect(result.heading).toBe("Waiting on you, then A–Z");
    expect(result.docs.map((d) => d.path)).toEqual(["waiting.md", "a.md", "b.md", "c.md"]);
  });

  it("keeps the plain A–Z heading when nothing above is in the list", () => {
    const result = landingRecents(UNDATED, [], ["elsewhere.md"], new Map());
    expect(result.heading).toBe("A–Z");
    expect(result.docs).toHaveLength(4);
  });

  it("leaves the waiting document out of 'Recently edited' too, keeping heading and time order", () => {
    const dated = [
      doc("w.md", { modifiedAt: iso(DAY) }),
      doc("x.md", { modifiedAt: iso(2 * DAY) }),
      doc("y.md", { modifiedAt: iso(3 * DAY) }),
    ];
    const result = landingRecents(dated, ["w.md"], ["w.md"], new Map());
    expect(result.basis).toBe("modified");
    expect(result.heading).toBe("Recently edited");
    expect(result.docs.map((d) => d.path)).not.toContain("w.md");
    // iso(n) is n ago from NOW: x.md is the newer of the two that remain.
    expect(result.docs.map((d) => d.path)).toEqual(["x.md", "y.md"]);
  });

  it("lists every document not above, newest first", () => {
    const dated = Array.from({ length: 7 }, (_, i) => doc(`d${i}.md`, { modifiedAt: iso((i + 1) * DAY) }));
    const result = landingRecents(dated, ["d0.md", "d1.md"], ["d0.md", "d1.md"], new Map());
    expect(result.heading).toBe("Recently edited");
    expect(result.docs.map((d) => d.path)).toEqual(["d2.md", "d3.md", "d4.md", "d5.md", "d6.md"]);
  });

  it("is empty on the dated basis when every document is already above", () => {
    const result = landingRecents([doc("w.md", { modifiedAt: iso(DAY) })], ["w.md"], ["w.md"], new Map());
    expect(result.docs).toEqual([]);
  });

  it("renders the section under its new heading, without the waiting document", () => {
    render(
      <RecentDocsSection
        docs={UNDATED}
        waitingPaths={["waiting.md"]}
        shownAbove={["waiting.md"]}
        activity={new Map([["waiting.md", activity({ needsMe: 1 })]])}
        now={NOW}
        onOpen={vi.fn()}
      />
    );
    const region = screen.getByRole("region", { name: "Other documents, A–Z" });
    expect(region.querySelector('[data-dm-recent-doc="waiting.md"]')).toBeNull();
    expect(region.querySelectorAll("[data-dm-recent-doc]")).toHaveLength(3);
  });
});
