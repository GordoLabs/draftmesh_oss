import { describe, expect, it } from "vitest";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import {
  loadVersionHistory,
  derivePrincipalKind,
} from "@draftmesh/engine/history/version-history";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";

/** A hand-written fake: the seam without the sync-only members the version store rejects (#1407). */
type FakeBackend = Omit<VersionBackend, "branch" | "threeWayMerge" | "setRef" | "stageSnapshot">;
const asBackend = (fake: FakeBackend): VersionBackend => fake as VersionBackend;

const NOW = new Date(2026, 4, 31, 14, 30, 0).getTime();

describe("derivePrincipalKind", () => {
  it("derives kind from the commit author email domain", () => {
    expect(derivePrincipalKind("agent-aria-01@draftmesh.agent")).toBe("agent");
    expect(derivePrincipalKind("local-x@draftmesh.local")).toBe("user");
    // Real-email humans must NOT manufacture a badge.
    expect(derivePrincipalKind("someone@gmail.com")).toBeUndefined();
    expect(derivePrincipalKind(undefined)).toBeUndefined();
    expect(derivePrincipalKind("")).toBeUndefined();
  });
});

describe("loadVersionHistory principalKind derivation", () => {
  it("derives principalKind per-row from authorEmail, leaving real-email rows undefined", async () => {
    const fakeBackend: VersionBackend = asBackend({
      async log() {
        return {
          entries: [
            {
              id: "v3",
              message: "agent commit",
              createdAt: new Date().toISOString(),
              authorName: "Aria",
              authorEmail: "agent-aria-01@draftmesh.agent",
            },
            {
              id: "v2",
              message: "local commit",
              createdAt: new Date().toISOString(),
              authorName: "Local User",
              authorEmail: "local-x@draftmesh.local",
            },
            {
              id: "v1",
              message: "human commit",
              createdAt: new Date().toISOString(),
              authorName: "Someone",
              authorEmail: "someone@gmail.com",
            },
          ],
          nextCursor: null,
        };
      },
      async diff() {
        return [];
      },
      async commit() {
        return "v1";
      },
      async head() {
        return null;
      },
      async snapshot() {
        return {};
      },
      async parentOf() {
        return null;
      },
    });

    const page = await loadVersionHistory(fakeBackend, { pageSize: 10, now: NOW });

    expect(page.items.length).toBe(3);
    expect(page.items[0]!.principalKind).toBe("agent");
    expect(page.items[1]!.principalKind).toBe("user");
    expect(page.items[2]!.principalKind).toBeUndefined();
  });
});

describe("loadVersionHistory plainEdit classification (#604)", () => {
  const MARKER =
    '<!-- @draftmesh{"type":"comment","id":"m1","author":"Ada","principalKind":"user","timestamp":"2026-09-11T10:00:00.000Z","status":"open","payload":{"text":"tighten this"}} -->';

  function backendFor(input: {
    before: string | Uint8Array | null;
    after: string | Uint8Array | null;
    diff?: Array<{ path: string; status: "added" | "modified" | "deleted" }>;
    message?: string;
    authorEmail?: string | null;
  }): VersionBackend {
    const entries = [
      {
        id: "v2",
        message: input.message ?? "edit doc",
        createdAt: "2026-05-31T14:29:00.000Z",
        authorName: "Maya",
        ...(input.authorEmail === null
          ? {}
          : { authorEmail: input.authorEmail ?? "maya@draftmesh.local" }),
      },
      {
        id: "v1",
        message: "initial",
        createdAt: "2026-05-31T14:28:00.000Z",
        authorName: "Maya",
        authorEmail: "maya@draftmesh.local",
      },
    ];
    return asBackend({
      async log() { return { entries, nextCursor: null }; },
      async diff() { return input.diff ?? [{ path: "doc.md", status: "modified" }]; },
      async readFile(ref) { return ref === "v1" ? input.before : input.after; },
      async commit() { return "v2"; },
      async head() { return "v2"; },
      async snapshot() { return {}; },
      async parentOf() { return null; },
    });
  }

  async function classified(input: Parameters<typeof backendFor>[0]): Promise<true | undefined> {
    const page = await loadVersionHistory(backendFor(input), { pageSize: 10, now: NOW });
    return page.items[0]?.plainEdit;
  }

  it("marks one readable human prose edit while preserving identical marker envelopes", async () => {
    await expect(classified({
      before: `Before\n${MARKER}\n`,
      after: `After\n${MARKER}\n`,
    })).resolves.toBe(true);
  });

  it("omits eligibility for explicit acts, non-human attribution, and non-single modifications", async () => {
    await expect(classified({ before: "Before", after: "After", message: "restore doc.md from v1" }))
      .resolves.toBeUndefined();
    await expect(classified({ before: "Before", after: "After", message: "approve doc.md @ deadbeef by Maya" }))
      .resolves.toBeUndefined();
    await expect(classified({ before: "Before", after: "After", message: "accept suggestion m1 by Maya" }))
      .resolves.toBeUndefined();
    await expect(classified({ before: "Before", after: "After", authorEmail: "bot@draftmesh.agent" }))
      .resolves.toBeUndefined();
    await expect(classified({ before: "Before", after: "After", authorEmail: null }))
      .resolves.toBeUndefined();
    await expect(classified({
      before: "Before",
      after: "After",
      diff: [{ path: "doc.md", status: "modified" }, { path: "other.md", status: "modified" }],
    })).resolves.toBeUndefined();
    await expect(classified({
      before: "Before",
      after: "After",
      diff: [{ path: "doc.md", status: "added" }],
    })).resolves.toBeUndefined();
  });

  it("omits eligibility when markers change, content is unreadable, or content exceeds the cap", async () => {
    await expect(classified({
      before: `Before\n${MARKER}`,
      after: `After\n${MARKER.replace("tighten this", "changed marker")}`,
    })).resolves.toBeUndefined();
    await expect(classified({
      before: `Same prose\n${MARKER}`,
      after: `Same prose\n${MARKER.replace("tighten this", "changed marker")}`,
    })).resolves.toBeUndefined();
    const unclosed = '<!-- @draftmesh{"type":"comment","id":"m1"';
    await expect(classified({
      before: `Before\n${unclosed}`,
      after: `After\n${unclosed}`,
    })).resolves.toBeUndefined();
    await expect(classified({ before: new Uint8Array([0xff]), after: "After" }))
      .resolves.toBeUndefined();
    await expect(classified({ before: "a".repeat(1_000_001), after: "b".repeat(1_000_001) }))
      .resolves.toBeUndefined();
  });
});

