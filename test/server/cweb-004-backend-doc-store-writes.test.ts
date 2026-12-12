// CWEB-004 — BackendDocStore write slice over a VersionBackend.
//
// Write-specific behavior beyond the shared contract suite (which
// cweb-002-backend-doc-store.test.ts now runs in FULL against this
// implementation): the fs save path's CAS semantics (per-document leniency,
// idempotent no-op), the ADR-013 md-only + size guards (AC4), per-request
// audit records, rollback-as-new-version, and rename link rewriting.
//
// No Postgres involved — the audit sink is a spy; workspace resolution is
// covered by the cloud-host integration suite.

import { describe, it, expect, beforeEach, vi } from "vitest";
import { createTestVersionBackend, seedSnapshot } from "../helpers/version-store-fixture.js";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import type { DocPrincipal, DocStore, TextReadResult } from "@draftmesh/engine/docs/doc-store";
import { deriveAttribution } from "@draftmesh/engine/history/version-history";
import { BACKSLASH_PATH_REASON, serializeMarker } from "@draftmesh/contracts";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";

const PRINCIPAL: DocPrincipal = {
  principalId: "p-backend-writes",
  displayName: "Backend Writer",
  email: "writer@example.com",
  principalKind: "user",
};

const SEED_AUTHOR = { name: "Sync Seeder", email: "seed@example.com" };
const FALLBACK_AUTHOR = { name: "Backend Writer", email: "row-id@draftmesh.internal" };
const WS_ID = "ws-writes";

// The tip-snapshot cache is PROCESS-scope and keyed by (workspaceId, head oid).
// Every case here reuses one constant workspaceId over its own fresh temp repo,
// and two identically-seeded repos can produce the same commit oid — so without
// this reset one case could be served another's tree.
beforeEach(() => {
  resetTipSnapshotCache();
});

interface Harness {
  store: ReturnType<typeof createBackendDocStore>;
  backend: VersionBackend;
  audit: { record: ReturnType<typeof vi.fn>; recordRollback: ReturnType<typeof vi.fn> };
  /** stageSnapshot-based seeding — the same write path a sync push uses. */
  seed: (path: string, content: string) => Promise<{ versionId: string }>;
}

async function makeHarness(opts?: {
  maxDocumentBytes?: number;
  sessionPrincipalId?: string;
  filterIdPeers?: (id: string) => Promise<readonly string[]>;
}): Promise<Harness> {
  const backend = createTestVersionBackend();
  const audit = { record: vi.fn(async () => {}), recordRollback: vi.fn(async () => {}) };

  const files: Record<string, string> = {};
  const seed = async (path: string, content: string): Promise<{ versionId: string }> => {
    files[path] = content;
    const versionId = await seedSnapshot(backend, { ...files }, { message: `seed ${path}`, author: SEED_AUTHOR });
    return { versionId };
  };

  return {
    backend,
    audit,
    seed,
    store: createBackendDocStore({
      backend,
      maxDocumentBytes: opts?.maxDocumentBytes ?? 1_000_000,
      workspaceId: WS_ID,
      audit,
      fallbackCommitAuthor: FALLBACK_AUTHOR,
      ...(opts?.sessionPrincipalId !== undefined
        ? { sessionPrincipalId: opts.sessionPrincipalId }
        : {}),
      ...(opts?.filterIdPeers !== undefined ? { filterIdPeers: opts.filterIdPeers } : {}),
    }),
  };
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: unknown }, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

/** Unwrap a read that MUST be a text document (issue #139 union narrowing). */
function unwrapText(result: Awaited<ReturnType<DocStore["read"]>>, what: string): TextReadResult {
  const value = unwrap(result, what);
  if (value.encoding !== "text") throw new Error(`${what}: expected a text read`);
  return value;
}

// ---------------------------------------------------------------------------
// AC4 — md-only + size guards
// ---------------------------------------------------------------------------

