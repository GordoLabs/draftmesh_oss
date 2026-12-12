// Suggestion decisions against the hosted store (#1407 Wave D): the
// workspace's BackendDocStore on the hosted test host, with its version
// backend standing in for the local capture's git log.
import { describe, it, expect, afterEach } from "vitest";
import { parseMarkers, serializeMarker, spliceMarker } from "@draftmesh/contracts";
import type { Annotation, SuggestionPayload } from "@draftmesh/contracts";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { startHostedTestHost, type HostedTestHost } from "../../../../test/daemon/hosted-helpers.js";

const daemons: HostedTestHost[] = [];
afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.close().catch(() => {});
});

/** One hosted workspace: its store, its version backend, its stored bytes. */
interface Ws {
  store: DocStore;
  backend: VersionBackend;
  /** The stored bytes at `relPath` on the sync tip (markers included). */
  stored: (relPath: string) => Promise<string>;
  /** Commit raw bytes, as a device push would land them — no store validation. */
  seed: (relPath: string, content: string) => Promise<{ versionId: string }>;
}

async function freshWorkspace(): Promise<{ ws: Ws; host: HostedTestHost }> {
  const host = await startHostedTestHost();
  daemons.push(host);
  const id = await host.createWorkspace();
  const ws: Ws = {
    store: host.docStore(id),
    backend: host.backend(id),
    stored: async (relPath) => (await host.readDoc(id, relPath)) ?? "",
    seed: (relPath, content) => host.seedDoc(id, relPath, content),
  };
  return { ws, host };
}

/** Every commit on the sync ref. */
async function countCommits(ws: Ws): Promise<number> {
  const page = await ws.backend.log({ limit: 1000, ref: "main" });
  return page.entries.length;
}
const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };

/**
 * Splice a hand-built suggestion marker directly into `content` — bypassing
 * addMarker's stricter HTTP-add-path validation entirely — to simulate a
 * marker that reached the store some other way (hand-authored, an agent writing
 * the file directly, or written before stricter validation existed). Returns
 * the new content and the marker's id so the caller can drive
 * decideSuggestion against it.
 */
function spliceRawSuggestionMarker(
  content: string,
  quote: string,
  payload: SuggestionPayload
): { content: string; markerId: string } {
  const id = `c-raw-${Math.random().toString(36).slice(2)}`;
  const annotation: Annotation = {
    type: "suggestion",
    id,
    author: null,
    status: "open",
    replies: [],
    payload,
    spliceByteOffset: 0,
    ...(quote !== "" ? { anchor: quote } : {}),
  };
  const ser = serializeMarker(annotation);
  if (!ser.ok) throw new Error(`serializeMarker failed: ${ser.error}`);
  const offset = quote === "" ? content.length : content.indexOf(quote) + quote.length;
  const spliced = spliceMarker(content, `\n${ser.marker}\n`, offset);
  return { content: spliced, markerId: id };
}

describe("decideSuggestion — accept op=replace", () => {
  it("replaces the anchored text, removes the marker, exactly one new commit, disk matches returned content", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    let base = created.value.versionId;

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: "quick brown fox", spliceByteOffset: docBody.indexOf("fox") + 3 },
      payload: { op: "replace", replacement: "swift red fox" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;
    base = m1.value.versionId;
    const markerId = m1.value.marker.id;

    const commitsBefore = await countCommits(ws);
    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: base, action: "accept" }, principal);
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;
    const commitsAfter = await countCommits(ws);
    expect(commitsAfter).toBe(commitsBefore + 1);

    expect(decided.value.content).toContain("swift red fox");
    expect(decided.value.content).not.toContain("quick brown fox");
    expect(decided.value.content).not.toContain("@draftmesh{");

    const diskAfter = await ws.stored("plan.md");
    expect(diskAfter).toBe(decided.value.content);
    expect(parseMarkers(diskAfter).annotations.find((a) => a.id === markerId)).toBeUndefined();

    // The accept commit is stamped with an audit message identifying the
    // suggestion and who accepted it (decision 5).
    const page = await ws.backend.log({ limit: 1, ref: "main" });
    expect(page.entries[0]?.message).toBe(`accept suggestion ${markerId} by ${principal.displayName}`);
  });
});