describe("loadVersionHistory committer fields are ignored without the host option (issue #765)", () => {
  // Fixture N: a local commit whose committer LOOKS like a hosted account. On
  // every host that does not vouch for its committers (the daemon passes no
  // option), the committer is never read — not as the author, not as
  // delegation.
  const entries = [
    {
      id: "v2",
      message: "agent save",
      createdAt: "2026-05-31T14:29:00.000Z",
      authorName: "Claude Code",
      authorEmail: "agent-claude-code@draftmesh.agent",
      committerName: "Robin Lee",
      committerEmail: "row-robin@draftmesh.internal",
    },
    {
      id: "v1",
      message: "initial",
      createdAt: "2026-05-31T14:28:00.000Z",
      authorName: "Maya",
      authorEmail: "maya@draftmesh.local",
      committerName: "Robin Lee",
      committerEmail: "row-robin@draftmesh.internal",
    },
  ];
  const backend: VersionBackend = asBackend({
    async log() { return { entries, nextCursor: null }; },
    async diff() { return [{ path: "doc.md", status: "modified" as const }]; },
    async readFile(ref) { return ref === "v1" ? "Before\n" : "After\n"; },
    async commit() { return "v2"; },
    async head() { return "v2"; },
    async snapshot() { return {}; },
    async parentOf() { return null; },
  });

  it("without delegationEvidence: no onBehalfOf, and the existing fields are untouched", async () => {
    const page = await loadVersionHistory(backend, { pageSize: 10, now: NOW });
    expect(page.items).toHaveLength(2);
    for (const item of page.items) {
      expect(item.onBehalfOf).toBeUndefined();
      expect(item.actor).toBeUndefined();
    }
    expect(page.items[0]).toMatchObject({
      principal: "Claude Code",
      principalKind: "agent",
      principalId: "agent-claude-code",
      attribution: "agent",
    });
    // The root row (a human author) is not credited to the committer either.
    expect(page.items[1]).toMatchObject({ principal: "Maya", attribution: "self-asserted" });
  });

  it("with delegationEvidence: only the agent-authored row reads as delegated", async () => {
    const page = await loadVersionHistory(backend, {
      pageSize: 10,
      now: NOW,
      delegationEvidence: "hosted-committer",
    });
    expect(page.items[0]!.onBehalfOf).toEqual({ name: "Robin Lee", principalId: "row-robin" });
    expect(page.items[0]!.principal).toBe("Claude Code");
    // A human author with a distinct internal committer is not delegation.
    expect(page.items[1]!.onBehalfOf).toBeUndefined();
  });

  it("an entry from a backend that reports no committer never reads as delegated", async () => {
    const bare: VersionBackend = {
      ...backend,
      async log() {
        return {
          entries: entries.map(({ committerName: _n, committerEmail: _e, ...rest }) => rest),
          nextCursor: null,
        };
      },
    };
    const page = await loadVersionHistory(bare, { pageSize: 10, now: NOW, delegationEvidence: "hosted-committer" });
    expect(page.items.map((i) => i.onBehalfOf)).toEqual([undefined, undefined]);
  });
});

