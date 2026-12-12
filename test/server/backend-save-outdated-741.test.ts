// Issue #741 (stale-signoff spec D12): a cloud save, and a cloud Accept, that
// move the prose under a standing sign-off answer `outdated` — whose decision
// this write took from current to out of date. A marker-only write and a
// Reject list nobody. Over the in-memory version store; no Postgres.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { serializeMarker } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";
import { contentHash } from "@draftmesh/engine/docs/content-hash";
import type { DocPrincipal } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { createTestVersionBackend, seedSnapshot } from "../helpers/version-store-fixture.js";

const SESSION: DocPrincipal = {
  principalId: "user_caliper",
  displayName: "Caliper",
  email: "caliper@example.com",
  principalKind: "user",
};

const PATH = "eco.md";
const PROSE = "# ECO-114\n\nBoss wall at port: 2.60 mm.\n";
const EDITED = "# ECO-114\n\nBoss wall at port: 2.50 mm.\n";

function approval(id: string, author: string, principalId: string, pins: string): string {
  const r = serializeMarker({
    type: "approval",
    id,
    author,
    principalId,
    principalKind: "user",
    timestamp: "2026-10-25T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: { decision: "approved", contentHash: contentHash(pins) },
    spliceByteOffset: 0,
  } as Annotation);
  if (!r.ok) throw new Error(r.error);
  return r.marker;
}

/** Markers appended with no separator: the stripped text is the prose exactly. */
const doc = (prose: string, ...markers: string[]): string => `${prose}${markers.join("")}`;
const GRACE = approval("a-grace", "Grace Okafor", "user_grace", PROSE);
const KENJI = approval("a-kenji", "Kenji Tanaka", "user_kenji", PROSE);

beforeEach(() => resetTipSnapshotCache());

async function harness(seed: Record<string, string>) {
  const backend = createTestVersionBackend();
  const versionId = await seedSnapshot(backend, seed, {
    message: "seed",
    author: { name: "Seed", email: "seed@example.com" },
  });
  const store = createBackendDocStore({
    backend,
    maxDocumentBytes: 1_000_000,
    workspaceId: "ws-outdated",
    audit: { record: vi.fn(async () => {}), recordRollback: vi.fn(async () => {}) },
    fallbackCommitAuthor: { name: "Caliper", email: "caliper@draftmesh.internal" },
  });
  return { store, versionId };
}

describe("cloud save answers outdated (#741 D12)", () => {
  it("a prose edit over two current approvals names both", async () => {
    const { store, versionId } = await harness({ [PATH]: doc(PROSE, GRACE, KENJI) });
    const saved = await store.save(PATH, { content: doc(EDITED, GRACE, KENJI), baseVersionId: versionId }, SESSION);
    expect(saved.ok && saved.value.outdated).toEqual([
      { name: "Grace Okafor", decision: "approved" },
      { name: "Kenji Tanaka", decision: "approved" },
    ]);
  });

  it("a second edit, with both already stale, names nobody", async () => {
    const { store, versionId } = await harness({ [PATH]: doc(PROSE, GRACE, KENJI) });
    const first = await store.save(PATH, { content: doc(EDITED, GRACE, KENJI), baseVersionId: versionId }, SESSION);
    if (!first.ok) throw new Error("first save failed");
    const again = await store.save(
      PATH,
      { content: doc(`${EDITED}More.\n`, GRACE, KENJI), baseVersionId: first.value.versionId },
      SESSION
    );
    expect(again.ok).toBe(true);
    expect(again.ok && again.value.outdated).toBeUndefined();
  });

  it("a save that leaves the prose alone names nobody", async () => {
    const { store, versionId } = await harness({ [PATH]: doc(PROSE, GRACE) });
    const saved = await store.save(PATH, { content: doc(PROSE, GRACE, KENJI), baseVersionId: versionId }, SESSION);
    expect(saved.ok).toBe(true);
    expect(saved.ok && saved.value.outdated).toBeUndefined();
  });
});

describe("cloud Accept answers outdated (#741 D12)", () => {
  async function suggest(reject: boolean) {
    const { store, versionId } = await harness({ [PATH]: doc(PROSE, GRACE) });
    const read = await store.read(PATH);
    if (!read.ok || read.value.encoding !== "text") throw new Error("read failed");
    const added = await store.addMarker(
      PATH,
      {
        type: "suggestion",
        baseVersionId: versionId,
        anchor: { quote: "2.60 mm", spliceByteOffset: read.value.content.indexOf("2.60 mm") },
        payload: { op: "replace", replacement: "2.50 mm" },
      },
      SESSION
    );
    if (!added.ok) throw new Error(`add suggestion failed: ${JSON.stringify(added.error)}`);
    return store.decideSuggestion(
      PATH,
      added.value.marker.id,
      { baseVersionId: added.value.versionId, action: reject ? "reject" : "accept" },
      SESSION
    );
  }

  it("an Accept that changes the signed text names the signer", async () => {
    const decided = await suggest(false);
    expect(decided.ok && decided.value.outdated).toEqual([{ name: "Grace Okafor", decision: "approved" }]);
  });

  it("a Reject names nobody", async () => {
    const decided = await suggest(true);
    expect(decided.ok).toBe(true);
    expect(decided.ok && decided.value.outdated).toBeUndefined();
  });
});