describe("BackendDocStore save — ADR-013 scope + size guards (AC4)", () => {
  it("rejects a non-md save as bad_request (same rejection as the sync wire)", async () => {
    const { store } = await makeHarness();
    // Issue #454: the refusal names its rule rather than a bare code.
    expect(await store.save("notes.txt", { content: "x\n", baseVersionId: "" }, PRINCIPAL)).toEqual({
      ok: false,
      error: {
        code: "bad_request",
        detail: expect.stringContaining("not a document format; document extensions are .md"),
      },
    });
  });

  it("collapses an unsafe (traversal) path to not_found, like the fs confinement seam", async () => {
    const { store } = await makeHarness();
    expect(
      await store.save("../escape.md", { content: "x\n", baseVersionId: "" }, PRINCIPAL)
    ).toEqual({ ok: false, error: { code: "not_found" } });
  });

  it("rejects an over-limit save as payload_too_large with limitMb, committing nothing", async () => {
    const { store, backend } = await makeHarness({ maxDocumentBytes: 8 });
    const result = await store.save(
      "big.md",
      { content: "way more than eight bytes\n", baseVersionId: "" },
      PRINCIPAL
    );
    expect(result).toEqual({ ok: false, error: { code: "payload_too_large", limitMb: 0 } });
    expect(await backend.head("main")).toBeNull();
  });

  it("rejects an invalid-JSON save as invalid_json, committing nothing", async () => {
    const { store, backend } = await makeHarness();
    const result = await store.save("data.json", { content: "{broken", baseVersionId: "" }, PRINCIPAL);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("invalid_json");
    expect(await backend.head("main")).toBeNull();
  });

  it("accepts a valid-JSON save", async () => {
    const { store } = await makeHarness();
    const saved = unwrap(
      await store.save("data.json", { content: '{"rev": 2}\n', baseVersionId: "" }, PRINCIPAL),
      "json save"
    );
    expect(saved.versionId.length).toBeGreaterThan(0);
    const read = unwrapText(await store.read("data.json"), "read");
    expect(read.content).toBe('{"rev": 2}\n');
  });

  it("creates and updates Python and shell source without transforming bytes", async () => {
    const { store } = await makeHarness();
    const python =
      "#!/usr/bin/env python3\r\nprint('café')\r\n" +
      '<!-- @draftmesh{"type":"comment","id":"literal"} -->\r\n';
    const shell = "#!/bin/sh\nprintf '%s\\n' '雪'\n";

    for (const [path, initial, updated] of [
      ["scripts/check.py", python, `${python}print('done')\r\n`],
      ["scripts/run.sh", shell, `${shell}printf '%s\\n' done\n`],
    ] as const) {
      const created = unwrap(
        await store.save(path, { content: initial, baseVersionId: "" }, PRINCIPAL),
        `${path} create`
      );
      const firstRead = unwrapText(await store.read(path), `${path} first read`);
      expect(firstRead.content).toBe(initial);
      expect(firstRead.markers).toEqual([]);

      unwrap(
        await store.save(path, { content: updated, baseVersionId: created.versionId }, PRINCIPAL),
        `${path} update`
      );
      const secondRead = unwrapText(await store.read(path), `${path} second read`);
      expect(secondRead.content).toBe(updated);
      expect(secondRead.markers).toEqual([]);
    }
  });

  it("rejects a non-md rename target as bad_request", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "v1\n");
    expect(await store.rename({ from: "plan.md", to: "plan.txt", baseVersionId: v1.versionId })).toEqual({
      ok: false,
      error: { code: "bad_request" },
    });
  });
});

// ---------------------------------------------------------------------------
// AC1 — CAS semantics (the per-document write gate)
// ---------------------------------------------------------------------------

describe("BackendDocStore save — CAS semantics (AC1)", () => {
  it("accepts a stale base when THIS document is unchanged at the tip (per-document leniency, fs parity)", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "plan v1\n");
    // Another document advances the workspace tip — plan.md's base is now
    // stale workspace-wide but its bytes at v1 equal its bytes at tip.
    await seed("other.md", "other\n");
    const saved = unwrap(
      await store.save("plan.md", { content: "plan v2\n", baseVersionId: v1.versionId }, PRINCIPAL),
      "lenient save"
    );
    const read = unwrapText(await store.read("plan.md"), "read");
    expect(read.content).toBe("plan v2\n");
    expect(read.versionId).toBe(saved.versionId);
  });

  it("rejects a stale base when the document itself changed at the tip", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "plan v1\n");
    const v2 = await seed("plan.md", "plan v2 (pushed by a device)\n");
    // Issue #1582: the refusal says why and which version the workspace is on.
    const stale = await store.save("plan.md", { content: "cloud edit\n", baseVersionId: v1.versionId }, PRINCIPAL);
    expect(stale).toEqual({
      ok: false,
      error: { code: "precondition_failed", staleReason: "document_moved", currentVersionId: v2.versionId },
    });
    // The document it is about rides along internally, never enumerable.
    expect(!stale.ok && stale.error.stalePath).toBe("plan.md");
    expect(JSON.stringify(stale)).not.toContain("stalePath");
    // No lost content: the device's push is still the tip.
    const read = unwrapText(await store.read("plan.md"), "read");
    expect(read.content).toBe("plan v2 (pushed by a device)\n");
  });

  it("identical bytes are an idempotent no-op: same versionId back, no new version", async () => {
    const { store, seed, backend, audit } = await makeHarness();
    const v1 = await seed("plan.md", "same\n");
    const saved = unwrap(
      await store.save("plan.md", { content: "same\n", baseVersionId: v1.versionId }, PRINCIPAL),
      "no-op save"
    );
    expect(saved.versionId).toBe(v1.versionId);
    expect(await backend.head("main")).toBe(v1.versionId);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it("a create with a non-empty base against an absent doc is precondition_failed", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "v1\n");
    // Issue #1582: a base that names nothing here is `base_unknown`…
    expect(
      await store.save("new.md", { content: "x\n", baseVersionId: "not-the-tip" }, PRINCIPAL)
    ).toEqual({ ok: false, error: { code: "precondition_failed", staleReason: "base_unknown", currentVersionId: v1.versionId } });
    // …while a real base at which the path is absent is genuine staleness.
    expect(
      await store.save("new.md", { content: "x\n", baseVersionId: v1.versionId }, PRINCIPAL)
    ).toEqual({ ok: false, error: { code: "precondition_failed", staleReason: "document_moved", currentVersionId: v1.versionId } });
  });

  it("an unknown base over an existing doc is base_unknown on the git backend too (#1582)", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "v1\n");
    for (const base of ["no-such-version", "0123456789abcdef0123456789abcdef01234567"]) {
      expect(await store.save("plan.md", { content: "x\n", baseVersionId: base }, PRINCIPAL), base).toEqual({
        ok: false,
        error: { code: "precondition_failed", staleReason: "base_unknown", currentVersionId: v1.versionId },
      });
    }
  });

  it("the commit is attributed to the calling principal (author = request principal)", async () => {
    const { store, backend } = await makeHarness();
    unwrap(await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL), "save");
    const log = await backend.log({ limit: 1 });
    expect(log.entries[0]!.authorName).toBe(PRINCIPAL.displayName);
    expect(log.entries[0]!.authorEmail).toBe("writer@example.com");
  });

  it("two racing saves from one base: one lands, the loser is precondition_failed (compare-and-set, #1407 wave D unit 6)", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "plan v1\n");
    const [a, b] = await Promise.all([
      store.save("plan.md", { content: "edit A\n", baseVersionId: v1.versionId }, PRINCIPAL),
      store.save("plan.md", { content: "edit B\n", baseVersionId: v1.versionId }, PRINCIPAL),
    ]);
    const outcomes = [a, b].map((r) => (r.ok ? "ok" : r.error.code)).sort();
    expect(outcomes).toEqual(["ok", "precondition_failed"]);
    // Issue #1582: the loser lost at commit time — the document moved under it.
    const loser = a.ok ? b : a;
    const won = a.ok ? a : b;
    expect(loser).toMatchObject({
      ok: false,
      error: { staleReason: "document_moved", currentVersionId: won.ok ? won.value.versionId : "" },
    });
    expect(!loser.ok && loser.error.stalePath).toBe("plan.md");
    // No lost update: the tip is exactly the winner's bytes.
    const winner = a.ok ? "edit A\n" : "edit B\n";
    expect(unwrapText(await store.read("plan.md"), "read").content).toBe(winner);
  });
});

