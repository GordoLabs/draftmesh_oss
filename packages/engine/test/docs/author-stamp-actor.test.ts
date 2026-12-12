/**
 * Phase 4 attribution: a write principal the host marked as an agent
 * (`DocPrincipal.actor`) stamps `principalKind: "agent"`, the person it works
 * for (`onBehalfOf`), and a per-write committer naming that person — and a
 * principal WITHOUT an actor resolves byte-for-byte as it always has.
 */
import { describe, expect, it } from "vitest";
import { resolveAuthorStamp } from "../../src/docs/author-stamp.js";
import type { DocPrincipal } from "../../src/docs/doc-store.js";

const MEMBER: DocPrincipal = {
  principalId: "01PAT",
  displayName: "Pat",
  email: "pat@example.com",
  principalKind: "user",
};

const AGENT: DocPrincipal = {
  principalId: "agent-01abc",
  displayName: "release-bot",
  email: "agent-01abc@draftmesh.agent",
  principalKind: "user",
  actor: { kind: "agent", onBehalfOf: { principalId: "01OWNER", displayName: "Robin" } },
};

describe("resolveAuthorStamp without an actor (regression: literal pre-Phase-4 output)", () => {
  it("supplied path", () => {
    expect(
      resolveAuthorStamp({ author: "Gauge", principalKind: "agent", principalId: "01GAUGE" }, MEMBER)
    ).toStrictEqual({
      marker: { author: "Gauge", principalId: "01GAUGE", principalKind: "agent" },
      commitAuthor: { name: "Gauge", email: "01GAUGE@draftmesh.agent" },
      usedFallback: false,
    });
    expect(resolveAuthorStamp({ author: "Dana", principalKind: "user" }, MEMBER)).toStrictEqual({
      marker: { author: "Dana", principalKind: "user" },
      commitAuthor: { name: "Dana", email: "dana@draftmesh.local" },
      usedFallback: false,
    });
    expect(resolveAuthorStamp({ author: "Some Bot" }, MEMBER)).toStrictEqual({
      marker: { author: "Some Bot", principalKind: "user" },
      commitAuthor: { name: "Some Bot", email: "some-bot@draftmesh.agent" },
      usedFallback: false,
    });
  });

  it("fallback path", () => {
    expect(resolveAuthorStamp({}, MEMBER)).toStrictEqual({
      marker: { author: "Pat", principalId: "01PAT", principalKind: "user" },
      commitAuthor: { name: "Pat", email: "pat@example.com" },
      usedFallback: true,
    });
    expect(resolveAuthorStamp({ author: "  " }, { ...MEMBER, email: null })).toStrictEqual({
      marker: { author: "Pat", principalId: "01PAT", principalKind: "user" },
      commitAuthor: { name: "Pat", email: "local-01PAT@draftmesh.local" },
      usedFallback: true,
    });
  });
});

describe("resolveAuthorStamp with an agent actor", () => {
  it("fallback path: agent kind, onBehalfOf and the member committer", () => {
    expect(resolveAuthorStamp({}, AGENT)).toStrictEqual({
      marker: {
        author: "release-bot",
        principalId: "agent-01abc",
        principalKind: "agent",
        onBehalfOf: { name: "Robin", principalId: "01OWNER" },
      },
      commitAuthor: { name: "release-bot", email: "agent-01abc@draftmesh.agent" },
      commitCommitter: { name: "Robin", email: "01OWNER@draftmesh.internal" },
      usedFallback: true,
    });
  });

  it("supplied path: agent kind, @draftmesh.agent email, onBehalfOf and the committer", () => {
    expect(
      resolveAuthorStamp({ author: "release-bot", principalKind: "agent", principalId: "agent-01abc" }, AGENT)
    ).toStrictEqual({
      marker: {
        author: "release-bot",
        principalId: "agent-01abc",
        principalKind: "agent",
        onBehalfOf: { name: "Robin", principalId: "01OWNER" },
      },
      commitAuthor: { name: "release-bot", email: "agent-01abc@draftmesh.agent" },
      commitCommitter: { name: "Robin", email: "01OWNER@draftmesh.internal" },
      usedFallback: false,
    });
  });

  it("a supplied principalKind 'user' (or none) cannot make an agent actor stamp as a person", () => {
    for (const principalKind of ["user", undefined] as const) {
      const stamp = resolveAuthorStamp(
        { author: "release-bot", ...(principalKind !== undefined ? { principalKind } : {}), principalId: "agent-01abc" },
        AGENT
      );
      expect(stamp.marker.principalKind).toBe("agent");
      expect(stamp.commitAuthor.email).toBe("agent-01abc@draftmesh.agent");
    }
    const noId = resolveAuthorStamp({ author: "Release Bot", principalKind: "user" }, AGENT);
    expect(noId.marker.principalKind).toBe("agent");
    expect(noId.commitAuthor.email).toBe("release-bot@draftmesh.agent");
  });

  it("an actor without onBehalfOf: agent kind, no onBehalfOf, no committer", () => {
    const bare: DocPrincipal = { ...AGENT, actor: { kind: "agent" } };
    for (const stamp of [resolveAuthorStamp({}, bare), resolveAuthorStamp({ author: "release-bot" }, bare)]) {
      expect(stamp.marker.principalKind).toBe("agent");
      expect("onBehalfOf" in stamp.marker).toBe(false);
      expect("commitCommitter" in stamp).toBe(false);
    }
  });

  it("a blank onBehalfOf displayName: no onBehalfOf, no committer", () => {
    const blank: DocPrincipal = {
      ...AGENT,
      actor: { kind: "agent", onBehalfOf: { principalId: "01OWNER", displayName: "   " } },
    };
    for (const stamp of [resolveAuthorStamp({}, blank), resolveAuthorStamp({ author: "release-bot" }, blank)]) {
      expect(stamp.marker.principalKind).toBe("agent");
      expect("onBehalfOf" in stamp.marker).toBe(false);
      expect("commitCommitter" in stamp).toBe(false);
    }
  });

  it("a system/sync (or blank) member id never becomes a committer", () => {
    for (const principalId of ["system", "sync", "", "a@b"]) {
      const odd: DocPrincipal = { ...AGENT, actor: { kind: "agent", onBehalfOf: { principalId, displayName: "Robin" } } };
      const stamp = resolveAuthorStamp({}, odd);
      expect(stamp.marker.principalKind).toBe("agent");
      expect("commitCommitter" in stamp).toBe(false);
    }
  });
});