describe("decideSuggestion — accept op=delete", () => {
  it("removes the anchored text and the marker", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    let base = created.value.versionId;

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: "brown fox ", spliceByteOffset: docBody.indexOf("brown fox ") + "brown fox ".length },
      payload: { op: "delete" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;
    base = m1.value.versionId;
    const markerId = m1.value.marker.id;

    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: base, action: "accept" }, principal);
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;

    expect(decided.value.content).not.toContain("brown fox");
    expect(decided.value.content).toContain("The quick");
    expect(decided.value.content).toContain("jumps over the lazy dog");
    expect(decided.value.content).not.toContain("@draftmesh{");

    const diskAfter = await ws.stored("plan.md");
    expect(diskAfter).toBe(decided.value.content);
    expect(parseMarkers(diskAfter).annotations.find((a) => a.id === markerId)).toBeUndefined();
  });
});

describe("decideSuggestion — accept op=insert", () => {
  it("inserts the replacement immediately after the anchor, preserving the anchor text", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    let base = created.value.versionId;

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: "lazy dog", spliceByteOffset: docBody.indexOf("lazy dog") + "lazy dog".length },
      payload: { op: "insert", replacement: " (renamed)" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;
    base = m1.value.versionId;
    const markerId = m1.value.marker.id;

    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: base, action: "accept" }, principal);
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;

    expect(decided.value.content).toContain("lazy dog (renamed)");
    expect(decided.value.content).not.toContain("@draftmesh{");
  });
});

describe("decideSuggestion — orphaned quote (accept)", () => {
  it("returns suggestion_orphaned and leaves the file unchanged when the anchored prose was edited away", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    let base = created.value.versionId;

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: "Second paragraph", spliceByteOffset: docBody.indexOf("Second paragraph") + "Second paragraph".length },
      payload: { op: "replace", replacement: "Edited paragraph" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;
    const versionAfterAdd = m1.value.versionId;
    const markerId = m1.value.marker.id;

    // Edit away the visible prose occurrence of the quoted text (the marker's own
    // serialized anchor field is untouched), using the new versionId as base.
    const contentAfterAdd = await ws.stored("plan.md");
    const editedContent = contentAfterAdd.replace("Second paragraph here.", "Something else entirely here.");
    expect(editedContent).not.toBe(contentAfterAdd);
    const edited = await ws.store.save("plan.md", { content: editedContent, baseVersionId: versionAfterAdd }, principal);
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    const versionAfterEdit = edited.value.versionId;

    const commitsBefore = await countCommits(ws);
    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: versionAfterEdit, action: "accept" }, principal);
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error.code).toBe("suggestion_orphaned");

    const commitsAfter = await countCommits(ws);
    expect(commitsAfter).toBe(commitsBefore);
    const diskAfter = await ws.stored("plan.md");
    expect(diskAfter).toBe(editedContent);
  });
});

describe("table anchors that repeat in the table (#1172)", () => {
  const table = "# Reqs\n\n| ID | Must |\n| -- | ---- |\n| R1 | Yes |\n| R2 | No  |\n| R3 | Yes |\n\nTail.\n";

  it("refuses a suggestion on the first of two Yes cells, with the fix in the detail, and writes nothing", async () => {
    const { ws } = await freshWorkspace();
    const created = await ws.store.save("reqs.md", { content: table, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    const commitsBefore = await countCommits(ws);

    const added = await ws.store.addMarker("reqs.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "Yes", spliceByteOffset: table.indexOf("Yes") },
      payload: { op: "replace", replacement: "No" },
    } as any, principal);
    expect(added.ok).toBe(false);
    if (added.ok) return;
    expect(added.error.code).toBe("bad_request");
    expect((added.error as { detail?: string }).detail).toMatch(/appears more than once in this table/);
    expect(await countCommits(ws)).toBe(commitsBefore);
    expect(await ws.stored("reqs.md")).toBe(table);
  });

  it("an existing suggestion on a repeated cell answers suggestion_orphaned on Accept and leaves the file unchanged", async () => {
    const { ws } = await freshWorkspace();
    // Placed after the table, as the create path placed one before the guard.
    const raw = spliceRawSuggestionMarker(table, "| R3 | Yes |", { op: "replace", replacement: "No" });
    const content = raw.content.replace('"anchor":"| R3 | Yes |"', '"anchor":"Yes"');
    // Landed as a device push would, so the marker's bytes are exactly these.
    const seeded = await ws.seed("reqs.md", content);
    const commitsBefore = await countCommits(ws);

    const decided = await ws.store.decideSuggestion("reqs.md", raw.markerId, { baseVersionId: seeded.versionId, action: "accept" }, principal);
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error.code).toBe("suggestion_orphaned");
    expect(await countCommits(ws)).toBe(commitsBefore);
    expect(await ws.stored("reqs.md")).toBe(content);
  });
});

