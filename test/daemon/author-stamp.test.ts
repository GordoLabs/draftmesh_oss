import { describe, it, expect } from "vitest";
import { resolveAuthorStamp } from "@draftmesh/engine/docs/author-stamp";
import type { AuthorInput, AuthorStamp } from "@draftmesh/engine/docs/author-stamp";
import type { DocPrincipal } from "@draftmesh/engine/docs/doc-store";
import { derivePrincipalKind } from "@draftmesh/engine/history/version-history";

const mayaPrincipal: DocPrincipal = {
  principalId: "p1",
  displayName: "Maya Chen",
  email: "maya@example.com",
  principalKind: "user",
};

// Test 1: No author supplied + principal with email
describe("resolveAuthorStamp — no author supplied (undefined)", () => {
  it("uses local principal displayName, principalId, principalKind=user; commitAuthor from localPrincipalCommitAuthor; usedFallback=true", () => {
    const result: AuthorStamp = resolveAuthorStamp({}, mayaPrincipal);

    expect(result.marker.author).toBe("Maya Chen");
    expect(result.marker.principalId).toBe("p1");
    expect(result.marker.principalKind).toBe("user");
    expect(result.commitAuthor.name).toBe("Maya Chen");
    expect(result.commitAuthor.email).toBe("maya@example.com");
    expect(result.usedFallback).toBe(true);
  });
});

// Test 2: author null / "" / whitespace-only → all treated as not supplied → local fallback
describe("resolveAuthorStamp — author null, empty, or whitespace-only", () => {
  it("author: null → local fallback", () => {
    const result = resolveAuthorStamp({ author: null }, mayaPrincipal);
    expect(result.marker.author).toBe("Maya Chen");
    expect(result.usedFallback).toBe(true);
  });

  it("author: '' → local fallback", () => {
    const result = resolveAuthorStamp({ author: "" }, mayaPrincipal);
    expect(result.marker.author).toBe("Maya Chen");
    expect(result.usedFallback).toBe(true);
  });

  it("author: '   ' (whitespace only) → local fallback", () => {
    const result = resolveAuthorStamp({ author: "   " }, mayaPrincipal);
    expect(result.marker.author).toBe("Maya Chen");
    expect(result.usedFallback).toBe(true);
  });
});

// Test 3: Agent supplied with author + principalKind + principalId
describe("resolveAuthorStamp — agent path, full input", () => {
  it("uses supplied author, principalKind=agent, principalId=ag-1; commitAuthor email from principalId; usedFallback=false", () => {
    const input: AuthorInput = {
      author: "research-agent",
      principalKind: "agent",
      principalId: "ag-1",
    };
    const result = resolveAuthorStamp(input, mayaPrincipal);

    expect(result.marker.author).toBe("research-agent");
    expect(result.marker.principalKind).toBe("agent");
    expect(result.marker.principalId).toBe("ag-1");
    expect(result.commitAuthor.name).toBe("research-agent");
    expect(result.commitAuthor.email).toBe("ag-1@draftmesh.agent");
    expect(result.usedFallback).toBe(false);
  });
});

// Test 4: Agent supplied without principalId → slug-based email
describe("resolveAuthorStamp — agent path, no principalId", () => {
  it("marker has no principalId; commitAuthor.email is slug-based", () => {
    const input: AuthorInput = {
      author: "research-agent",
      principalKind: "agent",
    };
    const result = resolveAuthorStamp(input, mayaPrincipal);

    expect(result.marker.author).toBe("research-agent");
    expect(result.marker.principalKind).toBe("agent");
    expect(result.marker.principalId).toBeUndefined();
    expect(result.commitAuthor.email).toBe("research-agent@draftmesh.agent");
    expect(result.usedFallback).toBe(false);
  });
});

// Test 5: Explicit author, missing principalKind → defaults to principal.principalKind
describe("resolveAuthorStamp — explicit author, no principalKind supplied", () => {
  it("principalKind defaults to principal.principalKind ('user'); no principalId in marker", () => {
    const input: AuthorInput = {
      author: "Some Human",
    };
    const result = resolveAuthorStamp(input, mayaPrincipal);

    expect(result.marker.author).toBe("Some Human");
    expect(result.marker.principalKind).toBe("user");
    expect(result.marker.principalId).toBeUndefined();
    expect(result.usedFallback).toBe(false);
  });
});

// Test 6: Fallback commit email synthesis when principal.email is null
describe("resolveAuthorStamp — fallback path with null email", () => {
  it("commitAuthor.email is synthesized as local-<principalId>@draftmesh.local", () => {
    const nullEmailPrincipal: DocPrincipal = {
      principalId: "p2",
      displayName: "Offline User",
      email: null,
      principalKind: "user",
    };
    const result = resolveAuthorStamp({}, nullEmailPrincipal);

    expect(result.marker.author).toBe("Offline User");
    expect(result.commitAuthor.email).toBe("local-p2@draftmesh.local");
    expect(result.usedFallback).toBe(true);
  });
});

// Test 7: marker.author is never null/empty in any branch
describe("resolveAuthorStamp — marker.author invariant", () => {
  const cases: Array<[string, AuthorInput, DocPrincipal]> = [
    ["undefined author + email principal", {}, mayaPrincipal],
    ["null author + email principal", { author: null }, mayaPrincipal],
    ["empty author + email principal", { author: "" }, mayaPrincipal],
    ["whitespace author + email principal", { author: "   " }, mayaPrincipal],
    [
      "undefined author + null-email principal",
      {},
      {
        principalId: "p3",
        displayName: "Local Dev",
        email: null,
        principalKind: "user",
      },
    ],
    [
      "agent author supplied",
      { author: "bot", principalKind: "agent", principalId: "b1" },
      mayaPrincipal,
    ],
  ];

  for (const [label, input, principal] of cases) {
    it(`marker.author is never null/empty: ${label}`, () => {
      const result = resolveAuthorStamp(input, principal);
      expect(result.marker.author).toBeTruthy();
      expect(typeof result.marker.author).toBe("string");
      expect(result.marker.author.length).toBeGreaterThan(0);
    });
  }
});

