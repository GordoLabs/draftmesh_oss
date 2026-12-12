// @vitest-environment jsdom
//
// The workspace landing header (issue #257, D2 / D5 — prototype screen 3):
//
//   - the kind badge shows the kind word (never a bare glyph); its menu sets a
//     kind and clears it back to null, and never offers Memory
//
// and epic #406 Phase 2:
//
//   - an unchosen kind is an INVITATION ("Choose a kind…") to those who may
//     retype, and nothing at all to everyone else — "Not chosen" never prints
//   - the sub line under the title and the action slot
//   - a workspace the caller may not retype shows the kind as a plain label:
//     no menu, no adoption hint — owner-only means absent, not disabled
//   - the D2 hint shows only while kind is null, offers both page kinds plus
//     "Keep as project", and disappears once a kind is chosen
//
// OSS trim: there are no link, relate or link-request controls, and no
// Organize disclosure — the header renders none of them whatever the row says.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceLandingHeader } from "../src/ui/workspace-landing-header";
import { wsSummary } from "./helpers";

const WS = "01WSAAAAAAAAAAAAAAAAAAAAAA";
const PARENT = "01WSPARENTAAAAAAAAAAAAAAAA";

afterEach(cleanup);

function renderHeader(over?: Partial<Parameters<typeof WorkspaceLandingHeader>[0]>) {
  const props = {
    ws: WS,
    workspaceName: "pricing",
    summary: wsSummary({ ws: WS, path: "/Users/maya/pricing", kind: "dashboard" }),
    kind: "dashboard" as const,
    canRetype: true,
    ...over,
  };
  return render(<WorkspaceLandingHeader {...props} />);
}

describe("WorkspaceLandingHeader — the kind badge", () => {
  // #406 Phase 2 rewrote this rule. A kind WORD prints only when a kind was
  // chosen (spec's relevance matrix); an unchosen workspace shows the people
  // who may retype it an invitation — "Choose a kind…" — and shows everyone
  // else nothing at all. "Not chosen" survives inside the MENU, where it is a
  // real choice you can make.
  it("invites a choice rather than reporting 'Not chosen', and offers the four kinds and no Memory", () => {
    const onSetKind = vi.fn();
    renderHeader({ kind: null, onSetKind });

    expect(screen.queryByRole("button", { name: /Not chosen/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Choose a kind…/ }));
    const menu = screen.getByRole("menu", { name: "Workspace kind" });
    for (const word of ["Project", "Skill", "Dashboard", "Prototype", "Not chosen"]) {
      expect(within(menu).queryAllByText(word).length).toBeGreaterThan(0);
    }
    expect(within(menu).queryByText("Memory")).toBeNull();
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(5);
    fireEvent.click(within(menu).getByText("Skill"));
    expect(onSetKind).toHaveBeenCalledWith("skill");
  });

  it("clears a kind back to null — 'Not chosen' is a real choice on the menu", () => {
    const onSetKind = vi.fn();
    renderHeader({ kind: "skill", onSetKind });
    fireEvent.click(screen.getByRole("button", { name: /Skill/ }));
    fireEvent.click(within(screen.getByRole("menu")).getByText("Not chosen"));
    expect(onSetKind).toHaveBeenCalledWith(null);
  });

  it("is a plain label where the caller may not retype (D5)", () => {
    renderHeader({
      canRetype: false,
      summary: wsSummary({ ws: WS, path: "/x", kind: "dashboard", access: "shared" }),
      onSetKind: vi.fn(),
    });
    expect(screen.queryByRole("button", { name: /Dashboard/ })).toBeNull();
    expect(screen.getByText("Dashboard")).toBeTruthy();
  });
});