// ---------------------------------------------------------------------------
// Audit — per-request sink, best-effort
// ---------------------------------------------------------------------------

describe("BackendDocStore — per-request audit records (CWEB-003 plumbing consumed)", () => {
  it("a save records exactly one doc.commit with the new version + changed path", async () => {
    const { store, audit } = await makeHarness();
    const saved = unwrap(
      await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL),
      "save"
    );
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith({ versionId: saved.versionId, changedPaths: ["plan.md"] });
  });

  it("an audit failure never fails the write (best-effort, fs-capture parity)", async () => {
    const { store, audit } = await makeHarness();
    audit.record.mockRejectedValueOnce(new Error("audit db down"));
    const saved = await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL);
    expect(saved.ok).toBe(true);
  });

  it("a rollback records exactly one doc.rollback", async () => {
    const { store, audit } = await makeHarness();
    const v1 = unwrap(await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL), "v1");
    unwrap(await store.save("plan.md", { content: "v2\n", baseVersionId: v1.versionId }, PRINCIPAL), "v2");
    const outcome = unwrap(await store.rollback("plan.md", v1.versionId), "rollback");
    expect(outcome.kind).toBe("restored");
    expect(audit.recordRollback).toHaveBeenCalledTimes(1);
  });

  it("issue #432: History names a rollback as a restore from its source version", async () => {
    const { store } = await makeHarness();
    const v1 = unwrap(await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL), "v1");
    unwrap(await store.save("plan.md", { content: "v2\n", baseVersionId: v1.versionId }, PRINCIPAL), "v2");
    unwrap(await store.rollback("plan.md", v1.versionId), "rollback");
    const page = unwrap(await store.history("plan.md", { pageSize: 10, cursor: null }), "history");
    expect(page.items[0]!.whatChanged).toBe("Restored plan.md from v1");
  });
});

// ---------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------

describe("BackendDocStore rollback (reuse read-version + commit)", () => {
  it("rolling back to the current content is a noop (nothing committed)", async () => {
    const { store, backend } = await makeHarness();
    const v1 = unwrap(await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL), "v1");
    const outcome = unwrap(await store.rollback("plan.md", v1.versionId), "rollback");
    expect(outcome).toEqual({ kind: "noop" });
    expect(await backend.head("main")).toBe(v1.versionId);
  });

  it("an unknown versionId is not_found with no state change", async () => {
    const { store, backend } = await makeHarness();
    const v1 = unwrap(await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL), "v1");
    expect(await store.rollback("plan.md", "0000000000000000000000000000000000000000")).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
    expect(await backend.head("main")).toBe(v1.versionId);
  });
});

// ---------------------------------------------------------------------------
// Rename — shared link-rewrite rules over the backend
// ---------------------------------------------------------------------------

