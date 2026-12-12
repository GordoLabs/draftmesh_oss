// CWEB-005 — commit-triggered event contract (AC2's code-level assertion).
//
// The event source is the COMMIT PATH, not a watcher and not polling: the
// BackendDocStore's onCommit hook must fire synchronously with each accepted
// backend.commit (save / marker family / rollback / rename), never for
// no-ops or rejected writes, and a hook failure must never fail the write.
// (The tenant-scoped WS fan-out is pinned end-to-end in
// test/daemon/cweb-005-cloud-events.integration.test.ts.)
//
// No Postgres involved — the audit sink is a spy, same harness as the
// cweb-004 write-slice suite.

import { describe, it, expect, vi } from "vitest";
import { createTestVersionBackend, seedSnapshot } from "../helpers/version-store-fixture.js";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { getCount, reset as resetMetrics } from "@draftmesh/platform/obs/metrics";

const PRINCIPAL: DocPrincipal = {
  principalId: "p-commit-events",
  displayName: "Event Author",
  email: "events@example.com",
  principalKind: "user",
};

const SEED_AUTHOR = { name: "Sync Seeder", email: "seed@example.com" };
const FALLBACK_AUTHOR = { name: "Event Author", email: "row-id@draftmesh.internal" };
const WS_ID = "ws-commit-events";

/**
 * The hook's payload — `createdPaths`/`deletedPaths` added for doc-connected
 * agents, `mintedMarkers` (the mint receipt, issue #226) for the decision
 * audit tap. The receipt is EMPTY on every write that is not a mint — that is
 * the boundary the verified class rests on, and the exact-object assertions
 * below pin it per write path.
 */
interface CommitHookCall {
  versionId: string;
  paths: string[];
  createdPaths: string[];
  deletedPaths: string[];
  mintedMarkers: { path: string; markerId: string; type: string }[];
  /**
   * The decide receipt (issue #275): the suggestions this commit's own
   * transform accepted or rejected, with the marker's author stamp read
   * before the marker was removed. Empty on every write that is not a decide.
   */
  decidedSuggestions: {
    path: string;
    markerId: string;
    decision: "accepted" | "rejected";
    authorPrincipalId: string | null;
    authorPrincipalKind: string | null;
  }[];
}

interface Harness {
  store: DocStore;
  backend: VersionBackend;
  onCommit: ReturnType<typeof vi.fn>;
  seed: (path: string, content: string) => Promise<{ versionId: string }>;
}

async function makeHarness(opts?: {
  onCommit?: (commit: CommitHookCall) => void;
}): Promise<Harness> {
  const backend = createTestVersionBackend();
  const onCommit = vi.fn(opts?.onCommit ?? (() => {}));

  const files: Record<string, string> = {};
  const seed = async (path: string, content: string): Promise<{ versionId: string }> => {
    files[path] = content;
    const versionId = await seedSnapshot(backend, { ...files }, { message: `seed ${path}`, author: SEED_AUTHOR });
    return { versionId };
  };

  return {
    backend,
    onCommit,
    seed,
    store: createBackendDocStore({
      backend,
      maxDocumentBytes: 1_000_000,
      workspaceId: WS_ID,
      audit: { record: vi.fn(async () => {}), recordRollback: vi.fn(async () => {}) },
      fallbackCommitAuthor: FALLBACK_AUTHOR,
      onCommit,
    }),
  };
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: unknown }, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