describe("decideSuggestion — reject", () => {
  it("removes only the marker, restoring the exact pre-marker prose, in one commit", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    let base = created.value.versionId;

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: "Second paragraph", spliceByteOffset: docBody.indexOf("Second paragraph") + "Second paragraph".length },
      payload: { op: "delete" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;
    base = m1.value.versionId;
    const markerId = m1.value.marker.id;

    const commitsBefore = await countCommits(ws);
    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: base, action: "reject" }, principal);
    expect(decided.ok, `reject failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;
    const commitsAfter = await countCommits(ws);
    expect(commitsAfter).toBe(commitsBefore + 1);

    expect(decided.value.content).toBe(docBody);
    const diskAfter = await ws.stored("plan.md");
    expect(diskAfter).toBe(docBody);
    expect(parseMarkers(diskAfter).annotations.find((a) => a.id === markerId)).toBeUndefined();

    // The reject commit is stamped with an audit message identifying the
    // suggestion and who rejected it (decision 5).
    const page = await ws.backend.log({ limit: 1, ref: "main" });
    expect(page.entries[0]?.message).toBe(`reject suggestion ${markerId} by ${principal.displayName}`);
  });
});

describe("decideSuggestion — reject with a reason (#1171)", () => {
  async function seededSuggestion() {
    const { ws } = await freshWorkspace();
    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "quick brown", spliceByteOffset: docBody.indexOf("quick brown") + "quick brown".length },
      payload: { op: "replace", replacement: "slow red", text: "Calmer" },
    } as any, principal);
    if (!m1.ok) throw new Error(`add suggestion failed: ${JSON.stringify(m1.error)}`);
    return { ws, docBody, base: m1.value.versionId, markerId: m1.value.marker.id };
  }

  it("records the reason in the commit trailer, leaves the bytes as a plain reject, and History reports it with the wording", async () => {
    const { ws, docBody, base, markerId } = await seededSuggestion();
    const decided = await ws.store.decideSuggestion("plan.md", markerId,
      { baseVersionId: base, action: "reject", reason: "  Out of scope for v1  " }, principal
    );
    expect(decided.ok, `reject failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;
    expect(decided.value.content).toBe(docBody);
    expect(await ws.stored("plan.md")).toBe(docBody);

    const page = await ws.backend.log({ limit: 1, ref: "main" });
    expect(page.entries[0]?.message).toBe(
      `reject suggestion ${markerId} by ${principal.displayName}\n\nDraftMesh-Reject-Reason: "Out of scope for v1"`
    );

    const history = await ws.store.history("plan.md", { pageSize: 10, cursor: null });
    expect(history.ok).toBe(true);
    if (!history.ok) return;
    const row = history.value.items[0]!;
    expect(row.whatChanged).toBe("Rejected a suggestion from Tester on plan.md");
    expect(row.suggestionDecision).toMatchObject({
      action: "reject",
      markerId,
      reason: "Out of scope for v1",
      suggestion: { op: "replace", quote: "quick brown", replacement: "slow red", note: "Calmer", author: "Tester" },
    });
  });

  it("a blank reason is absent: the message is byte-identical to a plain reject", async () => {
    const { ws, base, markerId } = await seededSuggestion();
    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: base, action: "reject", reason: "   " }, principal
    );
    expect(decided.ok).toBe(true);
    const page = await ws.backend.log({ limit: 1, ref: "main" });
    expect(page.entries[0]?.message).toBe(`reject suggestion ${markerId} by ${principal.displayName}`);
  });

  it("refuses an accept with a reason, and an over-cap reason, with bad_request and no commit", async () => {
    const { ws, base, markerId } = await seededSuggestion();
    const diskBefore = await ws.stored("plan.md");
    const commitsBefore = await countCommits(ws);
    const accept = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: base, action: "accept", reason: "because" }, principal
    );
    expect(accept.ok).toBe(false);
    if (!accept.ok) expect(accept.error.code).toBe("bad_request");
    const tooLong = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: base, action: "reject", reason: "x".repeat(1001) }, principal
    );
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error.code).toBe("bad_request");
    expect(await countCommits(ws)).toBe(commitsBefore);
    expect(await ws.stored("plan.md")).toBe(diskBefore);
  });

  it("an accept without a reason reports the wording in History and no reason", async () => {
    const { ws, base, markerId } = await seededSuggestion();
    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: base, action: "accept" }, principal
    );
    expect(decided.ok).toBe(true);
    const history = await ws.store.history("plan.md", { pageSize: 10, cursor: null });
    if (!history.ok) throw new Error("history failed");
    const decision = history.value.items[0]!.suggestionDecision;
    expect(decision).toMatchObject({ action: "accept", markerId, suggestion: { op: "replace", replacement: "slow red" } });
    expect(decision).not.toHaveProperty("reason");
  });
});

