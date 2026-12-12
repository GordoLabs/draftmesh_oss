// @vitest-environment jsdom
//
// Tests for the shared author-label formatter + badge (IDENT-003 display ACs).
//
// Covered ACs:
//   1. authorLabel: present author -> verbatim; null/empty/undefined -> "Unattributed"; never "Unknown".
//   2. AuthorAttribution: present author with principalKind "user" -> name + human badge (aria-label "human").
//   3. AuthorAttribution: principalKind "agent" -> name + agent badge (aria-label "agent").
//   4. AuthorAttribution: null author -> "Unattributed", no kind badge, no "Unknown".
//   5. AnnotationChip with author "Maya Chen" -> "Maya Chen" in output, not "Unknown".
//   6. Same actor: chip author "Maya Chen" and history authorLabel("Maya Chen") produce identical visible name.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { authorLabel, AuthorAttribution, AuthorKindBadge } from "../src/ui/author-label";
import { AnnotationChip } from "../src/ui/annotation-chip";
import { marker } from "./helpers";
import { markerProvenance } from "../src/ui/provenance";
import { MARKER_STAMP_FIXTURES } from "./fixtures/provenance-fixtures";

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// 0. AuthorKindBadge — prints the word (issue #277)
// ---------------------------------------------------------------------------
//
// A lone "H" read as somebody's initial, and its only expansion was the
// hover title — unreachable on a phone. The badge now says the word; the
// aria-label and title are unchanged so nothing keyed on them moved.

describe("AuthorKindBadge: prints the word, never an initial", () => {
  it("a person reads 'Human', labelled 'human', in zinc", () => {
    render(<AuthorKindBadge principalId="p_1" principalKind="user" />);
    const badge = screen.getByLabelText("human");
    expect(badge.textContent).toBe("Human");
    expect(badge.getAttribute("title")).toBe("human");
    expect(badge.className).toContain("bg-zinc-100");
    expect(badge.className).not.toContain("violet");
  });

  it("a service account is a person too", () => {
    render(<AuthorKindBadge principalKind="service_account" />);
    expect(screen.getByLabelText("human").textContent).toBe("Human");
  });

  it("an agent reads 'AI', labelled 'agent', in violet", () => {
    render(<AuthorKindBadge principalId="p_2" principalKind="agent" />);
    const badge = screen.getByLabelText("agent");
    expect(badge.textContent).toBe("AI");
    expect(badge.className).toContain("violet");
  });

  it("a guest reads 'Guest · unverified', in zinc", () => {
    render(<AuthorKindBadge principalId="gl_01LINK0000000000000000000A_n" principalKind="user" />);
    const badge = screen.getByLabelText("guest, unverified");
    expect(badge.textContent).toBe("Guest · unverified");
    expect(badge.className).toContain("bg-zinc-100");
  });

  // #1191 D10: a guest link's agent is both — never just "Guest", never just "AI".
  it("a guest link's agent reads 'AI · Guest · unverified', labelled for both, in violet", () => {
    render(<AuthorKindBadge principalId="gl_01LINK0000000000000000000A_AgentSid00000001" principalKind="agent" />);
    const badge = screen.getByLabelText("agent, guest, unverified");
    expect(badge.textContent).toBe("AI · Guest · unverified");
    expect(badge.getAttribute("title")).toBe("agent, guest, unverified");
    expect(badge.className).toContain("violet");
  });

  it("a guest stamped as a user is unchanged by #1191", () => {
    render(<AuthorKindBadge principalId="gl_01LINK0000000000000000000A_n" principalKind="user" />);
    expect(screen.queryByLabelText("agent, guest, unverified")).toBeNull();
    const badge = screen.getByLabelText("guest, unverified");
    expect(badge.textContent).toBe("Guest · unverified");
    expect(badge.className).not.toContain("violet");
  });

  it("the annotation chip shows the guest-agent badge and the agent avatar ramp", () => {
    const { container } = render(
      <ul>
        <AnnotationChip
          marker={marker({
            id: "ga1",
            author: "DFM-bot (agent of Wen Zhao)",
            principalId: "gl_01LINK0000000000000000000A_AgentSid00000001",
            principalKind: "agent",
          })}
        />
      </ul>
    );
    expect(screen.getAllByLabelText("agent, guest, unverified")[0]!.textContent).toBe("AI · Guest · unverified");
    const avatar = container.querySelector("[data-dm-chip-avatar]");
    expect(avatar?.className).toContain("bg-blue-100");
  });

  it("no badge anywhere is a single letter", () => {
    const { container } = render(
      <>
        <AuthorKindBadge principalKind="user" />
        <AuthorKindBadge principalKind="agent" />
        <AuthorKindBadge principalId="gl_01LINK0000000000000000000A_n" />
      </>
    );
    for (const el of Array.from(container.querySelectorAll("span"))) {
      expect((el.textContent ?? "").length).toBeGreaterThan(1);
    }
  });
});

