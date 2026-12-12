// @vitest-environment jsdom
//
// The OWNER-side view of a guest comment (STORY-005 "the owner sees my comment
// attributed to that guest identity", ADR-008 §7).
//
// A guest marker is stamped `principalKind:"user"` with a self-asserted name —
// the only offline signal that it is unverified is the `gl_` principalId
// prefix. These tests pin that the prefix, and nothing else, drives the badge:
// not the name, not an email-looking author, not the kind. The false-"AI"-badge
// bug (869f172a012f) came from deriving kind out of an email domain, so the
// regression assertion is explicitly that a guest is NEVER violet/AI.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AuthorAttribution, AuthorKindBadge } from "../src/ui/author-label";
import { AnnotationChip } from "../src/ui/annotation-chip";
import { marker } from "./helpers";
import { MARKER_STAMP_FIXTURES } from "./fixtures/provenance-fixtures";

afterEach(() => {
  cleanup();
});

const GUEST_ID = "gl_01JGUESTLINK000000000000_n0nce1";

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

describe("AuthorKindBadge: guest treatment", () => {
  it("renders 'Guest · unverified' for a gl_ principalId", () => {
    render(<AuthorKindBadge principalId={GUEST_ID} principalKind="user" />);
    const badge = screen.getByText("Guest · unverified");
    expect(badge.getAttribute("aria-label")).toBe("guest, unverified");
  });

  it("is zinc like the human badge — never the violet agent styling", () => {
    render(<AuthorKindBadge principalId={GUEST_ID} principalKind="user" />);
    const badge = screen.getByText("Guest · unverified");
    expect(badge.className).toContain("bg-zinc-100");
    expect(badge.className).not.toContain("violet");
  });

  it("keeps the guest treatment even when the kind says agent", () => {
    // A guest stamp is authoritative about guest-ness: an agent posting
    // through a guest link (#1191 D10, the server sets the kind) is never
    // badged as a bare "AI" — it reads as both, still unverified.
    render(<AuthorKindBadge principalId={GUEST_ID} principalKind="agent" />);
    expect(screen.getByText("AI · Guest · unverified")).toBeTruthy();
    expect(screen.queryByText("AI")).toBeNull();
  });

  it("leaves non-guest principals exactly as they were", () => {
    const { unmount } = render(<AuthorKindBadge principalId="p_123" principalKind="user" />);
    expect(screen.getByText("Human").getAttribute("aria-label")).toBe("human");
    unmount();
    render(<AuthorKindBadge principalId="p_456" principalKind="agent" />);
    expect(screen.getByText("AI").getAttribute("aria-label")).toBe("agent");
  });

  it("does not treat a merely gl-ish name as a guest", () => {
    render(<AuthorKindBadge principalId="global-user-1" principalKind="user" />);
    expect(screen.getByText("Human")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// AuthorAttribution
// ---------------------------------------------------------------------------

describe("AuthorAttribution: guest", () => {
  it("shows the self-asserted name next to the guest badge", () => {
    render(
      <AuthorAttribution author="Elena Ruiz" principalId={GUEST_ID} principalKind="user" />
    );
    expect(screen.getByText("Elena Ruiz")).toBeTruthy();
    expect(screen.getByText("Guest · unverified")).toBeTruthy();
  });

  it("ignores email-ish heuristics — an @-shaped name is still just a guest", () => {
    render(
      <AuthorAttribution
        author="elena@draftmesh.agent"
        principalId={GUEST_ID}
        principalKind="user"
      />
    );
    expect(screen.getByText("Guest · unverified")).toBeTruthy();
    expect(screen.queryByText("AI")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Annotation chip — the surface the owner actually reads
// ---------------------------------------------------------------------------

describe("AnnotationChip: a guest comment", () => {
  it("renders the guest's name and the unverified badge", () => {
    const m = marker({
      type: "comment",
      id: "g1",
      author: "Elena Ruiz",
      principalId: GUEST_ID,
      principalKind: "user",
      payload: { text: "This paragraph reads ambiguously." },
    });
    const { container } = render(<AnnotationChip marker={m} />);
    expect(within(container).getByText("Elena Ruiz")).toBeTruthy();
    expect(within(container).getByText("Guest · unverified")).toBeTruthy();
    // The regression the ADR names by number: never the AI badge.
    expect(within(container).queryByText("AI")).toBeNull();
  });

  it("#406: an ordinary teammate carries NO badge on a chip — the guest one still does", () => {
    // Being a person is the default on this surface, so the "Human" badge was
    // pure noise; "Guest · unverified" is the one that carries information
    // (ADR-008 §7) and stays. AuthorKindBadge itself is unchanged — the
    // history row below still renders the word.
    const m = marker({
      type: "comment",
      id: "t1",
      author: "Maya Chen",
      principalId: "p_maya",
      principalKind: "user",
      payload: { text: "Agreed." },
    });
    const { container } = render(<AnnotationChip marker={m} />);
    expect(within(container).queryByText("Human")).toBeNull();
    expect(within(container).queryByText("Guest · unverified")).toBeNull();
    expect(container.querySelector("[data-dm-chip-author]")?.textContent).toBe("Maya Chen");
  });
});

// ---------------------------------------------------------------------------
// History panel
// ---------------------------------------------------------------------------
//
// The history row carries `principalKind` but NOT a principalId (its item shape
// has no such field), so the guest badge is not derivable there and is not
// claimed. What IS asserted is the outcome of the server-side author-stamp fix
// (IMPLEMENTATION-PLAN §1.8): a guest commit is stamped `principalKind:"user"`,
// so the history row shows the human badge rather than the false "AI" one.

describe("history badge (post author-stamp fix)", () => {
  it("renders the human badge for a principalKind:'user' commit", () => {
    render(<AuthorKindBadge principalKind="user" />);
    const badge = screen.getByText("Human");
    expect(badge.getAttribute("aria-label")).toBe("human");
    expect(badge.className).not.toContain("violet");
  });
});

// ---------------------------------------------------------------------------
// #765 — the guest viewer renders comment and reply authors through
// AuthorAttribution (guest-app.tsx), which routes through markerProvenance.
// ---------------------------------------------------------------------------

describe("AuthorAttribution as the guest viewer renders it (#765)", () => {
  it("an agent stamp names the agent with the AI badge — never 'on behalf of'", () => {
    const stamp = MARKER_STAMP_FIXTURES.D1;
    const { container } = render(
      <AuthorAttribution
        author={stamp.author}
        principalId={stamp.principalId}
        principalKind="agent"
        className="dm-guest-comment-author"
      />
    );
    expect(screen.getByText("Claude")).toBeTruthy();
    expect(screen.getByText("AI")).toBeTruthy();
    expect(screen.queryByText("Human")).toBeNull();
    expect(container.textContent).not.toContain("on behalf of");
  });

  it("a stamp with no name (U) reads 'Unattributed' with no badge", () => {
    const stamp = MARKER_STAMP_FIXTURES.U;
    const { container } = render(
      <AuthorAttribution
        author={stamp.author}
        principalId={stamp.principalId}
        className="dm-guest-comment-author"
      />
    );
    expect(container.textContent).toBe("Unattributed");
    expect(screen.queryByText("AI")).toBeNull();
    expect(screen.queryByText("Human")).toBeNull();
    expect(screen.queryByText("Guest · unverified")).toBeNull();
  });
});