describe("decideSuggestion — stale baseVersionId", () => {
  it("returns precondition_failed and leaves the file unchanged", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    let base = created.value.versionId;

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: "quick brown fox", spliceByteOffset: docBody.indexOf("fox") + 3 },
      payload: { op: "replace", replacement: "swift red fox" },
    } as any, principal);
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;
    const staleBase = m1.value.versionId;
    const markerId = m1.value.marker.id;

    // Advance the doc out from under the stale base with an unrelated write.
    const contentAfterAdd = await ws.stored("plan.md");
    const advanced = await ws.store.save("plan.md", { content: contentAfterAdd + "\nExtra line.\n", baseVersionId: staleBase }, principal);
    expect(advanced.ok).toBe(true);
    if (!advanced.ok) return;

    const diskBeforeDecide = await ws.stored("plan.md");
    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: staleBase, action: "accept" }, principal);
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error.code).toBe("precondition_failed");

    const diskAfter = await ws.stored("plan.md");
    expect(diskAfter).toBe(diskBeforeDecide);
  });
});

describe("decideSuggestion — non-suggestion marker type", () => {
  it("returns bad_request for a type:'comment' marker", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    const base = created.value.versionId;

    const m1 = await ws.store.addMarker("plan.md", {
      type: "comment", baseVersionId: base,
      anchor: { quote: "quick brown fox", spliceByteOffset: docBody.indexOf("fox") + 3 },
      payload: { text: "just a comment" },
    } as any, principal);
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;
    const markerId = m1.value.marker.id;

    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: m1.value.versionId, action: "accept" }, principal);
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error.code).toBe("bad_request");
  });
});

describe("decideSuggestion — markerId not found", () => {
  it("returns not_found", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "# Title\n\nJust some prose.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    const base = created.value.versionId;

    const decided = await ws.store.decideSuggestion("plan.md", "c-does-not-exist", { baseVersionId: base, action: "accept" }, principal);
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error.code).toBe("not_found");
  });
});

describe("decideSuggestion — empty/absent anchor", () => {
  it("returns suggestion_orphaned when accepting a suggestion whose anchor quote is empty (op=insert needs no quote)", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "# Title\n\nJust some prose.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    let base = created.value.versionId;

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: "", spliceByteOffset: 0 },
      payload: { op: "insert", replacement: "Note: " },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;
    base = m1.value.versionId;
    const markerId = m1.value.marker.id;
    expect(m1.value.marker.anchor).toBeUndefined();

    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: base, action: "accept" }, principal);
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error.code).toBe("suggestion_orphaned");
  });
});