describe("BackendDocStore onCommit — fires with every accepted commit", () => {
  it("save fires once with the new versionId + the saved path, synchronously with the accepted commit", async () => {
    const { store, onCommit } = await makeHarness();
    const saved = unwrap(
      await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL),
      "save"
    );
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({
      versionId: saved.versionId,
      paths: ["plan.md"],
      // The document did not exist before this write — the whole
      // `doc.created` vs `doc.updated` discriminator.
      createdPaths: ["plan.md"],
      deletedPaths: [],
      // A plain save mints nothing (issue #226 invariant 13).
      mintedMarkers: [],
      // #1368: the bytes the storage tap meters — the saved content's length.
      writtenBytes: Buffer.byteLength("v1\n"),
      decidedSuggestions: [],
    });
  });

  it("a save OVER an existing document reports no creation", async () => {
    const { store, seed, onCommit } = await makeHarness();
    const v1 = await seed("plan.md", "v1\n");
    const saved = unwrap(
      await store.save("plan.md", { content: "v2\n", baseVersionId: v1.versionId }, PRINCIPAL),
      "save"
    );
    expect(onCommit).toHaveBeenCalledWith({
      versionId: saved.versionId,
      paths: ["plan.md"],
      createdPaths: [],
      deletedPaths: [],
      mintedMarkers: [],
      writtenBytes: Buffer.byteLength("v2\n"),
      decidedSuggestions: [],
    });
  });

  it("marker-family writes funnel through the same hook (addMarker)", async () => {
    const { store, seed, onCommit } = await makeHarness();
    const v1 = await seed("plan.md", "alpha beta gamma\n");
    const added = unwrap(
      await store.addMarker(
        "plan.md",
        {
          baseVersionId: v1.versionId,
          type: "comment",
          anchor: { quote: "beta", spliceByteOffset: 10 },
          payload: { text: "note" },
        },
        PRINCIPAL
      ),
      "addMarker"
    );
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({
      versionId: added.versionId,
      paths: ["plan.md"],
      // A marker write always lands on a document that already exists.
      createdPaths: [],
      deletedPaths: [],
      // The ONE kind of write (with recordApproval) that carries a receipt:
      // the marker this transform itself minted, by path, id and type.
      mintedMarkers: [{ path: "plan.md", markerId: added.marker.id, type: "comment" }],
      // The host writes the marker envelope itself, so the metered size is its own.
      writtenBytes: expect.any(Number),
      decidedSuggestions: [],
    });
  });

  it("decideSuggestion carries the decide receipt — the author stamp the accept would otherwise discard", async () => {
    // Issue #275: accepting an agent's rewrite used to leave only `doc.commit`
    // behind. The receipt is the ONLY way the suggestion's author reaches the
    // ledger, because both outcomes remove the marker from the bytes.
    const { store, seed, onCommit } = await makeHarness();
    const v1 = await seed("plan.md", "alpha beta gamma\n");
    const added = unwrap(
      await store.addMarker(
        "plan.md",
        {
          baseVersionId: v1.versionId,
          type: "suggestion",
          anchor: { quote: "beta", spliceByteOffset: 10 },
          payload: { op: "replace", replacement: "BETA" },
          // A registered agent's suggestion, as the MCP door stamps it.
          author: "Reviewer Bot",
          principalId: "agent-reviewer",
          principalKind: "agent",
        },
        PRINCIPAL
      ),
      "addMarker"
    );
    onCommit.mockClear();

    const decided = unwrap(
      await store.decideSuggestion(
        "plan.md",
        added.marker.id,
        { baseVersionId: added.versionId, action: "accept" },
        PRINCIPAL
      ),
      "accept"
    );
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({
      versionId: decided.versionId,
      paths: ["plan.md"],
      createdPaths: [],
      deletedPaths: [],
      // A decide mints nothing — it is not a mint path (invariant 13).
      mintedMarkers: [],
      // …and carries exactly one receipt: this path, this marker, the
      // AUTHOR's stamp (never the decider's — the decider is the commit actor).
      writtenBytes: expect.any(Number),
      decidedSuggestions: [
        {
          path: "plan.md",
          markerId: added.marker.id,
          decision: "accepted",
          authorPrincipalId: "agent-reviewer",
          authorPrincipalKind: "agent",
        },
      ],
    });
  });

  it("a reject carries the receipt too, and a plain save that removes the marker carries none", async () => {
    const { store, seed, onCommit } = await makeHarness();
    const v1 = await seed("plan.md", "alpha beta gamma\n");
    const added = unwrap(
      await store.addMarker(
        "plan.md",
        {
          baseVersionId: v1.versionId,
          type: "suggestion",
          anchor: { quote: "beta", spliceByteOffset: 10 },
          payload: { op: "replace", replacement: "BETA" },
        },
        PRINCIPAL
      ),
      "addMarker"
    );
    onCommit.mockClear();

    const rejected = unwrap(
      await store.decideSuggestion(
        "plan.md",
        added.marker.id,
        { baseVersionId: added.versionId, action: "reject" },
        PRINCIPAL
      ),
      "reject"
    );
    expect(onCommit.mock.calls[0]?.[0]).toMatchObject({
      versionId: rejected.versionId,
      decidedSuggestions: [
        {
          markerId: added.marker.id,
          decision: "rejected",
          // The session stamp `addMarker` wrote for the suggestion's author.
          authorPrincipalId: PRINCIPAL.principalId,
          authorPrincipalKind: "user",
        },
      ],
    });

    // The boundary the row rests on: deleting a suggestion marker by hand
    // (Code mode, save_doc, a push) is a save. It decides nothing, and the
    // tap must never be able to manufacture a decision row from it.
    const again = unwrap(
      await store.addMarker(
        "plan.md",
        {
          baseVersionId: rejected.versionId,
          type: "suggestion",
          anchor: { quote: "beta", spliceByteOffset: 10 },
          payload: { op: "replace", replacement: "BETA" },
        },
        PRINCIPAL
      ),
      "addMarker again"
    );
    onCommit.mockClear();
    unwrap(
      await store.save(
        "plan.md",
        { content: "alpha beta gamma\n", baseVersionId: again.versionId },
        PRINCIPAL
      ),
      "save"
    );
    expect(onCommit.mock.calls[0]?.[0]).toMatchObject({ decidedSuggestions: [] });
  });

  it("rollback fires with the restored path", async () => {
    const { store, seed, onCommit } = await makeHarness();
    const v1 = await seed("plan.md", "v1\n");
    await seed("plan.md", "v2\n");
    const rolled = unwrap(await store.rollback("plan.md", v1.versionId), "rollback");
    expect(rolled.kind).toBe("restored");
    expect(onCommit).toHaveBeenCalledTimes(1);
    const call = onCommit.mock.calls[0]![0] as CommitHookCall;
    expect(call.paths).toEqual(["plan.md"]);
    // A rollback restores a document that exists — never a creation.
    expect(call.createdPaths).toEqual([]);
    expect(call.deletedPaths).toEqual([]);
    // Restoring a version that may well CONTAIN approval markers mints none.
    expect(call.mintedMarkers).toEqual([]);
  });

  it("rename fires once with destination, source, and rewritten referrers", async () => {
    const { store, seed, onCommit } = await makeHarness();
    await seed("plan.md", "prose\n");
    const v2 = await seed("linker.md", "see [plan](plan.md)\n");
    const renamed = unwrap(
      await store.rename({ from: "plan.md", to: "plan-v2.md", baseVersionId: v2.versionId }),
      "rename"
    );
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({
      versionId: renamed.versionId,
      paths: ["plan-v2.md", "plan.md", "linker.md"],
      // The destination is a CREATION and the source a DELETION; the rewritten
      // referrer is an ordinary update.
      createdPaths: ["plan-v2.md"],
      deletedPaths: ["plan.md"],
      mintedMarkers: [],
      writtenBytes: expect.any(Number),
      decidedSuggestions: [],
    });
  });
});