// ---------------------------------------------------------------------------
// 1. authorLabel — pure function
// ---------------------------------------------------------------------------

describe("authorLabel: resolves display label correctly", () => {
  it("returns a present author verbatim", () => {
    expect(authorLabel("Maya Chen")).toBe("Maya Chen");
  });

  it("returns 'Unattributed' for null", () => {
    expect(authorLabel(null)).toBe("Unattributed");
  });

  it("returns 'Unattributed' for empty string", () => {
    expect(authorLabel("")).toBe("Unattributed");
  });

  it("returns 'Unattributed' for undefined", () => {
    expect(authorLabel(undefined)).toBe("Unattributed");
  });

  it("never returns 'Unknown' for any input", () => {
    expect(authorLabel(null)).not.toBe("Unknown");
    expect(authorLabel("")).not.toBe("Unknown");
    expect(authorLabel(undefined)).not.toBe("Unknown");
    expect(authorLabel("Maya Chen")).not.toBe("Unknown");
  });
});

// ---------------------------------------------------------------------------
// 2. AuthorAttribution — present author with principalKind "user"
// ---------------------------------------------------------------------------

describe("AuthorAttribution: present author with principalKind 'user'", () => {
  it("shows the author name", () => {
    render(<AuthorAttribution author="Maya Chen" principalKind="user" />);
    expect(screen.getByText("Maya Chen")).toBeTruthy();
  });

  it("renders a human badge with aria-label 'human'", () => {
    render(<AuthorAttribution author="Maya Chen" principalKind="user" />);
    // The badge has aria-label="human" — getByRole finds elements with implicit/explicit roles
    // accessible by their accessible name. A generic span with aria-label can be queried via
    // getAllByRole("generic") but a more reliable approach is getByLabelText.
    const badge = screen.getByLabelText("human");
    expect(badge).toBeTruthy();
  });

  it("does NOT render 'Unknown' anywhere in output", () => {
    const { container } = render(
      <AuthorAttribution author="Maya Chen" principalKind="user" />
    );
    expect(container.textContent).not.toContain("Unknown");
  });
});

// ---------------------------------------------------------------------------
// 3. AuthorAttribution — agent badge
// ---------------------------------------------------------------------------

describe("AuthorAttribution: principalKind 'agent'", () => {
  it("shows the agent name", () => {
    render(<AuthorAttribution author="research-agent" principalKind="agent" />);
    expect(screen.getByText("research-agent")).toBeTruthy();
  });

  it("renders an agent badge with aria-label 'agent'", () => {
    render(<AuthorAttribution author="research-agent" principalKind="agent" />);
    const badge = screen.getByLabelText("agent");
    expect(badge).toBeTruthy();
  });

  it("does NOT render 'Unknown' anywhere in output", () => {
    const { container } = render(
      <AuthorAttribution author="research-agent" principalKind="agent" />
    );
    expect(container.textContent).not.toContain("Unknown");
  });
});

// ---------------------------------------------------------------------------
// 4. AuthorAttribution — null author -> "Unattributed", no badge, no "Unknown"
// ---------------------------------------------------------------------------

describe("AuthorAttribution: null author", () => {
  it("shows 'Unattributed'", () => {
    render(<AuthorAttribution author={null} />);
    expect(screen.getByText("Unattributed")).toBeTruthy();
  });

  it("does NOT render a kind badge (no aria-label 'human' or 'agent')", () => {
    render(<AuthorAttribution author={null} />);
    expect(screen.queryByLabelText("human")).toBeNull();
    expect(screen.queryByLabelText("agent")).toBeNull();
  });

  it("does NOT render 'Unknown' anywhere in output", () => {
    const { container } = render(<AuthorAttribution author={null} />);
    expect(container.textContent).not.toContain("Unknown");
  });
});