describe("WorkspaceLandingHeader — #406 Phase 2: title, sub line and actions", () => {
  it("shows no kind control at all to someone who may not retype an unchosen workspace", () => {
    renderHeader({ kind: null, canRetype: false, onSetKind: vi.fn() });
    expect(screen.queryByRole("button", { name: /Choose a kind/ })).toBeNull();
    expect(screen.queryByText("Not chosen")).toBeNull();
    expect(screen.queryByText("Choose a kind…")).toBeNull();
  });

  it("puts the title in an h1 and the counts in the sub line", () => {
    renderHeader({ sub: "353 documents · synced 2 minutes ago" });
    expect(screen.getByRole("heading", { level: 1, name: "pricing" })).toBeTruthy();
    expect(screen.getByText("353 documents · synced 2 minutes ago")).toBeTruthy();
  });

  it("renders no sub element at all when the caller has nothing to say", () => {
    renderHeader({ sub: "" });
    expect(document.querySelector("[data-dm-landing-sub]")).toBeNull();
  });

  it("renders the caller's own primary action in the action row", () => {
    const onNew = vi.fn();
    renderHeader({
      actions: (
        <button type="button" onClick={onNew}>
          New document
        </button>
      ),
    });
    const row = document.querySelector("[data-dm-landing-actions]") as HTMLElement;
    expect(row).not.toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "New document" }));
    expect(onNew).toHaveBeenCalled();
  });

  it("paints no action row when there are no actions", () => {
    renderHeader({ actions: null });
    expect(document.querySelector("[data-dm-landing-actions]")).toBeNull();
  });

  it("renders a failed mutation's message verbatim", () => {
    renderHeader({ error: "You can't change this workspace's kind." });
    expect(screen.getByRole("alert").textContent).toBe("You can't change this workspace's kind.");
  });
});

describe("WorkspaceLandingHeader — no link, relate or request controls", () => {
  it("renders no relationship rows, chips, add controls, request card or Organize button", () => {
    renderHeader({
      summary: {
        ...wsSummary({ ws: WS, path: "/Users/maya/pricing", kind: "dashboard" }),
        links: [{ ws: PARENT, relation: "part_of", direction: "parent", name: "Docs" }],
      } as ReturnType<typeof wsSummary>,
      actions: <button type="button">New document</button>,
    });
    expect(screen.queryByText("Part of")).toBeNull();
    expect(screen.queryByText("Contains")).toBeNull();
    expect(screen.queryByText("Related")).toBeNull();
    expect(screen.queryByRole("button", { name: /^\+ / })).toBeNull();
    expect(screen.queryByRole("button", { name: /Organize/ })).toBeNull();
    expect(screen.queryByText("Link requests")).toBeNull();
    expect(document.querySelector("[data-dm-link-row], [data-dm-link-chip], [data-dm-link-requests]")).toBeNull();
  });
});

describe("WorkspaceLandingHeader — the D2 adoption hint", () => {
  it("offers both page kinds and Keep as project while the kind is null", () => {
    const onSetKind = vi.fn();
    renderHeader({ kind: null, looksLike: "page", onSetKind });
    expect(screen.getByText(/looks like a page/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Use as prototype" }));
    expect(onSetKind).toHaveBeenCalledWith("prototype");
    expect(screen.getByRole("button", { name: "Keep as project" })).toBeTruthy();
  });

  it("is silent once a kind is chosen — including an explicit Project", () => {
    renderHeader({ kind: "project", looksLike: "page", onSetKind: vi.fn() });
    expect(screen.queryByText(/looks like a page/i)).toBeNull();
  });

  it("offers nothing for a memory-shaped folder — memory is not a kind here", () => {
    renderHeader({ kind: null, looksLike: "memory", onSetKind: vi.fn() });
    expect(document.querySelector("[data-dm-kind-hint]")).toBeNull();
    expect(screen.queryByText(/memory/i)).toBeNull();
  });

  it("is not offered on a workspace the caller may not retype", () => {
    renderHeader({
      kind: null,
      looksLike: "skill",
      canRetype: false,
      summary: wsSummary({ ws: WS, path: "/x", kind: null, access: "shared" }),
      onSetKind: vi.fn(),
    });
    expect(screen.queryByText(/looks like a skill/i)).toBeNull();
  });
});