// Test 8: B4 — fallback reads principalKind from the principal field, not a literal "user"
describe("resolveAuthorStamp — fallback uses principal.principalKind field, not a literal (B4)", () => {
  it("fallback stamp.principalKind === mayaPrincipal.principalKind (documents that the field is read)", () => {
    // With the current type system DocPrincipal.principalKind is always "user", so this
    // test is partly a contract-documentation test. The key assertion is that the
    // implementation reads principal.principalKind rather than hardcoding "user" —
    // so when a new variant is introduced the fallback path will propagate it correctly.
    const result = resolveAuthorStamp({}, mayaPrincipal);
    expect(result.marker.principalKind).toBe(mayaPrincipal.principalKind);
    expect(result.usedFallback).toBe(true);
  });

  it("fallback stamp.principalKind tracks principal.principalKind for a non-default value (future-variant guard)", () => {
    // Type-cast to simulate a future principalKind variant (e.g. "agent" in a seam refactor).
    // Before the B4 fix (which hard-coded "user"), this test would fail for any non-"user" variant.
    const customPrincipal = {
      ...mayaPrincipal,
      principalKind: "agent",
    } as unknown as typeof mayaPrincipal;

    const result = resolveAuthorStamp({}, customPrincipal);
    expect(result.marker.principalKind).toBe("agent");
    expect(result.usedFallback).toBe(true);
  });
});

// Test 9: bug 869f172a012f — the supplied-author branch used to mint
// @draftmesh.agent unconditionally, so every human (and now guest) comment came
// back from version history wearing an "AI" badge. The commit-email DOMAIN is
// the display-only kind hint `derivePrincipalKind` reads, and it is keyed on the
// WIRE `input.principalKind`, not the resolved one.
describe("resolveAuthorStamp — supplied author, commit-email domain by principalKind (869f172a012f)", () => {
  it("principalKind 'user' + principalId → <principalId>@draftmesh.local", () => {
    const input: AuthorInput = {
      author: "Elena Marsh",
      principalKind: "user",
      principalId: "u-77",
    };
    const result = resolveAuthorStamp(input, mayaPrincipal);

    expect(result.marker.author).toBe("Elena Marsh");
    expect(result.marker.principalKind).toBe("user");
    expect(result.commitAuthor.email).toBe("u-77@draftmesh.local");
    expect(result.usedFallback).toBe(false);
  });

  it("principalKind 'user' with NO principalId → slugged author @draftmesh.local", () => {
    const input: AuthorInput = {
      author: "Elena Marsh",
      principalKind: "user",
    };
    const result = resolveAuthorStamp(input, mayaPrincipal);

    expect(result.marker.principalId).toBeUndefined();
    expect(result.commitAuthor.email.endsWith("@draftmesh.local")).toBe(true);
    expect(result.commitAuthor.email).toBe("elena-marsh@draftmesh.local");
  });

  it("NO principalKind on the wire → still @draftmesh.agent (prior behaviour preserved)", () => {
    // Deliberately NOT keyed on the resolved principalKind: that falls back to
    // principal.principalKind, which is "user" for the session principal behind
    // every agent write. Reading it here would flip the agent path to
    // @draftmesh.local and lose the badge that IS correct. An absent wire kind
    // must therefore keep the pre-fix domain byte-for-byte.
    const input: AuthorInput = { author: "research-agent", principalId: "ag-9" };
    const result = resolveAuthorStamp(input, mayaPrincipal);

    expect(result.marker.principalKind).toBe("user"); // resolved from the principal
    expect(result.commitAuthor.email).toBe("ag-9@draftmesh.agent");
  });

  it("principalKind 'service_account' → @draftmesh.agent", () => {
    // derivePrincipalKind only round-trips "user"/"agent", so there is no domain
    // that would carry service_account faithfully; "agent" is the closer of the
    // two (non-human actor).
    const input: AuthorInput = {
      author: "ci-bot",
      principalKind: "service_account",
      principalId: "svc-3",
    };
    const result = resolveAuthorStamp(input, mayaPrincipal);

    expect(result.marker.principalKind).toBe("service_account");
    expect(result.commitAuthor.email).toBe("svc-3@draftmesh.agent");
  });
});

// Test 10: the round trip that bug 869f172a012f actually broke — a guest-shaped
// stamp must come back out of version history as "user", not "agent".
describe("resolveAuthorStamp — guest stamp round-trips through derivePrincipalKind (869f172a012f)", () => {
  it("guest comment stamp → @draftmesh.local → derivePrincipalKind 'user'", () => {
    const input: AuthorInput = {
      author: "Elena",
      principalKind: "user",
      principalId: "gl_01ABC_xyz",
    };
    const result = resolveAuthorStamp(input, mayaPrincipal);

    expect(result.commitAuthor.email).toBe("gl_01ABC_xyz@draftmesh.local");
    expect(derivePrincipalKind(result.commitAuthor.email)).toBe("user");
    expect(derivePrincipalKind(result.commitAuthor.email)).not.toBe("agent");
  });
});
