/**
 * FG-002 — the store save's base-version contract, and the save gates every
 * host shares.
 *
 * A write over an EXISTING file with an empty baseVersionId is a permanent
 * contract violation (the client must re-pull the latest version and re-apply),
 * NOT a transient outage. A save must return `base_required` (400), which the
 * error policy classifies as non-retryable with a re-pull action — never the
 * old `bad_request` that was mislabeled "saved locally" + retryable.
 *
 * Each test calls the hosted store directly (#1407 Wave D: the workspace's
 * BackendDocStore on the hosted test host) — no HTTP layer in the loop.
 */

import { describe, it, expect, afterEach } from "vitest";
import { startHostedTestHost, type HostedTestHost } from "../../../../test/daemon/hosted-helpers.js";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";

const daemons: HostedTestHost[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    const host = daemons.pop();
    await host?.close().catch(() => {});
  }
});

const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };

async function freshWorkspace(): Promise<{
  store: DocStore;
  /** The stored bytes at `relPath` on the sync tip; null when absent. */
  stored: (relPath: string) => Promise<string | null>;
}> {
  const host = await startHostedTestHost();
  daemons.push(host);
  const ws = await host.createWorkspace();
  return { store: host.docStore(ws), stored: (relPath) => host.readDoc(ws, relPath) };
}

describe("store save — base-version contract (FG-002)", () => {
  it("create path: a new file with empty baseVersionId succeeds and returns a versionId", async () => {
    const { store, stored } = await freshWorkspace();

    const res = await store.save("plan.md", { content: "hello\n", baseVersionId: "" }, principal);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(typeof res.value.versionId).toBe("string");
    expect(res.value.versionId.length).toBeGreaterThan(0);
    expect(await stored("plan.md")).toBe("hello\n");
  });

  it("update over an EXISTING file with empty baseVersionId → base_required (not bad_request)", async () => {
    const { store } = await freshWorkspace();

    // Seed the file (create path).
    const created = await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, principal);
    expect(created.ok).toBe(true);

    // Now write over it WITHOUT a base — the FG-002 condition.
    const res = await store.save("plan.md", { content: "v2\n", baseVersionId: "" }, principal);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("base_required");
  });

  it("update over an existing file with the correct base succeeds (control)", async () => {
    const { store } = await freshWorkspace();

    const created = await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, principal);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const res = await store.save("plan.md",
      { content: "v2\n", baseVersionId: created.value.versionId }, principal);

    expect(res.ok).toBe(true);
  });
});

describe("store save — per-document base gating (cross-doc 412)", () => {
  it("a base made stale ONLY by another doc's capture still succeeds", async () => {
    const { store } = await freshWorkspace();

    const createdA = await store.save("a.md", { content: "a v1\n", baseVersionId: "" }, principal);
    expect(createdA.ok).toBe(true);
    if (!createdA.ok) return;

    // Unrelated activity: another doc changes, advancing the workspace-wide
    // HEAD past a.md's base. a.md's own bytes are untouched.
    const createdB = await store.save("b.md", { content: "b v1\n", baseVersionId: "" }, principal);
    expect(createdB.ok).toBe(true);

    // The live-repro'd Phase 2b bug: the very first marker/save op against
    // a.md after ANY other file's capture 412'd ("This document changed since
    // you loaded it") even though a.md never changed. The precondition is
    // per-DOCUMENT: a.md's bytes at base === bytes at HEAD ⇒ proceed.
    const res = await store.save("a.md",
      { content: "a v2\n", baseVersionId: createdA.value.versionId }, principal);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.versionId).not.toBe(createdA.value.versionId);
  });

  it("a stale base where THIS doc changed since base still 412s (control)", async () => {
    const { store } = await freshWorkspace();

    const created = await store.save("a.md", { content: "a v1\n", baseVersionId: "" }, principal);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const advanced = await store.save("a.md",
      { content: "a v2\n", baseVersionId: created.value.versionId }, principal);
    expect(advanced.ok).toBe(true);

    const res = await store.save("a.md",
      { content: "a v3 from stale base\n", baseVersionId: created.value.versionId }, principal);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("precondition_failed");
  });

  it("a garbage/unknown baseVersionId still 412s, never server_error", async () => {
    const { store } = await freshWorkspace();

    const created = await store.save("a.md", { content: "a v1\n", baseVersionId: "" }, principal);
    expect(created.ok).toBe(true);

    for (const bad of ["not-a-sha", "0000000000000000000000000000000000000000"]) {
      const res = await store.save("a.md", { content: "a v2\n", baseVersionId: bad }, principal);
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.error.code).toBe("precondition_failed");
    }
  });
});

// A JSON doc is a data store feeding live dashboards: a DraftMesh-side save
// must not be able to publish bytes that do not parse. Reads/list/sync stay
// tolerant — that is deliberately not tested here, because this seam only
// sees saves.
describe("store save — json save validation", () => {
  it("rejects invalid JSON content with invalid_json, writing nothing", async () => {
    const { store, stored } = await freshWorkspace();

    const res = await store.save("data.json", { content: "{broken", baseVersionId: "" }, principal);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("invalid_json");
    expect(res.error.detail).toBeTruthy();
    // The check runs before any backend I/O, so a broken payload costs nothing.
    expect(await stored("data.json")).toBeNull();
  });

  it("accepts valid JSON content", async () => {
    const { store, stored } = await freshWorkspace();

    const res = await store.save("data.json",
      { content: '{"rev": 2}\n', baseVersionId: "" }, principal);

    expect(res.ok).toBe(true);
    expect(await stored("data.json")).toBe('{"rev": 2}\n');
  });

  it("does not validate markdown content", async () => {
    const { store } = await freshWorkspace();

    const res = await store.save("notes.md", { content: "{broken", baseVersionId: "" }, principal);

    expect(res.ok).toBe(true);
  });
});

// The save seam refuses anything outside every registered document format,
// so a create can't produce a document no surface lists or syncs.
describe("store save — path/extension gate", () => {
  it("refuses an unlistable extension with bad_request, writing nothing", async () => {
    const { store, stored } = await freshWorkspace();

    const res = await store.save("notes.txt", { content: "hello\n", baseVersionId: "" }, principal);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("bad_request");
    // Issue #454: the refusal names its rule rather than a bare code.
    expect(res.error.detail).toEqual(expect.stringContaining("not a document format"));
    expect(await stored("notes.txt")).toBeNull();
  });

  it("refuses an unsafe path with not_found, writing nothing", async () => {
    const { store, stored } = await freshWorkspace();

    for (const unsafe of ["../escape.md", ".git/config", "/abs.md"]) {
      const res = await store.save(unsafe, { content: "x\n", baseVersionId: "" }, principal);
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.error.code).toBe("not_found");
    }
    expect(await stored(".git/config")).toBeNull();
  });
});
