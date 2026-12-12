import { describe, expect, it, vi } from "vitest";
import {
  parseMarkers,
  serializeMarker,
  type Annotation,
  type ApprovalDecision,
} from "@draftmesh/contracts";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import { resolveApprovedSkillVersion } from "@draftmesh/daemon/docs/skill-package";

interface VersionFixture {
  versionId: string;
  text: string;
  kind?: "approval";
  decision?: ApprovalDecision;
}

const BASE = "---\nname: approval-generation\ndescription: test\n---\n";

function approval(overrides: Partial<Annotation> & {
  decision?: ApprovalDecision;
  contentHash?: string;
  versionId?: string;
} = {}): Annotation {
  const {
    decision = "approved",
    contentHash = "sha256:prose-a",
    versionId = "skill-before-decision",
    ...marker
  } = overrides;
  return {
    type: "approval",
    id: "approval-1",
    author: "Owner",
    principalId: "user-owner",
    principalKind: "user",
    timestamp: "2026-10-04T12:00:00.000Z",
    status: "open",
    replies: [],
    payload: { decision, contentHash, versionId },
    spliceByteOffset: 0,
    ...marker,
  };
}

function withMarkers(...markers: Annotation[]): string {
  return `${BASE}\n${markers.map((marker) => {
    const serialized = serializeMarker(marker);
    if (!serialized.ok) throw new Error(serialized.error);
    return serialized.marker;
  }).join("\n")}\n`;
}

function fakeStore(
  head: string,
  versions: VersionFixture[],
  opts: { unreadable?: ReadonlySet<string>; moreAfterEnd?: boolean } = {}
): DocStore & { history: ReturnType<typeof vi.fn>; readVersion: ReturnType<typeof vi.fn> } {
  const parsed = parseMarkers(head);
  const history = vi.fn(async (_path: string, query: { pageSize: number; cursor: string | null }) => {
    const start = query.cursor === null ? 0 : Number(query.cursor);
    const items = versions.slice(start, start + query.pageSize).map((version) => ({
      versionId: version.versionId,
      when: "now",
      whatChanged: "test",
      principal: "Owner",
      ...(version.kind === undefined ? {} : { kind: version.kind }),
      ...(version.decision === undefined ? {} : { decision: version.decision }),
    }));
    const end = start + items.length;
    const hasMore = end < versions.length || (opts.moreAfterEnd === true && end >= versions.length);
    return {
      ok: true as const,
      value: { items, hasMore, nextCursor: hasMore ? String(end) : null },
    };
  });
  const byId = new Map(versions.map((version) => [version.versionId, version.text]));
  const readVersion = vi.fn(async (_path: string, versionId: string) => {
    if (opts.unreadable?.has(versionId) === true || !byId.has(versionId)) {
      return { ok: false as const, error: { code: "not_found" as const } };
    }
    return { ok: true as const, value: { encoding: "text" as const, content: byId.get(versionId)! } };
  });
  return {
    read: vi.fn(async () => ({
      ok: true as const,
      value: {
        encoding: "text" as const,
        path: "SKILL.md",
        content: head,
        markers: parsed.annotations,
        degradedCount: parsed.degradedCount,
        duplicateIdCount: parsed.duplicateIdCount,
        versionId: versions[0]?.versionId ?? "head",
        contentHash: "sha256:head",
      },
    })),
    history,
    readVersion,
  } as unknown as DocStore & { history: ReturnType<typeof vi.fn>; readVersion: ReturnType<typeof vi.fn> };
}

async function resolvedPin(store: DocStore): Promise<string | null> {
  const result = await resolveApprovedSkillVersion(store, { approvalTrust: "history" });
  expect(result.ok).toBe(true);
  return result.ok ? result.value?.versionId ?? null : null;
}