describe("decideSuggestion — multiple occurrences of the quote (marker-proximal disambiguation)", () => {
  it("accept edits the occurrence adjacent to the marker, leaving a later out-of-band duplicate untouched", async () => {
    // Policy: spliceByteOffset is the authoritative marker position (see
    // markers.ts doc comments). When the anchored quote occurs more than once
    // in the document, accept must edit the occurrence the marker actually
    // sits next to — never some other occurrence of the same text elsewhere
    // in the document, even if that other occurrence happens to be the last
    // one in document order.
    const { ws } = await freshWorkspace();

    const docBody = "Alpha bravo charlie delta.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    let base = created.value.versionId;

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: "Alpha bravo", spliceByteOffset: docBody.indexOf("Alpha bravo") + "Alpha bravo".length },
      payload: { op: "replace", replacement: "ALPHA BRAVO" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;
    const versionAfterAdd = m1.value.versionId;
    const markerId = m1.value.marker.id;

    // Introduce a SECOND occurrence of the quoted text, out-of-band, further
    // down the document — after the marker was already anchored to the first.
    const contentAfterAdd = await ws.stored("plan.md");
    const withSecondOccurrence = contentAfterAdd + "\nAlpha bravo again at the end.\n";
    const advanced = await ws.store.save("plan.md", { content: withSecondOccurrence, baseVersionId: versionAfterAdd }, principal);
    expect(advanced.ok).toBe(true);
    if (!advanced.ok) return;
    const versionAfterAdvance = advanced.value.versionId;

    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: versionAfterAdvance, action: "accept" }, principal);
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;

    // The marker-adjacent (original, first) occurrence is edited; the later
    // duplicate appended out-of-band is left untouched.
    expect(decided.value.content).toContain("ALPHA BRAVO charlie delta.");
    expect(decided.value.content).toContain("Alpha bravo again at the end.");
    expect(decided.value.content).not.toContain("ALPHA BRAVO again at the end.");
  });

  it("accept edits the marker-adjacent occurrence even with duplicates both BEFORE and AFTER the marker", async () => {
    const { ws } = await freshWorkspace();

    // Three paragraphs, each containing the quoted text. The marker is
    // anchored to the MIDDLE occurrence — duplicates exist both before and
    // after it in document order.
    const docBody = "Alpha bravo one.\n\nAlpha bravo two.\n\nAlpha bravo three.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");
    const base = created.value.versionId;

    const secondOccurrenceEnd = docBody.indexOf("Alpha bravo two") + "Alpha bravo".length;
    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: base,
      anchor: { quote: "Alpha bravo", spliceByteOffset: secondOccurrenceEnd },
      payload: { op: "replace", replacement: "ALPHA BRAVO" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const decided = await ws.store.decideSuggestion("plan.md", m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" }, principal
    );
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;

    expect(decided.value.content).toContain("Alpha bravo one.");
    expect(decided.value.content).toContain("ALPHA BRAVO two.");
    expect(decided.value.content).toContain("Alpha bravo three.");
    // Exactly the middle occurrence changed — not the ones before or after it.
    expect((decided.value.content.match(/ALPHA BRAVO/g) ?? []).length).toBe(1);
  });
});

describe("addMarker — strict suggestion validation", () => {
  it("rejects op=replace with no replacement", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const res = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "prose here", spliceByteOffset: docBody.indexOf("prose here") + "prose here".length },
      payload: { op: "replace" },
    } as any, principal);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("bad_request");
  });

  it("rejects op=insert with an empty replacement", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const res = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "", spliceByteOffset: 0 },
      payload: { op: "insert", replacement: "" },
    } as any, principal);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("bad_request");
  });

  it("rejects op=delete with an empty anchor quote", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const res = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "", spliceByteOffset: 0 },
      payload: { op: "delete" },
    } as any, principal);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("bad_request");
  });

  it("accepts a valid op=delete suggestion (no replacement) and serializes it into the file", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const res = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "prose here", spliceByteOffset: docBody.indexOf("prose here") + "prose here".length },
      payload: { op: "delete" },
    } as any, principal);
    expect(res.ok, `add failed: ${JSON.stringify(res.ok ? "" : res.error)}`).toBe(true);
    if (!res.ok) return;
    expect((res.value.marker.payload as SuggestionPayload).op).toBe("delete");

    const fileContent = await ws.stored("plan.md");
    const found = parseMarkers(fileContent).annotations.find((a) => a.id === res.value.marker.id) as Annotation | undefined;
    expect(found).toBeDefined();
    expect((found!.payload as SuggestionPayload).op).toBe("delete");
  });

  it("round-trips payload.text note through the file", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const res = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "prose here", spliceByteOffset: docBody.indexOf("prose here") + "prose here".length },
      payload: { op: "replace", replacement: "prose there", text: "please reconsider" },
    } as any, principal);
    expect(res.ok, `add failed: ${JSON.stringify(res.ok ? "" : res.error)}`).toBe(true);
    if (!res.ok) return;

    const fileContent = await ws.stored("plan.md");
    const found = parseMarkers(fileContent).annotations.find((a) => a.id === res.value.marker.id) as Annotation | undefined;
    expect(found).toBeDefined();
    expect((found!.payload as SuggestionPayload).text).toBe("please reconsider");
  });
});

