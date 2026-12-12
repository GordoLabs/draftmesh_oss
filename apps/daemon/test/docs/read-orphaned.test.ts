/**
 * The store's read stamps `orphaned: true` (response-only, never serialized) on
 * suggestion annotations whose anchor no longer exact-resolves against the
 * just-read content. This mirrors decideSuggestion's accept gate so the
 * client's Accept-button gating (which reads this field) stays disabled after
 * a reload — without this, Accept re-enables after reload and the click just
 * 409s as suggestion_orphaned instead of staying disabled with a reason.
 *
 * Runs against the hosted store (#1407 Wave D): the workspace's
 * BackendDocStore on the hosted test host.
 */
import { describe, it, expect, afterEach } from "vitest";
import { serializeMarker, spliceMarker } from "@draftmesh/contracts";
import type { Annotation, SuggestionPayload } from "@draftmesh/contracts";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import {
  startHostedTestHost,
  type HostedClient,
  type HostedTestHost,
} from "../../../../test/daemon/hosted-helpers.js";

const daemons: HostedTestHost[] = [];
afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.close().catch(() => {});
});

interface Workspace {
  store: DocStore;
  wsId: string;
  client: HostedClient;
  /** The stored bytes at `relPath` (markers included). */
  stored: (relPath: string) => Promise<string>;
  /** Commit raw bytes, as a device push would land them — no store validation. */
  seed: (relPath: string, content: string) => Promise<{ versionId: string }>;
}

async function freshWorkspace(): Promise<Workspace> {
  const host = await startHostedTestHost();
  daemons.push(host);
  const wsId = await host.createWorkspace();
  return {
    store: host.docStore(wsId),
    wsId,
    client: host.client,
    stored: async (relPath) => (await host.readDoc(wsId, relPath)) ?? "",
    seed: (relPath, content) => host.seedDoc(wsId, relPath, content),
  };
}
const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };

/**
 * Splice a hand-built suggestion marker directly into `content` — bypassing
 * addMarker's stricter HTTP-add-path validation entirely — to simulate a
 * marker that reached the store some other way (hand-authored, an agent writing
 * the file directly, or written before stricter validation existed). Returns
 * the new content and the marker's id.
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

describe("store read — orphaned stamping on suggestion annotations", () => {
  it("reports orphaned:true for a suggestion whose anchored quote was edited away", async () => {
    const { store, stored } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const m1 = await store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "Second paragraph", spliceByteOffset: docBody.indexOf("Second paragraph") + "Second paragraph".length },
      payload: { op: "replace", replacement: "Edited paragraph" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    // Edit away the anchored prose directly (bypassing the marker APIs) —
    // the marker's own serialized anchor field is untouched.
    const contentAfterAdd = await stored("plan.md");
    const editedContent = contentAfterAdd.replace("Second paragraph here.", "Something else entirely here.");
    const edited = await store.save("plan.md", { content: editedContent, baseVersionId: m1.value.versionId }, principal);
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;

    const read = await store.read("plan.md");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    if (read.value.encoding !== "text") throw new Error("expected a text read");

    const marker = read.value.markers.find((a) => a.id === m1.value.marker.id);
    expect(marker).toBeDefined();
    expect(marker!.orphaned).toBe(true);
  });

  it("reports a healthy suggestion without orphaned (falsy) when its anchor still resolves", async () => {
    const { store } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph here.\n";
    const created = await store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const m1 = await store.addMarker("plan.md", {
      type: "suggestion", baseVersionId: created.value.versionId,
      anchor: { quote: "quick brown fox", spliceByteOffset: docBody.indexOf("fox") + 3 },
      payload: { op: "replace", replacement: "swift red fox" },
    } as any, principal);
    expect(m1.ok, `add suggestion failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const read = await store.read("plan.md");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    if (read.value.encoding !== "text") throw new Error("expected a text read");

    const marker = read.value.markers.find((a) => a.id === m1.value.marker.id);
    expect(marker).toBeDefined();
    expect(marker!.orphaned).toBeFalsy();
    expect(marker!.payloadInvalid).toBeFalsy();
    expect((marker!.payload as SuggestionPayload).op).toBe("replace");
  });

  it("leaves a comment whose anchor still resolves unstamped", async () => {
    const { store } = await freshWorkspace();

    const docBody = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n";
    const created = await store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const m1 = await store.addMarker("plan.md", {
      type: "comment", baseVersionId: created.value.versionId,
      anchor: { quote: "quick brown fox", spliceByteOffset: docBody.indexOf("fox") + 3 },
      payload: { text: "a comment" },
    } as any, principal);
    expect(m1.ok, `add comment failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    // No further edits: the quote is still in the prose, so the comment is
    // live. (Since issue #453 a comment whose quote IS gone is stamped — see
    // the describe block below.)
    const read = await store.read("plan.md");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    if (read.value.encoding !== "text") throw new Error("expected a text read");

    const marker = read.value.markers.find((a) => a.id === m1.value.marker.id);
    expect(marker).toBeDefined();
    expect(marker!.orphaned).toBeFalsy();
  });
});

describe("issue #453 — a save that deletes an open marker's anchored text", () => {
  const harness = freshWorkspace;

  const DOC = "# Plan\n\nOn pricing I have not decided yet.\n\nSee the budget line below.\n";

  it("PUT reports orphanedMarkers and the next read stamps the question orphaned", async () => {
    const { store, stored, wsId, client } = await harness();
    const created = await store.save("plan.md", { content: DOC, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    const q = await store.addMarker("plan.md", {
      type: "question", baseVersionId: created.value.versionId,
      anchor: { quote: "I have not decided", spliceByteOffset: DOC.indexOf("I have not decided") },
      payload: { prompt: "When will you decide?" },
    } as any, principal);
    expect(q.ok, `add question failed: ${JSON.stringify(q.ok ? "" : q.error)}`).toBe(true);
    if (!q.ok) return;
    const c = await store.addMarker("plan.md", {
      type: "comment", baseVersionId: q.value.versionId,
      anchor: { quote: "the budget line", spliceByteOffset: DOC.indexOf("the budget line") },
      payload: { text: "Source?" },
    } as any, principal);
    expect(c.ok).toBe(true);
    if (!c.ok) return;

    const url = `/v1/workspaces/${wsId}/docs/plan.md`;
    const withMarkers = await stored("plan.md");

    // A clean save (the anchored phrase survives) keeps the response unchanged.
    const clean = await client("PUT", url, {
      content: withMarkers.replace("On pricing", "About pricing,"),
      baseVersionId: c.value.versionId,
    });
    expect(clean.status).toBe(200);
    const cleanBody = (await clean.json()) as Record<string, unknown>;
    expect(cleanBody).not.toHaveProperty("orphanedMarkers");

    // The agent's rewrite deletes the question's anchored phrase.
    const rewritten = withMarkers
      .replace("On pricing", "About pricing,")
      .replace("I have not decided yet.", "Pricing is settled at $10.");
    const put = await client("PUT", url, { content: rewritten, baseVersionId: cleanBody["versionId"] });
    expect(put.status).toBe(200);
    const saved = (await put.json()) as Record<string, unknown>;
    expect(saved["orphanedMarkers"]).toEqual([
      { markerId: q.value.marker.id, type: "question", quote: "I have not decided" },
    ]);

    const read = await client("GET", url);
    expect(read.status).toBe(200);
    const body = (await read.json()) as { markers: Annotation[]; degradedCount: number };
    expect(body.markers.find((m) => m.id === q.value.marker.id)?.orphaned).toBe(true);
    expect(body.markers.find((m) => m.id === c.value.marker.id)?.orphaned).toBeUndefined();
    // degradedCount still means "marker spans that failed to parse"; the
    // question parsed fine and carries its staleness as `orphaned`.
    expect(body.degradedCount).toBe(0);
  });

  it("does not stamp a RESOLVED comment whose quote is gone", async () => {
    const { store, seed } = await harness();
    const resolved: Annotation = {
      type: "comment", id: "c-done", author: null, status: "resolved", replies: [],
      payload: { text: "done" }, spliceByteOffset: 0, anchor: "words that are long gone",
    };
    const ser = serializeMarker(resolved);
    if (!ser.ok) throw new Error(ser.error);
    // Landed as a device push would, so the bytes are exactly what was written.
    await seed("plan.md", `${DOC}\n${ser.marker}\n`);
    const read = await store.read("plan.md");
    if (!read.ok || read.value.encoding !== "text") throw new Error("expected a text read");
    expect(read.value.markers.find((m) => m.id === "c-done")?.orphaned).toBeUndefined();
  });
});

describe("store read — payloadInvalid stamping on suggestion annotations", () => {
  it("reports payloadInvalid:true for a healthy-anchor suggestion with a malformed op=replace payload (no replacement)", async () => {
    const { store, stored, seed } = await freshWorkspace();

    const docBody = "Some prose here.\n";
    const created = await store.save("plan.md", { content: docBody, baseVersionId: "" }, principal);
    if (!created.ok) throw new Error("seed failed");

    // op:"replace" with NO "replacement" key — parses fine at the file layer
    // (replacement is optional there) but fails suggestionReplacementIsValid.
    // Landed as a device push would: the store's add path would refuse it.
    const { content: withMarker, markerId } = spliceRawSuggestionMarker(docBody, "prose here", { op: "replace" });
    await seed("plan.md", withMarker);

    const read = await store.read("plan.md");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    if (read.value.encoding !== "text") throw new Error("expected a text read");

    const marker = read.value.markers.find((a) => a.id === markerId);
    expect(marker).toBeDefined();
    expect(marker!.payloadInvalid).toBe(true);
    // The anchor itself still resolves cleanly — orphaned must stay falsy.
    expect(marker!.orphaned).toBeFalsy();

    // Confirm the marker's own stored bytes are untouched by the read.
    const diskAfter = await stored("plan.md");
    expect(diskAfter).toBe(withMarker);
  });
});
