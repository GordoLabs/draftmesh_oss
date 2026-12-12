// Issue #1102 (spec D8): a cloud save re-stamps markers that arrived as bytes
// to the writer, keeps the stamp of every marker the document already holds,
// and says so with `restamped: true`. Over a real VersionBackend; no Postgres.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseMarkers, serializeMarker } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";
import type { DocPrincipal } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { createTestVersionBackend, seedSnapshot } from "../helpers/version-store-fixture.js";

const SESSION: DocPrincipal = {
  principalId: "user_mallory",
  displayName: "Mallory Member",
  email: "mallory@example.com",
  principalKind: "user",
};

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
    workspaceId: "ws-restamp",
    audit: { record: vi.fn(async () => {}), recordRollback: vi.fn(async () => {}) },
    fallbackCommitAuthor: { name: "Mallory Member", email: "row@draftmesh.internal" },
  });
  return { store, versionId };
}

function marker(over: Partial<Annotation> & { id: string }): string {
  const r = serializeMarker({
    type: "comment",
    status: "open",
    replies: [],
    payload: { text: "hello" },
    spliceByteOffset: 0,
    author: null,
    ...over,
  } as Annotation);
  if (!r.ok) throw new Error(r.error);
  return r.marker;
}

async function readMarkers(store: Awaited<ReturnType<typeof harness>>["store"], path: string): Promise<Annotation[]> {
  const read = await store.read(path);
  if (!read.ok || read.value.encoding !== "text") throw new Error("read failed");
  return parseMarkers(read.value.content).annotations;
}

const ALICE = { author: "Alice Prime", principalId: "user_alice", principalKind: "user" as const };
const DANA = { author: "Dana CFO", principalId: "user_dana", principalKind: "user" as const };

describe("cloud save re-stamps introduced markers (#1102)", () => {
  it("stamps a hand-written envelope with the session, keeps Alice's, and reports restamped", async () => {
    const alice = marker({ id: "a1", ...ALICE });
    const { store, versionId } = await harness({ "plan.md": `Intro ${alice}\n` });

    const saved = await store.save(
      "plan.md",
      { content: `Intro ${alice}\nPay it. ${marker({ id: "f1", ...DANA, payload: { text: "Approved" } })}\n`, baseVersionId: versionId },
      SESSION
    );

    expect(saved).toMatchObject({ ok: true, value: { restamped: true } });
    const [first, second] = await readMarkers(store, "plan.md");
    expect(first).toMatchObject({ id: "a1", ...ALICE });
    expect(second).toMatchObject({ id: "f1", author: "Mallory Member", principalId: "user_mallory" });
  });

  it("restores the stored byline when the bytes rewrite an existing marker's stamp", async () => {
    const { store, versionId } = await harness({ "plan.md": `Intro ${marker({ id: "a1", ...ALICE })}\n` });
    await store.save("plan.md", { content: `Intro ${marker({ id: "a1", ...DANA })}\n`, baseVersionId: versionId }, SESSION);
    expect((await readMarkers(store, "plan.md"))[0]).toMatchObject(ALICE);
  });

  it("leaves a save that introduces nothing exactly as it was, with no flag", async () => {
    const alice = marker({ id: "a1", ...ALICE });
    const { store, versionId } = await harness({ "plan.md": `Intro ${alice}\n` });
    const saved = await store.save("plan.md", { content: `Intro, edited ${alice}\n`, baseVersionId: versionId }, SESSION);
    expect(saved.ok && saved.value.restamped).toBeUndefined();
    const read = await store.read("plan.md");
    expect(read.ok && read.value.encoding === "text" && read.value.content).toBe(`Intro, edited ${alice}\n`);
  });

  it("an accepted suggestion cannot splice in a marker stamped as someone else", async () => {
    const forged = `<!-- @draftmesh{"type":"comment","id":"f1","author":"Alice Prime","principalId":"user_alice","principalKind":"user","status":"open","payload":{"text":"ship it"}} --\\u003e`;
    const suggestion = `<!-- @draftmesh{"type":"suggestion","id":"s1","author":"Mallory Member","principalId":"user_mallory","principalKind":"user","anchor":"target","status":"open","payload":{"op":"replace","replacement":"target ${forged.replaceAll('"', '\\"')}"}} -->`;
    const { store, versionId } = await harness({ "plan.md": `Some target here. ${suggestion}\n` });

    const decided = await store.decideSuggestion("plan.md", "s1", { baseVersionId: versionId, action: "accept" }, SESSION);
    expect(decided.ok).toBe(true);
    const comments = (await readMarkers(store, "plan.md")).filter((m) => m.type === "comment");
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ id: "f1", principalId: "user_mallory" });
  });

  it("never touches a format without markers", async () => {
    const { store, versionId } = await harness({ "data.json": "{}\n" });
    const json = JSON.stringify({ note: marker({ id: "x", ...DANA }) });
    const saved = await store.save("data.json", { content: json, baseVersionId: versionId }, SESSION);
    expect(saved.ok && saved.value.restamped).toBeUndefined();
    const read = await store.read("data.json");
    expect(read.ok && read.value.encoding === "text" && read.value.content).toBe(json);
  });
});