describe("decideSuggestion — malformed payload pushed straight to the store (bypassing addMarker validation)", () => {
  it("rejects accept of op=replace with no replacement: bad_request, bytes unchanged, no new commit", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    // op:"replace" with NO "replacement" key at all — parses fine at the
    // file-parsing layer (replacement is optional there), but must not apply.
    const { content: withMarker, markerId } = spliceRawSuggestionMarker(docBody, "prose here", { op: "replace" });
    // Landed as a device push would: the store's add path would refuse it.
    const written = { value: await ws.seed("plan.md", withMarker) };

    const commitsBefore = await countCommits(ws);
    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: written.value.versionId, action: "accept" }, principal);
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error.code).toBe("bad_request");

    const commitsAfter = await countCommits(ws);
    expect(commitsAfter).toBe(commitsBefore);
    const diskAfter = await ws.stored("plan.md");
    expect(diskAfter).toBe(withMarker);
    expect(diskAfter).toContain("prose here"); // anchored prose untouched
  });

  it("rejects accept of op=insert with a MISSING replacement: bad_request, bytes unchanged, no new commit", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const { content: withMarker, markerId } = spliceRawSuggestionMarker(docBody, "prose here", { op: "insert" });
    // Landed as a device push would: the store's add path would refuse it.
    const written = { value: await ws.seed("plan.md", withMarker) };

    const commitsBefore = await countCommits(ws);
    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: written.value.versionId, action: "accept" }, principal);
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error.code).toBe("bad_request");

    const commitsAfter = await countCommits(ws);
    expect(commitsAfter).toBe(commitsBefore);
    const diskAfter = await ws.stored("plan.md");
    expect(diskAfter).toBe(withMarker);
  });

  it("rejects accept of op=insert with an EMPTY-STRING replacement: bad_request, bytes unchanged, no new commit", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const { content: withMarker, markerId } = spliceRawSuggestionMarker(docBody, "prose here", { op: "insert", replacement: "" });
    // Landed as a device push would: the store's add path would refuse it.
    const written = { value: await ws.seed("plan.md", withMarker) };

    const commitsBefore = await countCommits(ws);
    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: written.value.versionId, action: "accept" }, principal);
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error.code).toBe("bad_request");

    const commitsAfter = await countCommits(ws);
    expect(commitsAfter).toBe(commitsBefore);
    const diskAfter = await ws.stored("plan.md");
    expect(diskAfter).toBe(withMarker);
  });
});