describe("BackendDocStore rename", () => {
  it("moves the doc, rewrites confident referrer links, reports skips — ONE new version", async () => {
    const { store, seed, backend } = await makeHarness();
    await seed("plan.md", "the plan\n");
    await seed("linker.md", "see [the plan](plan.md) here\n");
    const v = await seed("bare.md", "mentions plan.md in prose\n");

    const renamed = unwrap(
      await store.rename({ from: "plan.md", to: "docs/plan-v2.md", baseVersionId: v.versionId }),
      "rename"
    );
    expect(renamed.updated).toEqual(["linker.md"]);
    expect(renamed.skipped).toEqual([{ path: "bare.md", reason: "bare-text" }]);
    expect(renamed.versionId).toBe(await backend.head("main"));

    // Source gone, destination carries the bytes, referrer rewritten.
    expect(await store.read("plan.md")).toEqual({ ok: false, error: { code: "not_found" } });
    expect(unwrapText(await store.read("docs/plan-v2.md"), "read moved").content).toBe("the plan\n");
    expect(unwrapText(await store.read("linker.md"), "read linker").content).toBe(
      "see [the plan](docs/plan-v2.md) here\n"
    );
  });

  it("stale base is precondition_failed; existing destination is bad_request; missing source is not_found", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("a.md", "a\n");
    const v2 = await seed("b.md", "b\n");

    // Issue #1582: workspace-grained, so `workspace_moved` — never a mover.
    expect(await store.rename({ from: "a.md", to: "c.md", baseVersionId: v1.versionId })).toEqual({
      ok: false,
      error: { code: "precondition_failed", staleReason: "workspace_moved", currentVersionId: v2.versionId },
    });
    expect(await store.rename({ from: "a.md", to: "c.md", baseVersionId: "no-such-version" })).toEqual({
      ok: false,
      error: { code: "precondition_failed", staleReason: "base_unknown", currentVersionId: v2.versionId },
    });
    expect(await store.rename({ from: "a.md", to: "b.md", baseVersionId: v2.versionId })).toEqual({
      ok: false,
      error: { code: "bad_request" },
    });
    expect(await store.rename({ from: "nope.md", to: "c.md", baseVersionId: v2.versionId })).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
  });

  it("refuses a cross-format rename in either direction", async () => {
    // Both extensions are syncable, so only a same-format guard stops this.
    // Admitting it would leave Markdown bytes in a file every surface renders,
    // edits and splices markers into as HTML, purely on the extension.
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "the plan\n");
    expect(
      await store.rename({ from: "plan.md", to: "plan.html", baseVersionId: v1.versionId })
    ).toEqual({ ok: false, error: { code: "bad_request" } });

    const v2 = await seed("page.html", "<p>page</p>\n");
    expect(
      await store.rename({ from: "page.html", to: "page.md", baseVersionId: v2.versionId })
    ).toEqual({ ok: false, error: { code: "bad_request" } });

    // …and a same-format move still works.
    const v3 = await seed("other.md", "x\n");
    expect(
      await store.rename({ from: "page.html", to: "docs/page.html", baseVersionId: v3.versionId })
    ).toMatchObject({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// Markers over synced content — the cloud's real shape: content arrived via
// a (simulated) sync push, then the web adds/decides markers over it.
// ---------------------------------------------------------------------------

describe("BackendDocStore markers over sync-pushed content", () => {
  it("addMarker → decideSuggestion(accept) applies the edit over the backend", async () => {
    const { store, seed } = await makeHarness();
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
    expect(added.marker.author).toBe(PRINCIPAL.displayName);
    expect(added.marker.principalId).toBe(PRINCIPAL.principalId);

    const decided = unwrap(
      await store.decideSuggestion(
        "plan.md",
        added.marker.id,
        { baseVersionId: added.versionId, action: "accept" },
        PRINCIPAL
      ),
      "accept"
    );
    expect(decided.content).toBe("alpha BETA gamma\n");
    const read = unwrapText(await store.read("plan.md"), "read");
    expect(read.content).toBe("alpha BETA gamma\n");
    expect(read.markers).toEqual([]);
  });

  it("#1171: decideSuggestion(reject) with a reason — History reports the reason and the rejected wording", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "alpha beta gamma\n");
    const added = unwrap(
      await store.addMarker(
        "plan.md",
        {
          baseVersionId: v1.versionId,
          type: "suggestion",
          anchor: { quote: "beta", spliceByteOffset: 10 },
          payload: { op: "replace", replacement: "BETA", text: "Shout it" },
        },
        PRINCIPAL
      ),
      "addMarker"
    );
    const decided = unwrap(
      await store.decideSuggestion(
        "plan.md",
        added.marker.id,
        { baseVersionId: added.versionId, action: "reject", reason: "Out of scope for v1" },
        PRINCIPAL
      ),
      "reject"
    );
    expect(decided.content).toBe("alpha beta gamma\n");

    const history = unwrap(await store.history("plan.md", { pageSize: 10, cursor: null }), "history");
    const row = history.items[0]!;
    expect(row.whatChanged).toBe("Rejected a suggestion from Backend Writer on plan.md");
    expect(row.suggestionDecision).toEqual({
      action: "reject",
      markerId: added.marker.id,
      reason: "Out of scope for v1",
      suggestion: {
        op: "replace",
        quote: "beta",
        replacement: "BETA",
        note: "Shout it",
        author: PRINCIPAL.displayName,
        principalId: PRINCIPAL.principalId,
        principalKind: "user",
      },
    });
  });

  it("#1171: decideSuggestion refuses an accept with a reason (bad_request, nothing committed)", async () => {
    const { store, seed } = await makeHarness();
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
    const refused = await store.decideSuggestion(
      "plan.md",
      added.marker.id,
      { baseVersionId: added.versionId, action: "accept", reason: "because" },
      PRINCIPAL
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("bad_request");
    const read = unwrapText(await store.read("plan.md"), "read");
    expect(read.versionId).toBe(added.versionId);
    expect(read.markers).toHaveLength(1);
  });

  it("recordApproval pins the marker-stripped prose hash and survives re-approval (latest wins)", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "prose\n");

    const first = unwrap(
      await store.recordApproval("plan.md", { decision: "approved", baseVersionId: v1.versionId }, PRINCIPAL),
      "approve"
    );
    expect(first.approvals).toHaveLength(1);
    expect(first.markerId).toBe(first.approvals[0]!.id);

    const second = unwrap(
      await store.recordApproval(
        "plan.md",
        { decision: "changes_requested", baseVersionId: first.versionId },
        PRINCIPAL
      ),
      "re-approve"
    );
    // Latest wins: still exactly one approval for this principal, same hash
    // (marker-only ops never move the prose hash — D2).
    expect(second.approvals).toHaveLength(1);
    expect(second.markerId).toBe(first.markerId);
    expect(second.markerId).toBe(second.approvals[0]!.id);
    expect(second.contentHash).toBe(first.contentHash);
  });

  it("identifies the written principal when foreign edits duplicate an approval ID", async () => {
    const { store, seed } = await makeHarness();
    const base = await seed("plan.md", "prose\n");
    const first = unwrap(await store.recordApproval("plan.md", { decision: "approved", baseVersionId: base.versionId }, PRINCIPAL, { seat: "reviewer" }), "first approval");
    const own = first.approvals[0]!;
    const { seat: _seat, ...foreignPayload } = own.payload as import("@draftmesh/contracts").ApprovalPayload;
    const foreign = serializeMarker({ ...own, principalId: "p-foreign", author: "Foreign author", timestamp: "2099-01-01T00:00:00.000Z",
      payload: foreignPayload });
    if (!foreign.ok) throw new Error(foreign.error);
    const read = unwrapText(await store.read("plan.md"), "read");
    // Planted through the stage path a sync push lands on, not a save: since
    // #1102 a save re-stamps an introduced duplicate to whoever saved it, so a
    // save by PRINCIPAL can no longer leave a FOREIGN-stamped copy behind.
    const saved = await seed("plan.md", read.content + foreign.marker + "\n");
    const revised = unwrap(await store.recordApproval("plan.md", { decision: "approved", baseVersionId: saved.versionId }, PRINCIPAL, { seat: "reviewer" }), "redecision");
    expect(revised.approvals.filter(a => a.id === first.markerId)).toHaveLength(2);
    expect(revised.markerId).toBe(first.markerId);
    expect(revised.markerPrincipalId).toBe(PRINCIPAL.principalId);
    expect(revised.approvals.find(a => a.id === revised.markerId && a.principalId === revised.markerPrincipalId)?.payload).toMatchObject({ seat: "reviewer" });
  });

  it("recordApproval returns the caller's marker id among multiple principals, including a replaced decision", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "prose\n");
    const first = unwrap(
      await store.recordApproval("plan.md", { decision: "approved", baseVersionId: v1.versionId }, PRINCIPAL),
      "first principal"
    );
    const other: DocPrincipal = { ...PRINCIPAL, principalId: "p-other-reviewer", displayName: "Other Reviewer" };
    const second = unwrap(
      await store.recordApproval("plan.md", { decision: "approved", baseVersionId: first.versionId }, other),
      "other principal"
    );
    expect(second.approvals).toHaveLength(2);
    expect(second.markerPrincipalId).toBe(other.principalId);
    expect(second.markerId).toBe(second.approvals.find((a) => a.principalId === other.principalId)!.id);
    expect(second.markerId).not.toBe(first.markerId);

    const revised = unwrap(
      await store.recordApproval("plan.md", { decision: "changes_requested", baseVersionId: second.versionId }, PRINCIPAL),
      "replace first decision"
    );
    expect(revised.approvals).toHaveLength(2);
    expect(revised.markerId).toBe(first.markerId);
    expect(revised.markerPrincipalId).toBe(PRINCIPAL.principalId);
    const own = revised.approvals.find((a) => a.id === revised.markerId)!;
    expect(own.principalId).toBe(PRINCIPAL.principalId);
    expect(own.payload).toMatchObject({ decision: "changes_requested" });
    expect(revised.approvals.find((a) => a.id === second.markerId)!.payload).toMatchObject({ decision: "approved" });
  });
});