describe("BackendDocStore onCommit — never fires without an accepted commit", () => {
  it("idempotent no-op save (identical bytes) does not fire", async () => {
    const { store, seed, onCommit } = await makeHarness();
    const v1 = await seed("plan.md", "same\n");
    const saved = unwrap(
      await store.save("plan.md", { content: "same\n", baseVersionId: v1.versionId }, PRINCIPAL),
      "save"
    );
    expect(saved.versionId).toBe(v1.versionId);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("a stale-base rejection (412) does not fire", async () => {
    const { store, seed, onCommit } = await makeHarness();
    const v1 = await seed("plan.md", "v1\n");
    await seed("plan.md", "v2\n");
    const stale = await store.save(
      "plan.md",
      { content: "over v1\n", baseVersionId: v1.versionId },
      PRINCIPAL
    );
    expect(stale).toMatchObject({ ok: false, error: { code: "precondition_failed", staleReason: "document_moved" } });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("noop rollback (version already equals current) does not fire", async () => {
    const { store, seed, onCommit } = await makeHarness();
    const v1 = await seed("plan.md", "v1\n");
    const rolled = unwrap(await store.rollback("plan.md", v1.versionId), "rollback");
    expect(rolled.kind).toBe("noop");
    expect(onCommit).not.toHaveBeenCalled();
  });
});

describe("BackendDocStore onCommit — fire-and-forget", () => {
  it("a throwing hook never fails the write (metric counted, commit stands)", async () => {
    resetMetrics();
    const { store, backend } = await makeHarness({
      onCommit: () => {
        throw new Error("hub exploded");
      },
    });
    const saved = unwrap(
      await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL),
      "save"
    );
    expect(await backend.head("main")).toBe(saved.versionId);
    expect(getCount("events.emit_error")).toBe(1);
  });
});

// Issue #450: the cloud host fans a `workspace.paths.changed` out when a
// commit changes the workspace's SET of documents, so an open Files tree
// re-lists. Pinned against the hook payloads the real store emits, so the
// predicate and the emitter cannot drift apart.
