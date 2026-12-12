// @vitest-environment jsdom
//
// Issue #1167 D2–D5: the "Updates" section — news that concerns the viewer
// but asks nothing of them. Its heading counts its own rows, a guest's row
// says so on its meta line, an out-of-date approval names nobody, and the
// section is not part of the page at zero.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Annotation, MarkerReply } from "@draftmesh/contracts";
import type { UpdateItem } from "../src/inbox/inbox-partition";
import { UpdatesSection, updateMetaLine } from "../src/ui/updates-section";

const NOW = Date.UTC(2026, 9, 20, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const GUEST = "gl_01JGUESTLINK0000000000000_n1";

function marker(over: Partial<Annotation>): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "Dana Whitfield",
    principalId: "p-dana",
    status: "open",
    replies: [],
    payload: { text: "hello" },
    spliceByteOffset: 0,
    ...over,
  } as Annotation;
}

const reply = (over: Partial<MarkerReply>): MarkerReply =>
  ({ author: "Raj Mehta", principalId: "p-raj", text: "Fly.io", ...over }) as MarkerReply;

const answered: UpdateItem = {
  id: "plan.md::q-1::answered",
  kind: "answered",
  docPath: "plan.md",
  marker: marker({ type: "question", id: "q-1", status: "resolved", replies: [reply({})] }),
  at: NOW - 1 * HOUR,
  subjectReplyIndex: 0,
};

// A guest's reply on my thread: a `replied` row whose subject is a guest.
const guest: UpdateItem = {
  id: "msa.md::c-9::replied",
  kind: "replied",
  docPath: "legal/msa.md",
  marker: marker({ id: "c-9", replies: [reply({ author: "Elena Ruiz", principalId: GUEST })] }),
  at: NOW - 2 * HOUR,
  subjectReplyIndex: 0,
};

const outdated: UpdateItem = {
  id: "spec.md::a-1::approval-outdated",
  kind: "approval-outdated",
  docPath: "spec.md",
  marker: marker({
    type: "approval",
    id: "a-1",
    author: "Kenji Sato",
    principalId: "p-kenji",
    payload: { decision: "approved" } as unknown as Annotation["payload"],
    timestamp: new Date(NOW - 3 * 24 * HOUR).toISOString(),
  }),
  at: NOW - 3 * 24 * HOUR,
  decision: "approved",
};

afterEach(() => cleanup());

function renderSection(items: readonly UpdateItem[]) {
  const onOpen = vi.fn();
  const utils = render(
    <UpdatesSection items={items} titleFor={(p) => `Title of ${p}`} now={NOW} onOpen={onOpen} />
  );
  return { ...utils, onOpen };
}

const row = (docPath: string) =>
  document.querySelector(`[data-dm-update-row="${docPath}"]`) as HTMLElement;

describe("UpdatesSection", () => {
  it("heads three rows 'Updates · 3', one per kind", () => {
    renderSection([answered, guest, outdated]);
    const section = screen.getByRole("region", { name: "Updates" });
    expect(within(section).getByRole("heading").textContent).toBe("Updates · 3");
    const kinds = Array.from(section.querySelectorAll("[data-dm-update-kind]")).map((el) =>
      el.getAttribute("data-dm-update-kind")
    );
    expect(kinds).toEqual(["answered", "replied", "approval-outdated"]);
  });

  it("names the answerer — not the asker — on an answered row", () => {
    renderSection([answered]);
    const r = row("plan.md");
    expect(r.textContent).toContain("Raj Mehta");
    expect(r.textContent).toContain("answered your question on");
    expect(r.textContent).toContain("Title of plan.md");
    expect(r.textContent).not.toContain("Dana Whitfield");
    expect(r.querySelector("[data-dm-update-actor]")?.textContent).toBe("RM");
  });

  it("marks a guest's row 'external guest' on its meta line", () => {
    renderSection([answered, guest]);
    expect(row("legal/msa.md").textContent).toContain("legal/msa.md · external guest");
    expect(row("plan.md").textContent).not.toContain("external guest");
    expect(updateMetaLine(guest)).toBe("legal/msa.md · external guest");
  });

  it("draws no disc on an approval-outdated row and reads 'Your approval from … is out of date'", () => {
    renderSection([outdated]);
    const r = row("spec.md");
    expect(r.querySelector("[data-dm-update-actor]")).toBeNull();
    expect(r.querySelector("[data-dm-update-no-actor]")).not.toBeNull();
    expect(r.textContent).toMatch(/Title of spec\.md· Your approval from .+ is out of date/);
    expect(r.textContent).not.toContain("Kenji");
  });

  it("names nobody on a comment-context-changed row and says the paragraph was edited (#741 D13)", () => {
    const changed: UpdateItem = {
      id: "msa.md::c-2::comment-context-changed",
      kind: "comment-context-changed",
      docPath: "msa.md",
      marker: marker({ id: "c-2", author: "Elena Ruiz", principalId: "p-elena", contextChanged: true }),
      at: NOW - 4 * HOUR,
    };
    renderSection([changed]);
    const r = row("msa.md");
    expect(r.querySelector("[data-dm-update-actor]")).toBeNull();
    expect(r.textContent).toContain("Title of msa.md· The paragraph you commented on was edited");
    expect(r.textContent).not.toContain("Elena");
    expect(updateMetaLine(changed)).toBe("msa.md");
  });

  it("opens a row through its one 'Open' button", () => {
    const { onOpen } = renderSection([answered]);
    fireEvent.click(within(row("plan.md")).getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith(answered);
  });

  it("is not part of the page at zero", () => {
    const { container } = renderSection([]);
    expect(container.innerHTML).toBe("");
    expect(screen.queryByRole("region", { name: "Updates" })).toBeNull();
  });
});

describe("#1188: question rows show the question's first line", () => {
  it("an answered row shows the QUESTION's first line, not the answer", () => {
    renderSection([
      {
        ...answered,
        marker: marker({
          type: "question",
          id: "q-1",
          status: "resolved",
          replies: [reply({})],
          payload: { prompt: "Where do we *host*?\nContext here." } as unknown as Annotation["payload"],
        }),
      },
      guest,
    ]);
    const line = row("plan.md").querySelector("[data-dm-question-line]");
    expect(line?.textContent).toBe("Where do we host?");
    expect(row("legal/msa.md").querySelector("[data-dm-question-line]")).toBeNull();
  });
});