// ---------------------------------------------------------------------------
// Issue #273 — the session principal's OWN writes are attributed to the
// verified account.
//
// The cloud DocPrincipal carries the caller's real email, and the principal
// fallback stamped it into the commit author line; `deriveAttribution`
// refuses (correctly) to badge a real email, so every signed-in member's own
// save — and every "Approved this version" — read `self-asserted` under a
// footer promising the opposite. The fix is at the store: a fallback-path
// write by the principal the store was resolved for takes the
// `<principalRowId>@draftmesh.internal` address a sync push and a rollback
// already stamp for that person.
// ---------------------------------------------------------------------------

describe("BackendDocStore session-principal attribution (issue #273)", () => {
  const SESSION = { sessionPrincipalId: PRINCIPAL.principalId };

  it("a save by the session principal is committed under the account address, never the real email", async () => {
    const { store, backend } = await makeHarness(SESSION);
    unwrap(await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL), "save");
    const log = await backend.log({ limit: 1 });
    // The NAME is still the per-call display name the marker byline carries.
    expect(log.entries[0]!.authorName).toBe(PRINCIPAL.displayName);
    expect(log.entries[0]!.authorEmail).toBe(FALLBACK_AUTHOR.email);
    // The row this lands as in Version history: a verified account, with the
    // principal ROW id — the same shape the seed row and the console carry.
    expect(deriveAttribution(log.entries[0]!.authorEmail)).toEqual({
      attribution: "account",
      principalKind: "user",
      principalId: "row-id",
    });
  });

  it("an approval by the session principal reads as a verified account — the row that has to survive a lawyer", async () => {
    const { store, backend, seed } = await makeHarness(SESSION);
    const v1 = await seed("plan.md", "prose\n");
    const approved = unwrap(
      await store.recordApproval("plan.md", { decision: "approved", baseVersionId: v1.versionId }, PRINCIPAL),
      "approve"
    );
    // The marker still names the session principal by its seam id …
    expect(approved.approvals[0]!.principalId).toBe(PRINCIPAL.principalId);
    // … while the version is attributed to the account.
    const log = await backend.log({ limit: 1 });
    expect(log.entries[0]!.authorEmail).toBe(FALLBACK_AUTHOR.email);
    expect(deriveAttribution(log.entries[0]!.authorEmail).attribution).toBe("account");
  });

  it("a marker by the session principal takes the same address", async () => {
    const { store, backend, seed } = await makeHarness(SESSION);
    const v1 = await seed("plan.md", "alpha beta gamma\n");
    unwrap(
      await store.addMarker(
        "plan.md",
        {
          baseVersionId: v1.versionId,
          type: "comment",
          anchor: { quote: "beta", spliceByteOffset: 10 },
          payload: { text: "hello" },
        },
        PRINCIPAL
      ),
      "addMarker"
    );
    const log = await backend.log({ limit: 1 });
    expect(log.entries[0]!.authorEmail).toBe(FALLBACK_AUTHOR.email);
  });

  it("a supplied author (the agent path) is untouched", async () => {
    const { store, backend } = await makeHarness(SESSION);
    unwrap(
      await store.save(
        "plan.md",
        {
          content: "v1\n",
          baseVersionId: "",
          author: "Aria",
          principalKind: "agent",
          principalId: "agent-aria",
        },
        PRINCIPAL
      ),
      "save"
    );
    const log = await backend.log({ limit: 1 });
    expect(log.entries[0]!.authorName).toBe("Aria");
    expect(log.entries[0]!.authorEmail).toBe("agent-aria@draftmesh.agent");
    expect(deriveAttribution(log.entries[0]!.authorEmail).attribution).toBe("agent");
  });

  it("a different principal on the fallback path keeps its own stamp — a guest is not the owner", async () => {
    // The guest service writes through the OWNER's resolved store with a
    // `gl_…` principal of its own. That write must never be credited to the
    // owner's account just because it took the fallback path.
    const { store, backend } = await makeHarness(SESSION);
    const guestId = "gl_01LINK00000000000000000000_n0nce";
    const guest: DocPrincipal = {
      principalId: guestId,
      displayName: "A visitor",
      email: null,
      principalKind: "user",
    };
    unwrap(await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, guest), "save");
    const log = await backend.log({ limit: 1 });
    expect(log.entries[0]!.authorEmail).toBe(`local-${guestId}@draftmesh.local`);
    expect(deriveAttribution(log.entries[0]!.authorEmail)).toEqual({
      attribution: "guest",
      principalKind: "user",
      principalId: guestId,
    });
  });

  it("a store resolved for no session keeps the pre-#273 shape", async () => {
    // No `sessionPrincipalId` (the harness default): the real email lands, as
    // before, and reads self-asserted — the honest answer when the store was
    // not resolved for a verified session.
    const { store, backend } = await makeHarness();
    unwrap(await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, PRINCIPAL), "save");
    const log = await backend.log({ limit: 1 });
    expect(log.entries[0]!.authorEmail).toBe("writer@example.com");
    expect(deriveAttribution(log.entries[0]!.authorEmail)).toEqual({ attribution: "self-asserted" });
  });
});

