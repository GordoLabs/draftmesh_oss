// Issue #1295 (spec table-editing-and-row-anchors D14): a cloud save that
// rewrites one cell of a table row moves an open comment anchored on that
// whole row line to the new line on the same write, answers
// `reanchoredMarkers`, and keeps the moved marker's stored stamp (the #1102
// restamp runs first). A cloud Accept of a cell suggestion on that row keeps
// the moved anchor through its restamp (#1067: anchor changes pass for a
// stored id). Over a real VersionBackend; no Postgres.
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

const ALICE = { author: "Alice Prime", principalId: "user_alice", principalKind: "user" as const };
const DANA = { author: "Dana CFO", principalId: "user_dana", principalKind: "user" as const };

const HEADER = "| Feature | Value | Owner | Status |";
const DELIM = "| --- | --- | --- | --- |";
const ROW1 = "| Boss wall at port | 2.60 mm | | **TBD** |";
const ROW2 = "| Boss wall at lid | 2.60 mm | | **TBD** |";
const ROW1_EDITED = "| Boss wall at port | 2.68 mm | | **TBD** |";
const ACCEPTED_ROW = "| Boss wall at port boss | 2.60 mm | | **TBD** |";
const PATH = "enclosure.md";

function doc(rows: readonly string[], markers: readonly string[] = [], eol = "\n"): string {
  return ["# Enclosure", "", ...rows, ...markers, "", "Tail."].join(eol) + eol;
}

function marker(over: Partial<Annotation> & { id: string }): string {
  const r = serializeMarker({
    type: "comment",
    status: "open",
    replies: [],
    payload: { text: "Compliance hold" },
    spliceByteOffset: 0,
    author: null,
    ...over,
  } as Annotation);
  if (!r.ok) throw new Error(r.error);
  return r.marker;
}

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
    workspaceId: "ws-reanchor",
    audit: { record: vi.fn(async () => {}), recordRollback: vi.fn(async () => {}) },
    fallbackCommitAuthor: { name: "Mallory Member", email: "row@draftmesh.internal" },
  });
  return { store, versionId };
}

type Store = Awaited<ReturnType<typeof harness>>["store"];

async function readDoc(store: Store): Promise<{ content: string; markers: Annotation[] }> {
  const read = await store.read(PATH);
  if (!read.ok || read.value.encoding !== "text") throw new Error("read failed");
  return { content: read.value.content, markers: read.value.markers };
}