describe("skill approval decision generations", () => {
  it("pins the approved generation after changes were requested with the same marker id", async () => {
    const requested = approval({ decision: "changes_requested", timestamp: "2026-10-04T11:00:00.000Z" });
    const approved = approval();
    const head = withMarkers(approved);
    const store = fakeStore(head, [
      { versionId: "v-approved", text: head, kind: "approval", decision: "approved" },
      { versionId: "v-requested", text: withMarkers(requested), kind: "approval", decision: "changes_requested" },
      { versionId: "v-before", text: BASE },
    ]);

    expect(await resolvedPin(store)).toBe("v-approved");
  });

  it("pins a repeated approval after the reviewed snapshot changes", async () => {
    const first = approval({ timestamp: "2026-10-04T11:00:00.000Z", versionId: "skill-snapshot-1" });
    const latest = approval({ timestamp: "2026-10-04T13:00:00.000Z", versionId: "skill-snapshot-2" });
    const head = withMarkers(latest);
    const store = fakeStore(head, [
      { versionId: "v-later-edit", text: head },
      { versionId: "v-second-approval", text: head, kind: "approval", decision: "approved" },
      { versionId: "v-first-approval", text: withMarkers(first), kind: "approval", decision: "approved" },
      { versionId: "v-before", text: BASE },
    ]);

    expect(await resolvedPin(store)).toBe("v-second-approval");
  });

  it("keeps the approval pin across note, reply, placement, and display-status edits", async () => {
    const original = approval();
    const decorated = approval({
      anchor: "moved display anchor",
      status: "resolved",
      replies: [{ author: "Owner", text: "display-only reply" }],
      payload: { ...original.payload, note: "display-only note" },
    });
    const head = withMarkers(decorated);
    const store = fakeStore(head, [
      { versionId: "v-display-edit", text: head },
      { versionId: "v-approval", text: withMarkers(original), kind: "approval", decision: "approved" },
      { versionId: "v-before", text: BASE },
    ]);

    expect(await resolvedPin(store)).toBe("v-approval");
  });

  // #887 spec D10.4: an author must approve.
  it("does not let a reviewer-stamped approval write unlock the gate", async () => {
    const reviewed = approval({ payload: { decision: "approved", contentHash: "sha256:prose-a", versionId: "skill-before-decision", seat: "reviewer" } });
    const head = withMarkers(reviewed);
    expect(parseMarkers(head).annotations[0]?.payload).toMatchObject({ seat: "reviewer" });
    const store = fakeStore(head, [
      { versionId: "v-reviewed", text: head, kind: "approval", decision: "approved" },
      { versionId: "v-before", text: BASE },
    ]);

    expect(await resolvedPin(store)).toBeNull();
    const local = await resolveApprovedSkillVersion(store, { approvalTrust: "marker" });
    expect(local).toEqual({ ok: true, value: null });
  });

  it("a newer reviewer approval never displaces an older author approval", async () => {
    const author = approval({ id: "approval-author", timestamp: "2026-10-04T11:00:00.000Z" });
    const reviewed = approval({
      id: "approval-reviewer",
      author: "Reviewer",
      principalId: "user-reviewer",
      timestamp: "2026-10-04T13:00:00.000Z",
      payload: { decision: "approved", contentHash: "sha256:prose-a", versionId: "skill-before-decision", seat: "reviewer" },
    });
    const head = withMarkers(author, reviewed);
    const store = fakeStore(head, [
      { versionId: "v-reviewed", text: head, kind: "approval", decision: "approved" },
      { versionId: "v-author", text: withMarkers(author), kind: "approval", decision: "approved" },
      { versionId: "v-before", text: BASE },
    ]);

    expect(await resolvedPin(store)).toBe("v-author");
  });

  it("fails the generation check when the reviewer stamp was stripped after the approval", async () => {
    const reviewed = approval({ payload: { decision: "approved", contentHash: "sha256:prose-a", versionId: "skill-before-decision", seat: "reviewer" } });
    const stripped = approval();
    const head = withMarkers(stripped);
    const store = fakeStore(head, [
      { versionId: "v-strip", text: head },
      { versionId: "v-reviewed", text: withMarkers(reviewed), kind: "approval", decision: "approved" },
      { versionId: "v-before", text: BASE },
    ]);

    expect(await resolvedPin(store)).toBeNull();
    // The walk read the approval write and found a DIFFERENT generation there.
    expect(store.readVersion).toHaveBeenCalledWith("SKILL.md", "v-reviewed");
  });

  const untrustedGenerationCases: Array<[string, VersionFixture[]]> = [
    ["copied", [
      { versionId: "v-copy", text: withMarkers(approval()) },
      { versionId: "v-gap", text: BASE },
      { versionId: "v-original", text: withMarkers(approval()), kind: "approval" as const, decision: "approved" as const },
    ]],
    ["tampered", [
      { versionId: "v-tamper", text: withMarkers(approval({ principalId: "user-attacker" })) },
      { versionId: "v-real", text: withMarkers(approval()), kind: "approval" as const, decision: "approved" as const },
      { versionId: "v-before", text: BASE },
    ]],
  ];

  it.each(untrustedGenerationCases)("does not inherit approval provenance from a %s generation introduced by a plain save", async (_case, versions) => {
    const store = fakeStore(versions[0]!.text, versions);
    expect(await resolvedPin(store)).toBeNull();
  });

  it("does not treat a marker-id substring as the same approval", async () => {
    const approved = approval();
    const similar = approval({ id: "approval-10" });
    const head = withMarkers(approved);
    const store = fakeStore(head, [
      { versionId: "v-approval", text: head, kind: "approval", decision: "approved" },
      { versionId: "v-similar", text: withMarkers(similar) },
      { versionId: "v-before", text: BASE },
    ]);

    expect(await resolvedPin(store)).toBe("v-approval");
  });

  it("fails closed for duplicate ids in the current or historical version", async () => {
    const marker = approval();
    const duplicateHead = withMarkers(marker, approval({ author: "Other" }));
    expect(await resolvedPin(fakeStore(duplicateHead, [{ versionId: "v-head", text: duplicateHead }]))).toBeNull();

    const head = withMarkers(marker);
    const historicalDuplicate = withMarkers(marker, approval({ author: "Other" }));
    expect(await resolvedPin(fakeStore(head, [
      { versionId: "v-head", text: head },
      { versionId: "v-duplicate", text: historicalDuplicate, kind: "approval", decision: "approved" },
      { versionId: "v-before", text: BASE },
    ]))).toBeNull();

    const unrelatedDuplicate = withMarkers(
      marker,
      approval({ id: "other", author: "One" }),
      approval({ id: "other", author: "Two" })
    );
    expect(await resolvedPin(fakeStore(head, [
      { versionId: "v-head", text: head },
      { versionId: "v-unrelated-duplicate", text: unrelatedDuplicate, kind: "approval", decision: "approved" },
      { versionId: "v-before", text: BASE },
    ]))).toBeNull();
  });

  it("fails closed for malformed or unreadable history", async () => {
    const marker = approval();
    const head = withMarkers(marker);
    const malformed = `${head}<!-- @draftmesh{"type":"approval","id":"broken"} -->\n`;
    expect(await resolvedPin(fakeStore(head, [
      { versionId: "v-head", text: head },
      { versionId: "v-malformed", text: malformed, kind: "approval", decision: "approved" },
    ]))).toBeNull();

    const unclosed = `${head}<!-- @draftmesh{"type":"approval"`;
    expect(await resolvedPin(fakeStore(head, [
      { versionId: "v-head", text: head },
      { versionId: "v-unclosed", text: unclosed, kind: "approval", decision: "approved" },
    ]))).toBeNull();

    expect(await resolvedPin(fakeStore(head, [
      { versionId: "v-head", text: head, kind: "approval", decision: "approved" },
      { versionId: "v-before", text: BASE },
    ], { unreadable: new Set(["v-head"]) }))).toBeNull();
  });

  it("stops at the 200-version bound without reading or trusting older history", async () => {
    const marker = approval();
    const head = withMarkers(marker);
    const versions = Array.from({ length: 200 }, (_, index) => ({
      versionId: `v-${index}`,
      text: head,
      ...(index === 199 ? { kind: "approval" as const, decision: "approved" as const } : {}),
    }));
    const store = fakeStore(head, versions, { moreAfterEnd: true });

    expect(await resolvedPin(store)).toBeNull();
    expect(store.history).toHaveBeenCalledTimes(8);
    expect(store.readVersion).toHaveBeenCalledTimes(200);
  });

  it("bounds empty continuation pages and rejects a repeated cursor", async () => {
    const marker = approval();
    const head = withMarkers(marker);
    const bounded = fakeStore(head, []);
    bounded.history.mockImplementation(async (_path: string, query: { cursor: string | null }) => ({
      ok: true,
      value: {
        items: [],
        hasMore: true,
        nextCursor: String((query.cursor === null ? -1 : Number(query.cursor)) + 1),
      },
    }));
    expect(await resolvedPin(bounded)).toBeNull();
    expect(bounded.history).toHaveBeenCalledTimes(200);
    expect(bounded.readVersion).not.toHaveBeenCalled();

    const repeated = fakeStore(head, []);
    repeated.history.mockResolvedValue({
      ok: true,
      value: { items: [], hasMore: true, nextCursor: "stuck" },
    });
    expect(await resolvedPin(repeated)).toBeNull();
    expect(repeated.history).toHaveBeenCalledTimes(2);
    expect(repeated.readVersion).not.toHaveBeenCalled();
  });

  it("fails closed before using any item from an oversized history page", async () => {
    const marker = approval();
    const head = withMarkers(marker);
    const versions = Array.from({ length: 201 }, (_, index) => ({
      versionId: `v-${index}`,
      text: index === 0 ? head : BASE,
      ...(index === 0 ? { kind: "approval" as const, decision: "approved" as const } : {}),
    }));
    const store = fakeStore(head, versions);
    store.history.mockResolvedValue({
      ok: true,
      value: {
        items: versions.map((version) => ({
          versionId: version.versionId,
          when: "now",
          whatChanged: "test",
          principal: "Owner",
          ...(version.kind === undefined ? {} : { kind: version.kind }),
          ...(version.decision === undefined ? {} : { decision: version.decision }),
        })),
        hasMore: false,
        nextCursor: null,
      },
    });

    expect(await resolvedPin(store)).toBeNull();
    expect(store.history).toHaveBeenCalledTimes(1);
    expect(store.readVersion).not.toHaveBeenCalled();
  });
});