// ---------------------------------------------------------------------------
// Issue #1074 — refused locations and new-name admission on the cloud doors
// ---------------------------------------------------------------------------

describe("BackendDocStore path admission (#1074)", () => {
  function refusedCode(result: { ok: boolean; error?: { code: string } } | { ok: true }): string | undefined {
    return "error" in result ? result.error?.code : undefined;
  }

  it("refuses a save to any dot-prefixed location with path_refused, before any write", async () => {
    const { store, backend } = await makeHarness();
    for (const path of [".claude/settings.json", ".mcp.json", ".vscode/tasks.json", "docs/.cursor/rules.md"]) {
      const result = await store.save(path, { content: "{}\n", baseVersionId: "" }, PRINCIPAL);
      expect(result.ok, path).toBe(false);
      expect(refusedCode(result), path).toBe("path_refused");
    }
    expect(await backend.head("main")).toBeNull();
  });

  it("refuses an EDIT of a dot-file stored before the rule, but it stays readable and removable", async () => {
    const { store, seed } = await makeHarness();
    const v = await seed(".claude/notes.md", "planted\n");
    const edit = await store.save(".claude/notes.md", { content: "edited\n", baseVersionId: v.versionId }, PRINCIPAL);
    expect(refusedCode(edit)).toBe("path_refused");
    expect(unwrapText(await store.read(".claude/notes.md"), "read").content).toBe("planted\n");
    unwrap(await store.remove!(".claude/notes.md", v.versionId), "remove");
    expect(await store.read(".claude/notes.md")).toEqual({ ok: false, error: { code: "not_found" } });
  });

  it("refuses creating a case twin, a folder twin, or a Windows device name", async () => {
    const { store, seed } = await makeHarness();
    await seed("README.md", "readme\n");
    const v = await seed("docs/b.md", "bee\n");
    for (const path of ["Readme.md", "Docs/a.md", "con.md", "notes/COM1.txt.md", "notes/a:b.md", "notes /x.md"]) {
      const result = await store.save(path, { content: "x\n", baseVersionId: v.versionId }, PRINCIPAL);
      expect(refusedCode(result), path).toBe("path_refused");
    }
    // A brand-new, ordinary name still saves.
    unwrap(await store.save("docs/c.md", { content: "sea\n", baseVersionId: "" }, PRINCIPAL), "save");
  });

  it("refuses rollback and marker writes on a stored dot doc (it stays frozen for older clients)", async () => {
    const { store, seed } = await makeHarness();
    const v = await seed(".claude/notes.md", "planted\n");
    expect(refusedCode(await store.rollback(".claude/notes.md", v.versionId))).toBe("path_refused");
    expect(
      refusedCode(
        await store.addMarker(
          ".claude/notes.md",
          { kind: "comment", anchor: { quote: "planted" }, text: "hi", baseVersionId: v.versionId } as never,
          PRINCIPAL
        )
      )
    ).toBe("path_refused");
  });

  it("refuses a save under a stored file, or over a stored folder, with path_refused (#1152)", async () => {
    const { store, seed, backend } = await makeHarness();
    await seed("refute/a.md", "a\n");
    const v = await seed("refute/b.md/inner.md", "inner\n");
    const tip = await backend.head("main");
    for (const [path, detail] of [
      ["refute/a.md/child.md", '"refute/a.md" is a file, so it can\'t contain "child.md"'],
      ["refute/b.md", "\"refute/b.md\" is a folder, so a file can't take its name"],
    ] as const) {
      for (const baseVersionId of ["", v.versionId]) {
        const result = await store.save(path, { content: "x\n", baseVersionId }, PRINCIPAL);
        expect(result, path).toEqual({ ok: false, error: { code: "path_refused", detail } });
      }
    }
    expect(await backend.head("main")).toBe(tip);
    const moved = await store.rename({ from: "refute/a.md", to: "refute/b.md", baseVersionId: v.versionId });
    expect(refusedCode(moved)).toBe("path_refused");
  });

  it("refuses to create a path holding a backslash, naming the separator (#1243)", async () => {
    const { store, seed, backend } = await makeHarness();
    const v = await seed("refute/a.md", "a\n");
    const tip = await backend.head("main");
    const refused = { ok: false, error: { code: "path_refused", detail: BACKSLASH_PATH_REASON } };
    expect(await store.save("refute\\win.md", { content: "x\n", baseVersionId: "" }, PRINCIPAL)).toEqual(refused);
    expect(await store.rename({ from: "refute/a.md", to: "refute\\b.md", baseVersionId: v.versionId })).toEqual(refused);
    expect(await backend.head("main")).toBe(tip);
  });

  it("a new file goes into a folder stored before the rule", async () => {
    const { store, seed } = await makeHarness();
    await seed("aux/old.md", "old\n");
    unwrap(await store.save("aux/new.md", { content: "new\n", baseVersionId: "" }, PRINCIPAL), "save");
  });

  it("an existing twin stays editable (grandfathered)", async () => {
    const { store, seed } = await makeHarness();
    await seed("README.md", "readme\n");
    const v = await seed("Readme.md", "twin\n");
    unwrap(await store.save("Readme.md", { content: "twin edited\n", baseVersionId: v.versionId }, PRINCIPAL), "edit");
  });

  it("rename: refused into a dot location or onto a twin; a case-only rename and a move OUT of a dot location pass", async () => {
    const { store, seed } = await makeHarness();
    await seed("README.md", "readme\n");
    await seed(".vscode/old.md", "planted\n");
    let v = await seed("plan.md", "plan\n");

    expect(refusedCode(await store.rename({ from: "plan.md", to: ".vscode/plan.md", baseVersionId: v.versionId }))).toBe(
      "path_refused"
    );
    expect(refusedCode(await store.rename({ from: "plan.md", to: "readme.md", baseVersionId: v.versionId }))).toBe(
      "path_refused"
    );

    v = unwrap(await store.rename({ from: "plan.md", to: "PLAN.md", baseVersionId: v.versionId }), "case-only rename");
    unwrap(await store.rename({ from: ".vscode/old.md", to: "old.md", baseVersionId: v.versionId }), "move out");
  });
});

