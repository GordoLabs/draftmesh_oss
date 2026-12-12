// @vitest-environment jsdom
//
// Unit tests for IdentityDisplay (ENH-1a) and AttributionAdvisory (#42).
//
// Covered ACs (IdentityDisplay — the display-only header text, ENH-1a):
//   8. Shows "Commenting as <name>" with no input/Save button.
//   9. Never renders "Unknown"; falls back to "Unattributed" when no name is known.
//  10. Loading state shows visible text (not blank).

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttributionAdvisory, IdentityDisplay } from "../src/ui/identity-affordance";
import type { IdentityStore, IdentityState, CurrentPrincipal } from "../src/workspaces/identity-store";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makePrincipal(overrides?: Partial<CurrentPrincipal>): CurrentPrincipal {
  return {
    principalId: "p-test",
    displayName: "Alice",
    email: "alice@example.com",
    principalKind: "user",
    ...overrides,
  };
}


function makeStore(initialState: IdentityState): IdentityStore & {
  load: ReturnType<typeof vi.fn<IdentityStore["load"]>>;
  _setState: (s: IdentityState) => void;
} {
  let state = initialState;
  const listeners = new Set<() => void>();
  const load = vi.fn<IdentityStore["load"]>();

  return {
    getState: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    load,
    refresh: async () => {},
    _setState: (next: IdentityState) => {
      state = next;
      listeners.forEach((fn) => fn());
    },
  };
}

// ---------------------------------------------------------------------------
// IdentityDisplay (ENH-1a): display-only header text — no input, no Save.
// ---------------------------------------------------------------------------

describe("IdentityDisplay AC8: shows 'Commenting as <name>', no input/Save", () => {
  it("renders 'Commenting as <name>' from a ready store", () => {
    const store = makeStore({ kind: "ready", principal: makePrincipal({ displayName: "Alice" }) });
    render(<IdentityDisplay store={store} />);

    expect(screen.getByText("Commenting as Alice")).toBeTruthy();
  });

  it("renders no input and no Save button", () => {
    const store = makeStore({ kind: "ready", principal: makePrincipal({ displayName: "Alice" }) });
    render(<IdentityDisplay store={store} />);

    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /save display name/i })).toBeNull();
    expect(screen.queryByRole("form")).toBeNull();
  });
});

describe("IdentityDisplay AC9: never 'Unknown'; falls back to 'Unattributed'", () => {
  it("shows lastKnown displayName when load failed", () => {
    const lastKnown = makePrincipal({ displayName: "Alice (last known)" });
    const store = makeStore({ kind: "error", lastKnown });
    render(<IdentityDisplay store={store} />);

    expect(screen.getByText("Commenting as Alice (last known)")).toBeTruthy();
    expect(screen.queryByText(/Unknown/)).toBeNull();
  });

  it("falls back to 'Unattributed' when lastKnown is null; never 'Unknown'", () => {
    const store = makeStore({ kind: "error", lastKnown: null });
    render(<IdentityDisplay store={store} />);

    expect(screen.getByText("Commenting as Unattributed")).toBeTruthy();
    expect(screen.queryByText(/Unknown/)).toBeNull();
  });
});

describe("IdentityDisplay AC10: loading state shows visible text", () => {
  it("shows a loading message (not blank) during loading state", () => {
    const store = makeStore({ kind: "loading" });
    render(<IdentityDisplay store={store} />);

    const status = screen.getByRole("status");
    expect(status.textContent?.trim().length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// AttributionAdvisory (IDENT-008): honest-not-verified free-tier advisory.
// ---------------------------------------------------------------------------

describe("AttributionAdvisory: tier-aware attribution advisory (issue #42)", () => {
  it("renders visible advisory text", () => {
    render(<AttributionAdvisory />);
    expect(screen.getByText(/self-asserted, not verified/i)).toBeTruthy();
  });

  it("default (no assurance prop) renders the free/local self-asserted line", () => {
    render(<AttributionAdvisory />);
    expect(
      screen.getByText(/attribution is self-asserted, not verified/i)
    ).toBeTruthy();
  });

  it('assurance="account" credits the verified account for new versions (Option C)', () => {
    render(<AttributionAdvisory assurance="account" />);
    const t = screen.getByText(/verified account/i).textContent!;
    expect(t.toLowerCase()).toContain("verified account");
  });

  it('assurance="account" still names the unverified-name caveat — never over-claims the mixed history', () => {
    // Option A (silently hiding the caveat when signed in) was rejected: older
    // rows stay self-asserted forever (ADR-007 §4), so the account copy must
    // keep saying so, or a blank line reads as "everything verified". #1647 put
    // the caveat in plain words ("a name nobody verified") and credits an
    // agent's edits to its credential.
    render(<AttributionAdvisory assurance="account" />);
    const t = screen.getByText(/verified account/i).textContent!;
    expect(t.toLowerCase()).toContain("older versions may carry a name nobody verified");
  });

  it("is screen-reader reachable but not interactive (no focus trap)", () => {
    render(<AttributionAdvisory />);

    expect(screen.queryByRole("button", { name: /attribution/i })).toBeNull();

    const node = screen.getByText(/self-asserted, not verified/i);
    expect(node.closest("button")).toBeNull();
    expect(node.closest("a")).toBeNull();
    expect(node.textContent?.trim().length ?? 0).toBeGreaterThan(0);
  });

  it("never positively claims attribution is 'verified' — only the negated phrase is allowed", () => {
    render(<AttributionAdvisory />);

    const t = screen.getByText(/self-asserted, not verified/i).textContent!;
    expect(t.toLowerCase()).toContain("not verified");
    // After stripping the negated phrase, "verified" must not remain anywhere.
    expect(/(?<!not )verified/i.test(t.replace(/not verified/gi, ""))).toBe(false);
  });
});