describe("loadVersionHistory textChange on the requested path (#740 D2/D3)", () => {
  const AUTHOR = { name: "Maya", email: "maya@draftmesh.local" };
  const COMMENT =
    '<!-- @draftmesh{"type":"comment","id":"m1","author":"Raj","principalKind":"user","timestamp":"2026-10-24T10:00:00.000Z","status":"open","payload":{"text":"which number?"}} -->';
  const REPLY = COMMENT.replace('"id":"m1"', '"id":"m2"').replace("which number?", "v1");
  async function repo(): Promise<VersionBackend> {
    return createTestVersionBackend();
  }

  async function flags(backend: VersionBackend, path: string): Promise<Array<[string, boolean | undefined]>> {
    const page = await loadVersionHistory(backend, { pageSize: 50, now: NOW, path });
    return page.items.map((item) => [item.whatChanged, item.textChange]);
  }

  it("textChange is false for a comment-only version and true for the root", async () => {
    const b = await repo();
    await b.commit({ files: { "prd.md": "# PRD\n\nShip it.\n" }, message: "create", author: AUTHOR });
    await b.commit({ files: { "prd.md": `# PRD\n\nShip it.\n${COMMENT}\n` }, message: "comment", author: AUTHOR });
    await b.commit({
      files: { "prd.md": `# PRD\n\nShip it.\n${COMMENT}\n${REPLY}\n` },
      message: "comment",
      author: AUTHOR,
    });
    const items = (await loadVersionHistory(b, { pageSize: 50, now: NOW, path: "prd.md" })).items;
    expect(items.map((i) => i.textChange)).toEqual([false, false, true]);
  });

  it("textChange is true for a mixed marker and prose commit", async () => {
    const b = await repo();
    await b.commit({ files: { "prd.md": "Ship it.\n" }, message: "create", author: AUTHOR });
    await b.commit({ files: { "prd.md": `Ship it today.\n${COMMENT}\n` }, message: "edit", author: AUTHOR });
    expect((await flags(b, "prd.md")).map(([, f]) => f)).toEqual([true, true]);
  });

  it("an approval commit is classified by its bytes: one that absorbed an uncaptured prose edit is a text change", async () => {
    const b = await repo();
    await b.commit({ files: { "prd.md": "Ship it.\n" }, message: "create", author: AUTHOR });
    // The approval commit message makes the row an approval; its bytes alone decide textChange.
    const approval = COMMENT;
    // A clean sign-off: only its marker is new.
    await b.commit({
      files: { "prd.md": `Ship it.\n${approval}\n` },
      message: "approve prd.md @ deadbeef by Raj",
      author: AUTHOR,
    });
    // A disk edit inside the capture debounce, committed under the next sign-off.
    await b.commit({
      files: { "prd.md": `Ship it now.\n${approval}\n${approval.replace('"id":"m1"', '"id":"m3"')}\n` },
      message: "approve prd.md @ deadbeef by Dana",
      author: AUTHOR,
    });
    const items = (await loadVersionHistory(b, { pageSize: 50, now: NOW, path: "prd.md" })).items;
    expect(items.map((i) => [i.kind, i.textChange])).toEqual([
      ["approval", true],
      ["approval", false],
      [undefined, true],
    ]);
  });

  it("textChange is true for an oversized document even when only markers changed", async () => {
    const b = await repo();
    const big = "a".repeat(1_000_001);
    await b.commit({ files: { "big.md": big }, message: "create", author: AUTHOR });
    await b.commit({ files: { "big.md": `${big}\n${COMMENT}\n` }, message: "comment", author: AUTHOR });
    expect((await flags(b, "big.md")).map(([, f]) => f)).toEqual([true, true]);
  });

  it("is judged on the requested path when another file changed in the same commit", async () => {
    const b = await repo();
    await b.commit({ files: { "prd.md": "Ship it.\n", "notes.md": "Notes\n" }, message: "create", author: AUTHOR });
    // One capture: a comment on prd.md and a prose edit to notes.md.
    await b.commit({
      files: { "prd.md": `Ship it.\n${COMMENT}\n`, "notes.md": "Notes, revised\n" },
      message: "auto: save",
      author: AUTHOR,
    });
    expect(await flags(b, "prd.md")).toEqual([["Updated 2 files", false], ["Saved version", true]]);
    expect(await flags(b, "notes.md")).toEqual([["Updated 2 files", true], ["Saved version", true]]);
  });

  it("every byte change of a markerless format is a text change, and so is a delete", async () => {
    const b = await repo();
    await b.commit({ files: { "data.json": "{\"a\":1}\n", "prd.md": "Ship it.\n" }, message: "create", author: AUTHOR });
    await b.commit({ files: { "data.json": "{\"a\": 1}\n" }, message: "edit", author: AUTHOR });
    await b.commit({ files: { "prd.md": `Ship it.\n${COMMENT}\n` }, message: "comment", author: AUTHOR });
    await b.commit({ files: {}, deletePaths: ["prd.md"], message: "delete", author: AUTHOR });
    expect((await flags(b, "data.json")).map(([, f]) => f)).toEqual([true, true]);
    const prd = await loadVersionHistory(b, { pageSize: 50, now: NOW, path: "prd.md" });
    expect(prd.items.map((i) => i.textChange)).toEqual([true, false, true]);
  });

  // Issue #1713 (specs/copyright-takedown-disable-design.md 5.2 "History
  // labels"). The in-memory backend has no seal, so a takedown-kind commit's
  // removal is visible in its diff — which is what the version store reports
  // once a restore has cleared the stamps.
  describe("a takedown-kind version (#1713)", () => {
    const SYSTEM = { name: "DraftMesh", email: "system@draftmesh.internal" };

    it("reads 'Made this document unavailable' on the path's History, is not a `deleted` row, and the restore keeps its wording", async () => {
      const b = await repo();
      await b.commit({ files: { "prd.md": "Ship it.\n", "notes.md": "Notes\n" }, message: "create", author: AUTHOR });
      const v2 = await b.commit({ files: { "prd.md": "Ship it now.\n" }, message: "edit", author: AUTHOR });
      await b.commit({
        files: {},
        deletePaths: ["prd.md"],
        message: "disable prd.md (copyright complaint DMCA-2026-001)",
        author: SYSTEM,
        kind: "takedown",
      });
      await b.commit({
        files: { "prd.md": "Ship it now.\n" },
        message: `restore prd.md from ${v2}`,
        author: SYSTEM,
        kind: "rollback",
      });
      const page = await loadVersionHistory(b, { pageSize: 50, now: NOW, path: "prd.md" });
      expect(page.items.map((i) => [i.whatChanged, i.kind, i.attribution, i.principal])).toEqual([
        ["Restored prd.md from v2", undefined, "system", "DraftMesh"],
        ["Made this document unavailable", undefined, "system", "DraftMesh"],
        ["Edited prd.md", undefined, "self-asserted", "Maya"],
        ["Saved version", undefined, "self-asserted", "Maya"],
      ]);
      // No `deleted` block: a takedown is not a customer delete.
      expect(page.deleted).toBeUndefined();
    });

    it("names the document on the workspace-wide list", async () => {
      const b = await repo();
      await b.commit({ files: { "prd.md": "Ship it.\n" }, message: "create", author: AUTHOR });
      await b.commit({ files: {}, deletePaths: ["prd.md"], message: "disable prd.md", author: SYSTEM, kind: "takedown" });
      const page = await loadVersionHistory(b, { pageSize: 50, now: NOW });
      expect(page.items.map((i) => i.whatChanged)).toEqual(["Made prd.md unavailable", "Saved version"]);
    });

    it("a delete-kind version keeps 'Deleted <path>', and a takedown whose diff reports nothing (still sealed) keeps the plain label", async () => {
      const b = await repo();
      await b.commit({ files: { "prd.md": "Ship it.\n", "x.md": "x\n" }, message: "create", author: AUTHOR });
      await b.commit({ files: {}, deletePaths: ["prd.md"], message: "delete", author: AUTHOR, kind: "delete" });
      // A takedown-kind commit that removed nothing the reader can see.
      await b.commit({ files: { "x.md": "x\n" }, message: "disable y.md", author: SYSTEM, kind: "takedown" });
      const page = await loadVersionHistory(b, { pageSize: 50, now: NOW });
      expect(page.items.map((i) => i.whatChanged)).toEqual(["Saved version", "Deleted prd.md", "Saved version"]);
      const prd = await loadVersionHistory(b, { pageSize: 50, now: NOW, path: "prd.md" });
      expect(prd.items.map((i) => [i.whatChanged, i.kind])).toEqual([
        ["Deleted prd.md", "deleted"],
        ["Saved version", undefined],
      ]);
    });
  });

  it("the unfiltered page carries no textChange or versionOrdinal", async () => {
    const b = await repo();
    await b.commit({ files: { "prd.md": "Ship it.\n" }, message: "create", author: AUTHOR });
    await b.commit({ files: { "prd.md": `Ship it.\n${COMMENT}\n` }, message: "comment", author: AUTHOR });
    const page = await loadVersionHistory(b, { pageSize: 50, now: NOW });
    expect(page.items.every((i) => i.textChange === undefined && i.versionOrdinal === undefined)).toBe(true);
  });
});