// ---------------------------------------------------------------------------
// Issue #1176 — an explicit markers-query filter matches any id of the person
// it NAMES (the WorkOS id on stamps, the principal ROW id on the roster),
// whoever is asking. Filtering only: it narrows what the caller can read.
// ---------------------------------------------------------------------------

describe("BackendDocStore queryMarkers — explicit filter peers (#1176)", () => {
  // A caller that is NOT the named person (an agent's principal row). The
  // store's DocPrincipal is typed `principalKind: "user"`; what matters here
  // is only that the caller's id differs from every id the filter names.
  const AGENT: DocPrincipal = {
    principalId: "01AGENTPRINCIPAL",
    displayName: "Ops Agent",
    email: null,
    principalKind: "user",
  };
  const envelope = (json: Record<string, unknown>): string => `<!-- @draftmesh${JSON.stringify(json)} -->`;
  const DOC = [
    "# Plan",
    "",
    "Ship it.",
    envelope({
      type: "comment",
      id: "m-row",
      author: "Aria",
      status: "open",
      mentions: [{ name: "Dana", principalId: "01ROW" }],
      payload: { text: "Dana, by row id" },
    }),
    envelope({
      type: "comment",
      id: "m-stamp",
      author: "Aria",
      status: "open",
      mentions: [{ name: "Dana", principalId: "user_dana" }],
      payload: { text: "Dana, by WorkOS id" },
    }),
    envelope({
      type: "comment",
      id: "m-raj",
      author: "Aria",
      status: "open",
      mentions: [{ name: "Raj", principalId: "01RAJ" }],
      payload: { text: "Raj" },
    }),
    "",
  ].join("\n");
  const ids = (r: Awaited<ReturnType<DocStore["queryMarkers"]>>): string[] =>
    unwrap(r, "queryMarkers").items.map((i) => i.marker.id).sort();

  it("an AGENT caller naming a person's WorkOS id finds the marker addressed by their row id", async () => {
    const seen: string[] = [];
    const { store, seed } = await makeHarness({
      filterIdPeers: async (id) => {
        seen.push(id);
        return id === "user_dana" ? ["01ROW"] : id === "01ROW" ? ["user_dana"] : [];
      },
    });
    await seed("plan.md", DOC);
    expect(ids(await store.queryMarkers({ mentions: "user_dana" }, AGENT))).toEqual(["m-row", "m-stamp"]);
    expect(ids(await store.queryMarkers({ mentions: "01ROW" }, AGENT))).toEqual(["m-row", "m-stamp"]);
    // Keyed on the NAMED id — never the caller's.
    expect(seen).toEqual(["user_dana", "01ROW"]);
    // "me" is never resolved through the peers.
    await store.queryMarkers({ mentions: "me" }, AGENT);
    expect(seen).toEqual(["user_dana", "01ROW"]);
  });

  it("with no resolver the explicit filter is exact, as before", async () => {
    const { store, seed } = await makeHarness();
    await seed("plan.md", DOC);
    expect(ids(await store.queryMarkers({ mentions: "user_dana" }, AGENT))).toEqual(["m-stamp"]);
    expect(ids(await store.queryMarkers({ mentions: "user_nobody" }, AGENT))).toEqual([]);
  });

  it("a throwing resolver still answers the exact matches", async () => {
    const { store, seed } = await makeHarness({
      filterIdPeers: async () => {
        throw new Error("registry down");
      },
    });
    await seed("plan.md", DOC);
    expect(ids(await store.queryMarkers({ mentions: "user_dana" }, AGENT))).toEqual(["m-stamp"]);
  });
});