// ---------------------------------------------------------------------------
// 5. AnnotationChip with author "Maya Chen" -> name in output, not "Unknown"
// ---------------------------------------------------------------------------

describe("AnnotationChip: author attribution", () => {
  it("renders 'Maya Chen' when marker.author is 'Maya Chen'", () => {
    render(
      <ul>
        <AnnotationChip marker={marker({ author: "Maya Chen" })} />
      </ul>
    );
    expect(screen.getByText("Maya Chen")).toBeTruthy();
  });

  it("does NOT render 'Unknown' when marker.author is 'Maya Chen'", () => {
    const { container } = render(
      <ul>
        <AnnotationChip marker={marker({ author: "Maya Chen" })} />
      </ul>
    );
    expect(container.textContent).not.toContain("Unknown");
  });

  it("#765: a null author reads a muted 'Unattributed' with no avatar (fixture U)", () => {
    // #406 dropped the name entirely; #765 (spec §4.4) restores a muted
    // "Unattributed" so a missing attribution reads the same on every
    // surface, never blank and never "Someone". Still no avatar, no badge.
    const { container } = render(
      <ul>
        <AnnotationChip marker={marker({ author: null })} />
      </ul>
    );
    expect(container.textContent).not.toContain("Unknown");
    expect(container.textContent).not.toContain("Someone");
    expect(container.textContent).toContain("Unattributed");
    expect(container.querySelector("[data-dm-chip-avatar]")).toBeNull();
    expect(container.querySelector("[aria-label='agent'],[aria-label='human']")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 6. Same actor: chip author and history authorLabel produce identical visible name
// ---------------------------------------------------------------------------

describe("consistent attribution: chip and history show the same name for the same actor", () => {
  it("chip author 'Maya Chen' and authorLabel('Maya Chen') resolve to the same string", () => {
    // The chip renders authorLabel internally via AuthorAttribution.
    // We verify the chip shows the SAME string that authorLabel returns for that principal.
    const historyDisplayName = authorLabel("Maya Chen");
    render(
      <ul>
        <AnnotationChip marker={marker({ author: "Maya Chen" })} />
      </ul>
    );
    expect(screen.getByText(historyDisplayName)).toBeTruthy();
  });
});

describe("AuthorAttribution — routed through markerProvenance (#765)", () => {
  it("renders every stamp fixture exactly as the formatter decides", () => {
    for (const [id, stamp] of Object.entries(MARKER_STAMP_FIXTURES)) {
      const { container } = render(
        <AuthorAttribution
          author={stamp.author}
          principalId={stamp.principalId ?? null}
          principalKind={(stamp.principalKind ?? null) as "user" | "agent" | null}
        />
      );
      const p = markerProvenance(stamp);
      const nameSpan = container.querySelector(".truncate");
      expect(nameSpan?.textContent, id).toBe(p.subject);
      const badge = container.querySelector("[aria-label='agent'],[aria-label='human'],[aria-label='guest, unverified']");
      const expectedBadge = { agent: "AI", human: "Human", guest: "Guest · unverified", none: null }[p.subjectKind];
      expect(badge?.textContent ?? null, id).toBe(expectedBadge);
      expect(container.textContent, id).not.toMatch(/Unknown|Someone/);
      cleanup();
    }
  });

  it("keeps today's output: a present name is verbatim with title/aria-label; empty is Unattributed with no badge", () => {
    const { container } = render(<AuthorAttribution author="Maya Chen" principalKind="user" />);
    const name = container.querySelector(".truncate");
    expect(name?.textContent).toBe("Maya Chen");
    expect(name?.getAttribute("title")).toBe("Maya Chen");
    expect(name?.getAttribute("aria-label")).toBe("Maya Chen");
    cleanup();
    const { container: empty } = render(<AuthorAttribution author="" principalId="p_old" />);
    expect(empty.textContent).toBe("Unattributed");
    expect(empty.querySelector(".truncate")?.getAttribute("title")).toBeNull();
  });
});