describe("decideSuggestion — reject while orphaned", () => {
  it("reject succeeds, removes the marker, and leaves the surrounding prose untouched even when the anchor is gone", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "Second paragraph", spliceByteOffset: docBody.indexOf("Second paragraph") + "Second paragraph".length },
      payload: { op: "replace", replacement: "Edited paragraph" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;
    const versionAfterAdd = m1.value.versionId;
    const markerId = m1.value.marker.id;

    // Edit away the visible prose occurrence of the quoted text — the marker
    // itself (its serialized anchor field) is untouched, so it is now orphaned.
    const contentAfterAdd = await ws.stored("plan.md");
    const editedContent = contentAfterAdd.replace("Second paragraph here.", "Something else entirely here.");
    expect(editedContent).not.toBe(contentAfterAdd);
    const edited = await ws.store.save("plan.md", { content: editedContent, baseVersionId: versionAfterAdd }, principal);
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    const versionAfterEdit = edited.value.versionId;

    const commitsBefore = await countCommits(ws);
    const decided = await ws.store.decideSuggestion("plan.md", markerId, { baseVersionId: versionAfterEdit, action: "reject" }, principal);
    expect(decided.ok, `reject failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;

    const commitsAfter = await countCommits(ws);
    expect(commitsAfter).toBe(commitsBefore + 1);

    // The marker is gone; the (already-edited) surrounding prose — including
    // the very edit that orphaned the suggestion — is untouched by reject.
    expect(decided.value.content).not.toContain("@draftmesh{");
    expect(decided.value.content).toContain("The quick brown fox jumps over the lazy dog.");
    expect(decided.value.content).toContain("Something else entirely here.");
    const diskAfter = await ws.stored("plan.md");
    expect(diskAfter).toBe(decided.value.content);
    expect(parseMarkers(diskAfter).annotations.find((a) => a.id === markerId)).toBeUndefined();
  });
});

describe("patchMarker — action guard", () => {
  it("returns bad_request and makes no change when input.action is set (decide actions must go through decideSuggestion)", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const m1 = await ws.store.addMarker("plan.md", {
      type: "comment", baseVersionId: created.value.versionId,
      anchor: { quote: "prose here", spliceByteOffset: docBody.indexOf("prose here") + "prose here".length },
      payload: { text: "a comment" },
    } as any, principal);
    expect(m1.ok, `add comment failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const commitsBefore = await countCommits(ws);
    const patched = await ws.store.patchMarker("plan.md", m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" } as any, principal
    );
    expect(patched.ok).toBe(false);
    if (patched.ok) return;
    expect(patched.error.code).toBe("bad_request");

    const commitsAfter = await countCommits(ws);
    expect(commitsAfter).toBe(commitsBefore);
    const diskAfter = await ws.stored("plan.md");
    expect(parseMarkers(diskAfter).annotations.find((a) => a.id === m1.value.marker.id)).toBeDefined();
  });
});

describe("patchMarker — suggestion payload-update validation", () => {
  it("rejects a payload update that turns a valid replace suggestion into op=insert with no replacement: bad_request, bytes unchanged, no new commit", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "prose here", spliceByteOffset: docBody.indexOf("prose here") + "prose here".length },
      payload: { op: "replace", replacement: "prose there" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const diskBefore = await ws.stored("plan.md");
    const commitsBefore = await countCommits(ws);

    const patched = await ws.store.patchMarker("plan.md", m1.value.marker.id,
      { baseVersionId: m1.value.versionId, payload: { op: "insert" } } as any, principal
    );
    expect(patched.ok).toBe(false);
    if (patched.ok) return;
    expect(patched.error.code).toBe("bad_request");

    const commitsAfter = await countCommits(ws);
    expect(commitsAfter).toBe(commitsBefore);
    const diskAfter = await ws.stored("plan.md");
    expect(diskAfter).toBe(diskBefore);
  });

  it("control: patching a valid suggestion to another VALID payload still succeeds", async () => {
    const { ws } = await freshWorkspace();

    const docBody = "Some prose here.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "prose here", spliceByteOffset: docBody.indexOf("prose here") + "prose here".length },
      payload: { op: "replace", replacement: "prose there" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const patched = await ws.store.patchMarker("plan.md", m1.value.marker.id,
      { baseVersionId: m1.value.versionId, payload: { op: "replace", replacement: "prose thereabouts" } } as any, principal
    );
    expect(patched.ok, `patch failed: ${JSON.stringify(patched.ok ? "" : patched.error)}`).toBe(true);
    if (!patched.ok) return;
    expect((patched.value.marker.payload as SuggestionPayload).replacement).toBe("prose thereabouts");
  });
});

