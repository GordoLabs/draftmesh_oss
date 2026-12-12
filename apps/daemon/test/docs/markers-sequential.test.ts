/**
 * REPRO: sequential commenting. "Once I leave one comment I cannot comment anymore."
 *
 * Runs against the hosted store (#1407 Wave D): the workspace's
 * BackendDocStore on the hosted test host, read back from the sync ref.
 */
import { describe, it, expect, afterEach } from "vitest";
import { parseMarkers } from "@draftmesh/contracts";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import { startHostedTestHost, type HostedTestHost } from "../../../../test/daemon/hosted-helpers.js";

const daemons: HostedTestHost[] = [];
afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.close().catch(() => {});
});

interface FreshWorkspace {
  store: DocStore;
  /** The stored bytes at `plan.md` (markers included). */
  readPlan: () => Promise<string>;
  host: HostedTestHost;
  ws: string;
}

async function freshWorkspace(): Promise<FreshWorkspace> {
  const host = await startHostedTestHost();
  daemons.push(host);
  const ws = await host.createWorkspace();
  return {
    store: host.docStore(ws),
    readPlan: async () => (await host.readDoc(ws, "plan.md")) ?? "",
    host,
    ws,
  };
}

describe("REPRO: two sequential comments", () => {
  it("second comment must succeed with base advanced to the first comment's versionId", async () => {
    const { store, readPlan, host } = await freshWorkspace();
    void host;
    const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    let base = created.value.versionId;

    // Comment #1
    const m1 = await store.addMarker("plan.md", {
      type: "comment", baseVersionId: base,
      anchor: { quote: "quick brown fox", spliceByteOffset: docBody.indexOf("fox") + 3 },
      payload: { text: "first comment" },
    } as any, principal);
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;
    base = m1.value.versionId;

    const diskAfter1 = await readPlan();

    // Comment #2 — base advanced to m1.versionId, exactly as the UI does
    const m2 = await store.addMarker("plan.md", {
      type: "comment", baseVersionId: base,
      anchor: { quote: "Second paragraph", spliceByteOffset: diskAfter1.indexOf("Second paragraph") + 16 },
      payload: { text: "second comment" },
    } as any, principal);
    expect(m2.ok, `second comment failed: ${JSON.stringify(m2.ok ? "" : m2.error)}`).toBe(true);
  });

  it("WITH 300ms human delay between comments", async () => {
    const { store, readPlan, host } = await freshWorkspace();
    void host;
    const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };
    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    let base = created.value.versionId;

    const m1 = await store.addMarker("plan.md", {
      type: "comment", baseVersionId: base,
      anchor: { quote: "quick brown fox", spliceByteOffset: docBody.indexOf("fox") + 3 },
      payload: { text: "first" },
    } as any, principal);
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;
    base = m1.value.versionId;

    await new Promise((r) => setTimeout(r, 300)); // a human pause between the two comments

    const diskAfter1 = await readPlan();
    const m2 = await store.addMarker("plan.md", {
      type: "comment", baseVersionId: base,
      anchor: { quote: "Second paragraph", spliceByteOffset: diskAfter1.indexOf("Second paragraph") + 16 },
      payload: { text: "second" },
    } as any, principal);
    expect(m2.ok, `delayed second comment failed: ${JSON.stringify(m2.ok ? "" : m2.error)}`).toBe(true);
  });

  it("PRE-EXISTING document (landed by a sync push, not a save), then two comments", async () => {
    // Closest to the real user: a .md file that already existed when the
    // workspace reached the host, so its first version is a raw sync-ref
    // commit (NOT a store save).
    const { store, readPlan, host, ws } = await freshWorkspace();
    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const seeded = await host.seedDoc(ws, "plan.md", docBody);
    const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };

    let base = seeded.versionId;

    const m1 = await store.addMarker("plan.md", {
      type: "comment", baseVersionId: base,
      anchor: { quote: "quick brown fox", spliceByteOffset: docBody.indexOf("fox") + 3 },
      payload: { text: "first" },
    } as any, principal);
    expect(m1.ok, `first comment failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;
    base = m1.value.versionId;

    const diskAfter1 = await readPlan();
    const m2 = await store.addMarker("plan.md", {
      type: "comment", baseVersionId: base,
      anchor: { quote: "Second paragraph", spliceByteOffset: diskAfter1.indexOf("Second paragraph") + 16 },
      payload: { text: "second" },
    } as any, principal);
    expect(m2.ok, `second comment failed: ${JSON.stringify(m2.ok ? "" : m2.error)}`).toBe(true);
  });

  it("STALE base (UI race): second comment reuses comment#1's base — expect 412", async () => {
    const { store, readPlan, host } = await freshWorkspace();
    void host;
    const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };
    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    const staleBase = created.value.versionId;

    const m1 = await store.addMarker("plan.md", {
      type: "comment", baseVersionId: staleBase,
      anchor: { quote: "quick brown fox", spliceByteOffset: docBody.indexOf("fox") + 3 },
      payload: { text: "first" },
    } as any, principal);
    expect(m1.ok).toBe(true);

    const diskAfter1 = await readPlan();
    const m2 = await store.addMarker("plan.md", {
      type: "comment", baseVersionId: staleBase, // STALE — not advanced
      anchor: { quote: "Second paragraph", spliceByteOffset: diskAfter1.indexOf("Second paragraph") + 16 },
      payload: { text: "second" },
    } as any, principal);
    expect(m2.ok).toBe(false);
    if (!m2.ok) expect(m2.error.code).toBe("precondition_failed");
  });
});

describe("suggestion decisions (accept/reject)", () => {
  it("accept applies a replace suggestion and removes the marker; content + versionId come back", async () => {
    const { store, readPlan, host } = await freshWorkspace();
    void host;
    const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    let base = created.value.versionId;

    const m1 = await store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: "quick brown fox", spliceByteOffset: docBody.indexOf("fox") + 3 },
      payload: { op: "replace", replacement: "swift red fox" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;
    base = m1.value.versionId;
    const markerId = m1.value.marker.id;

    const decided = await store.decideSuggestion("plan.md", markerId, { baseVersionId: base, action: "accept" }, principal);
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;
    expect(typeof decided.value.versionId).toBe("string");
    expect(decided.value.content).toContain("swift red fox");
    expect(decided.value.content).not.toContain("quick brown fox");
    expect(decided.value.content).not.toContain("@draftmesh{");

    const diskAfter = await readPlan();
    expect(diskAfter).toBe(decided.value.content);
    expect(parseMarkers(diskAfter).annotations.find((a) => a.id === markerId)).toBeUndefined();
  });

  /**
   * REGRESSION (AT-64, Phase 2b live QA): accepting two independent per-block
   * DELETE suggestions — one anchored at the tail of paragraph 1, one anchored
   * at the head of paragraph 2 — must never merge the two paragraphs. The
   * paragraph-1 anchor ("ha.", the tail of "alpha.") lands exactly where
   * ownLineMarker walks the marker into the pre-existing "\n\n" blank-line gap
   * between the two paragraphs. Before the fix, addMarker's own-line padding
   * added no bytes of its own there (both flanking newlines already existed),
   * so decideSuggestion's removeMarkerSpan could not tell those two newlines
   * apart from a marker's own added padding, and stripped one on accept —
   * silently merging "alpha." and "Second..." into one paragraph (D-3
   * violation). Seeds both markers, accepts them in each order, and pins the
   * "\n\n" separator surviving in the final bytes.
   */
  async function seedTwoBlockDeleteSuggestions(): Promise<{
    store: DocStore;
    readPlan: () => Promise<string>;
    host: HostedTestHost;
    marker1Id: string;
    marker2Id: string;
    base: string;
  }> {
    const { store, readPlan, host } = await freshWorkspace();
    const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };

    const docBody = "First sacrificial paragraph AT64 alpha.\n\nSecond sacrificial paragraph AT64 beta.";
    const created = await store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    let base = created.value.versionId;

    // Anchor 1: tail of paragraph 1 ("alpha." ends with "ha.").
    const anchor1 = "ha.";
    const off1 = docBody.indexOf(anchor1) + anchor1.length;
    const m1 = await store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: anchor1, spliceByteOffset: off1 },
      payload: { op: "delete" },
    } as any, principal);
    if (!m1.ok) throw new Error(`m1 failed: ${JSON.stringify(m1.error)}`);
    base = m1.value.versionId;

    // Anchor 2: head of paragraph 2.
    const diskAfter1 = await readPlan();
    const anchor2 = "Second sacrificial paragraph AT64 be";
    const off2 = diskAfter1.indexOf(anchor2) + anchor2.length;
    const m2 = await store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: anchor2, spliceByteOffset: off2 },
      payload: { op: "delete" },
    } as any, principal);
    if (!m2.ok) throw new Error(`m2 failed: ${JSON.stringify(m2.error)}`);
    base = m2.value.versionId;

    return { store, readPlan, host, marker1Id: m1.value.marker.id, marker2Id: m2.value.marker.id, base };
  }

  it("AT-64: accepting two per-block deletes (paragraph-1-tail then paragraph-2-head) preserves the blank-line separator", async () => {
    const { store, readPlan, host, marker1Id, marker2Id, base } = await seedTwoBlockDeleteSuggestions();
    void host;
    const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };

    const d1 = await store.decideSuggestion("plan.md", marker1Id, { baseVersionId: base, action: "accept" }, principal);
    expect(d1.ok, `accept 1 failed: ${JSON.stringify(d1.ok ? "" : d1.error)}`).toBe(true);
    if (!d1.ok) return;

    const d2 = await store.decideSuggestion("plan.md", marker2Id, { baseVersionId: d1.value.versionId, action: "accept" }, principal);
    expect(d2.ok, `accept 2 failed: ${JSON.stringify(d2.ok ? "" : d2.error)}`).toBe(true);
    if (!d2.ok) return;

    // The two paragraphs must remain separate: the "\n\n" blank line survives,
    // and it must NOT have been collapsed into a single "\n" (which would
    // re-parse as one merged paragraph).
    expect(d2.value.content).toContain("alp\n\nta.");
    expect(d2.value.content).not.toContain("alp\nta.");
    expect(d2.value.content).not.toContain("@draftmesh{");

    const diskAfter = await readPlan();
    expect(diskAfter).toBe(d2.value.content);
  });

  it("AT-64 (reverse order): accepting paragraph-2-head then paragraph-1-tail also preserves the blank-line separator", async () => {
    const { store, readPlan, host, marker1Id, marker2Id, base } = await seedTwoBlockDeleteSuggestions();
    void host;
    const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };

    const d1 = await store.decideSuggestion("plan.md", marker2Id, { baseVersionId: base, action: "accept" }, principal);
    expect(d1.ok, `accept 2-first failed: ${JSON.stringify(d1.ok ? "" : d1.error)}`).toBe(true);
    if (!d1.ok) return;

    const d2 = await store.decideSuggestion("plan.md", marker1Id, { baseVersionId: d1.value.versionId, action: "accept" }, principal);
    expect(d2.ok, `accept 1-second failed: ${JSON.stringify(d2.ok ? "" : d2.error)}`).toBe(true);
    if (!d2.ok) return;

    expect(d2.value.content).toContain("alp\n\nta.");
    expect(d2.value.content).not.toContain("alp\nta.");
    expect(d2.value.content).not.toContain("@draftmesh{");

    const diskAfter = await readPlan();
    expect(diskAfter).toBe(d2.value.content);
  });
});