describe("cloud save re-anchors a row-line comment (#1295)", () => {
  it("moves the anchor to the edited row, answers reanchoredMarkers, and the read is not orphaned", async () => {
    const hold = marker({ id: "c-hold", anchor: ROW1, ...ALICE });
    const { store, versionId } = await harness({ [PATH]: doc([HEADER, DELIM, ROW1, ROW2], [hold]) });

    const saved = await store.save(PATH, { content: doc([HEADER, DELIM, ROW1_EDITED, ROW2], [hold]), baseVersionId: versionId }, SESSION);

    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.value.reanchoredMarkers).toEqual([{ markerId: "c-hold", type: "comment", from: ROW1, to: ROW1_EDITED }]);
    // Nothing was introduced, so nothing was re-stamped.
    expect(saved.value.restamped).toBeUndefined();
    const { content, markers } = await readDoc(store);
    expect(content).toBe(doc([HEADER, DELIM, ROW1_EDITED, ROW2], [marker({ id: "c-hold", anchor: ROW1_EDITED, ...ALICE })]));
    const read = markers.find((m) => m.id === "c-hold");
    expect(read?.anchor).toBe(ROW1_EDITED);
    expect(read?.orphaned).toBeUndefined();
    expect(read).toMatchObject(ALICE);
  });

  it("keeps the moved marker's stored stamp when the bytes rewrite it", async () => {
    const { store, versionId } = await harness({
      [PATH]: doc([HEADER, DELIM, ROW1, ROW2], [marker({ id: "c-hold", anchor: ROW1, ...ALICE })]),
    });

    const forged = marker({ id: "c-hold", anchor: ROW1, ...DANA });
    const saved = await store.save(PATH, { content: doc([HEADER, DELIM, ROW1_EDITED, ROW2], [forged]), baseVersionId: versionId }, SESSION);

    expect(saved).toMatchObject({ ok: true, value: { restamped: true } });
    expect(saved.ok && saved.value.reanchoredMarkers?.map((m) => m.markerId)).toEqual(["c-hold"]);
    const read = (await readDoc(store)).markers.find((m) => m.id === "c-hold");
    expect(read).toMatchObject({ ...ALICE, anchor: ROW1_EDITED });
    expect(read?.orphaned).toBeUndefined();
  });

  it("re-anchors over CRLF line endings", async () => {
    const hold = marker({ id: "c-hold", anchor: ROW1, ...ALICE });
    const { store, versionId } = await harness({ [PATH]: doc([HEADER, DELIM, ROW1, ROW2], [hold], "\r\n") });

    const saved = await store.save(
      PATH,
      { content: doc([HEADER, DELIM, ROW1_EDITED, ROW2], [hold], "\r\n"), baseVersionId: versionId },
      SESSION
    );

    expect(saved.ok && saved.value.reanchoredMarkers?.map((m) => m.to)).toEqual([ROW1_EDITED]);
    expect((await readDoc(store)).content).toBe(
      doc([HEADER, DELIM, ROW1_EDITED, ROW2], [marker({ id: "c-hold", anchor: ROW1_EDITED, ...ALICE })], "\r\n")
    );
  });

  it("leaves a save that deletes the row exactly as sent, and the comment orphaned", async () => {
    const hold = marker({ id: "c-hold", anchor: ROW1, ...ALICE });
    const { store, versionId } = await harness({ [PATH]: doc([HEADER, DELIM, ROW1, ROW2], [hold]) });

    const sent = doc([HEADER, DELIM, ROW2], [hold]);
    const saved = await store.save(PATH, { content: sent, baseVersionId: versionId }, SESSION);

    expect(saved.ok && saved.value.reanchoredMarkers).toBeUndefined();
    const { content, markers } = await readDoc(store);
    expect(content).toBe(sent);
    expect(markers.find((m) => m.id === "c-hold")?.orphaned).toBe(true);
  });

  it("a stale base still refuses the save and commits no moved bytes", async () => {
    const hold = marker({ id: "c-hold", anchor: ROW1, ...ALICE });
    const seeded = doc([HEADER, DELIM, ROW1, ROW2], [hold]);
    const { store, versionId } = await harness({ [PATH]: seeded });
    const first = await store.save(PATH, { content: seeded.replace("Tail.", "Tail, edited."), baseVersionId: versionId }, SESSION);
    expect(first.ok).toBe(true);

    const stale = await store.save(PATH, { content: doc([HEADER, DELIM, ROW1_EDITED, ROW2], [hold]), baseVersionId: versionId }, SESSION);

    expect(stale).toMatchObject({ ok: false, error: { code: "precondition_failed" } });
    expect((await readDoc(store)).markers.find((m) => m.id === "c-hold")?.anchor).toBe(ROW1);
  });
});

describe("cloud Accept of a cell suggestion keeps the moved anchor through the restamp (#1295)", () => {
  it("the row-line comment follows the accepted row with its stored stamp, and the returned content is what is stored", async () => {
    const hold = marker({ id: "c-hold", anchor: ROW1, ...ALICE });
    const { store, versionId } = await harness({ [PATH]: doc([HEADER, DELIM, ROW1, ROW2], [hold]) });
    const seeded = (await readDoc(store)).content;

    const added = await store.addMarker(
      PATH,
      {
        type: "suggestion",
        baseVersionId: versionId,
        anchor: { quote: "Boss wall at port", spliceByteOffset: seeded.indexOf("Boss wall at port") },
        payload: { op: "replace", replacement: "Boss wall at port boss" },
      },
      SESSION
    );
    if (!added.ok) throw new Error(`add suggestion failed: ${JSON.stringify(added.error)}`);

    const decided = await store.decideSuggestion(
      PATH,
      added.value.marker.id,
      { baseVersionId: added.value.versionId, action: "accept" },
      SESSION
    );
    if (!decided.ok) throw new Error(`accept failed: ${JSON.stringify(decided.error)}`);

    const { content, markers } = await readDoc(store);
    expect(decided.value.content).toBe(content);
    expect(content).toContain(ACCEPTED_ROW);
    expect(markers.map((m) => m.id)).toEqual(["c-hold"]);
    expect(markers[0]).toMatchObject({ ...ALICE, anchor: ACCEPTED_ROW });
    expect(markers[0]?.orphaned).toBeUndefined();
    expect(parseMarkers(content).annotations[0]?.anchor).toBe(ACCEPTED_ROW);
  });
});