describe("patchMarker — duplicate-occurrence anchoring stays marker-proximal on a reply", () => {
  it("addReply on a suggestion anchored to the FIRST of two duplicate quote occurrences does not relocate it to the last occurrence", async () => {
    const { ws } = await freshWorkspace();

    // Two occurrences of the same anchor text; the suggestion is anchored to
    // the FIRST one.
    const docBody = "Alpha bravo one.\n\nAlpha bravo two.\n";
    const created = await ws.store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const firstOccurrenceEnd = docBody.indexOf("Alpha bravo") + "Alpha bravo".length;
    const m1 = await ws.store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "Alpha bravo", spliceByteOffset: firstOccurrenceEnd },
      payload: { op: "replace", replacement: "ALPHA BRAVO" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const patched = await ws.store.patchMarker("plan.md", m1.value.marker.id,
      { baseVersionId: m1.value.versionId, addReply: { text: "looks good" } } as any, principal
    );
    expect(patched.ok, `patch failed: ${JSON.stringify(patched.ok ? "" : patched.error)}`).toBe(true);
    if (!patched.ok) return;
    expect(patched.value.marker.orphaned).toBeFalsy();

    // The marker must still sit adjacent to the FIRST occurrence — i.e. it
    // splices in before "Alpha bravo two", not after it.
    const diskAfter = await ws.stored("plan.md");
    const secondOccurrenceIdx = diskAfter.indexOf("Alpha bravo two");
    expect(patched.value.marker.spliceByteOffset).toBeLessThan(secondOccurrenceIdx);
    expect(diskAfter.indexOf("@draftmesh{")).toBeLessThan(secondOccurrenceIdx);
  });
});

// Issue #1295 (spec table-editing-and-row-anchors D14): Accept of a cell
// suggestion rewrites its row line. A comment anchored on that whole row line
// follows the row on the same write instead of orphaning, and the content the
// decide answers with is the content on disk.
describe("decideSuggestion — accept re-anchors a row-line comment on the same row (#1295)", () => {
  const ROW = "| Boss wall at port | 2.60 mm | | **TBD** |";
  const ACCEPTED_ROW = "| Boss wall at port boss | 2.60 mm | | **TBD** |";
  const DOC = [
    "# Enclosure",
    "",
    "| Feature | Value | Owner | Status |",
    "| --- | --- | --- | --- |",
    ROW,
    "| Boss wall at lid | 2.60 mm | | **TBD** |",
    "",
    "Tail.",
    "",
  ].join("\n");

  it("moves the comment's anchor to the accepted row; disk and the returned content agree", async () => {
    const { ws } = await freshWorkspace();
    const created = await ws.store.save("enclosure.md", { content: DOC, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const comment = await ws.store.addMarker("enclosure.md", {
      type: "comment", baseVersionId: created.value.versionId,
      anchor: { quote: ROW, spliceByteOffset: DOC.indexOf(ROW) },
      payload: { text: "Compliance hold" },
    } as any, principal);
    expect(comment.ok, `add comment failed: ${JSON.stringify(comment.ok ? "" : comment.error)}`).toBe(true);
    if (!comment.ok) return;
    const commented = await ws.stored("enclosure.md");

    const suggestion = await ws.store.addMarker("enclosure.md", {
      type: "suggestion", baseVersionId: comment.value.versionId,
      anchor: { quote: "Boss wall at port", spliceByteOffset: commented.indexOf("Boss wall at port") },
      payload: { op: "replace", replacement: "Boss wall at port boss" },
    } as any, principal);
    expect(suggestion.ok, `add suggestion failed: ${JSON.stringify(suggestion.ok ? "" : suggestion.error)}`).toBe(true);
    if (!suggestion.ok) return;

    const decided = await ws.store.decideSuggestion("enclosure.md", suggestion.value.marker.id,
      { baseVersionId: suggestion.value.versionId, action: "accept" }, principal
    );
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;

    const diskAfter = await ws.stored("enclosure.md");
    expect(diskAfter).toBe(decided.value.content);
    expect(diskAfter).toContain(ACCEPTED_ROW);
    const markers = parseMarkers(diskAfter).annotations;
    expect(markers.map((m) => m.id)).toEqual([comment.value.marker.id]);
    expect(markers[0]?.anchor).toBe(ACCEPTED_ROW);
    expect(markers[0]?.author).toBe(comment.value.marker.author);

    const read = await ws.store.read("enclosure.md");
    if (!read.ok || read.value.encoding !== "text") throw new Error("read failed");
    const readMarker = read.value.markers.find((m) => m.id === comment.value.marker.id);
    expect(readMarker?.anchor).toBe(ACCEPTED_ROW);
    expect(readMarker?.orphaned).toBeUndefined();
  });
});
