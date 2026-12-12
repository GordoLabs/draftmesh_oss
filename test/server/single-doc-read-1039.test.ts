// ---------------------------------------------------------------------------
// Issue #1039 — a single-document `read` on the cloud host is ONE blob.
//
// `BackendDocStore.read(path)` used to answer out of the process-scope tip
// snapshot. That cache is keyed by tip oid, so the first read after ANY commit
// was a miss, and a miss decrypted the whole document tree to answer for one
// document: 2.4–8.9 s in dev, on a workspace that agents and people write to
// all day. `read` now resolves the head live and reads its one blob at that
// oid (`targetTipState`, the write slice's own seam).
//
// What earns its keep below is the NEGATIVE assertion at the INNER backend:
// no `snapshot`, no `blobOids` walk, no `readBlob` — the only blob read is the
// target's own `readFile`. Spying one layer down (under the encrypting
// decorator) is what makes "decrypted exactly one blob" a fact rather than an
// inference: every decrypt the decorator does starts with one of those calls.
//
// Contract parity is checked against the pinned sweep reader, which still
// answers from the tip tree through the same `readAtTip` body — i.e. against
// exactly what `read` used to return, case by case.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileContent, VersionBackend } from "@draftmesh/engine/version/backend";
import { toFileContent } from "@draftmesh/engine/version/file-content";
import type { DocPrincipal, DocResult, DocStore, ReadResult } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { PhaseCollector, runWithRequestPhases } from "@draftmesh/platform/obs/request-phases";
import { refreshIndex } from "@draftmesh/engine/docs/semantic-index";
import type { Embedder, EmbeddingIndexStore, StoredIndex } from "@draftmesh/engine/docs/semantic-index";
import { createTestVersionBackend, seedSnapshot } from "../helpers/version-store-fixture.js";

const SEED_AUTHOR = { name: "Sync Seeder", email: "seed@example.com" };
const MAX_DOC_BYTES = 64 * 1024;

const PRINCIPAL: DocPrincipal = {
  principalId: "p-1039",
  displayName: "Single Read Tester",
  email: null,
  principalKind: "user",
};

/** A canonical marker, so the parity check covers the marker parse too. */
const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"m-1039","author":"Ada","anchor":"ship it","payload":{"text":"check this"}} -->';

/** Not losslessly UTF-8-decodable — `toFileContent` keeps it as bytes. */
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x00, 0x81]);

beforeEach(() => {
  resetTipSnapshotCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function makeHarness(workspaceId: string) {
  const created = createTestVersionBackend();
  for (const seam of ["readFile", "readBlob", "blobOids"] as const) {
    expect(created[seam], `the version-store backend implements ${seam}`).toBeDefined();
  }
  // Optional on the interface; the loop above is what makes this cast honest.
  // The version store has no decorator between the doc store and its reads
  // (sealing is the blob store's concern), so the spied layer IS the backend.
  const inner = created as VersionBackend & Required<Pick<VersionBackend, "readFile" | "readBlob" | "blobOids">>;
  const backend = inner;
  // Without readFile the store would fall back to whole-tree reads and the
  // "one blob" assertions below would prove nothing about production wiring.
  expect(backend.readFile, "the backend must expose readFile").toBeDefined();

  const tree: Record<string, FileContent> = {};
  /** Stage the accumulated tree — a device push, as far as the store can tell. */
  const stage = async (files: Record<string, FileContent>): Promise<string> => {
    Object.assign(tree, files);
    return seedSnapshot(backend, { ...tree }, { message: "seed", author: SEED_AUTHOR });
  };
  /** A fresh store over the same backend — the next request. */
  const newStore = (): DocStore =>
    createBackendDocStore({
      backend,
      maxDocumentBytes: MAX_DOC_BYTES,
      workspaceId,
      audit: { record: async () => {}, recordRollback: async () => {} },
      fallbackCommitAuthor: { name: "Single Read Tester", email: "p-1039@draftmesh.internal" },
    });
  /** Every way a blob reaches the decrypting layer, spied one level down. */
  const spyInner = () => ({
    readFile: vi.spyOn(inner, "readFile"),
    readBlob: vi.spyOn(inner, "readBlob"),
    blobOids: vi.spyOn(inner, "blobOids"),
    snapshot: vi.spyOn(inner, "snapshot"),
  });
  return { backend, inner, stage, newStore, spyInner };
}

/** A multi-document workspace: forty notes in a few folders. */
function manyDocs(): Record<string, FileContent> {
  const files: Record<string, FileContent> = {};
  for (let i = 0; i < 40; i += 1) {
    files[`notes/${i % 4}/doc-${i}.md`] = `# Doc ${i}\n\nbody ${i}\n`;
  }
  return files;
}

describe("#1039 — a cold single-document read decrypts one blob", () => {
  it("reads the target blob at the live head, never the tree — and again after another path commits", async () => {
    const h = await makeHarness("ws-1039-cold");
    const firstTip = await h.stage({ ...manyDocs(), "plan.md": `# Plan\n\n${MARKER}\nship it\n` });
    const spies = h.spyInner();

    const first = await h.newStore().read("plan.md");
    expect(first.ok).toBe(true);
    if (!first.ok || first.value.encoding !== "text") throw new Error("expected a text read");
    expect(first.value.versionId).toBe(firstTip);
    expect(first.value.content).toBe(`# Plan\n\n${MARKER}\nship it\n`);

    expect(spies.readFile).toHaveBeenCalledTimes(1);
    expect(spies.readFile.mock.calls[0]).toEqual([firstTip, "plan.md"]);
    expect(spies.readBlob).not.toHaveBeenCalled();
    expect(spies.blobOids).not.toHaveBeenCalled();
    expect(spies.snapshot).not.toHaveBeenCalled();

    // Another document moves the tip: the next read of plan.md is cold again
    // (a new oid), and is still one blob.
    const secondTip = await h.stage({ "notes/0/doc-0.md": "# Doc 0\n\nedited\n" });
    for (const spy of Object.values(spies)) spy.mockClear();

    const second = await h.newStore().read("plan.md");
    expect(second.ok && second.value.versionId).toBe(secondTip);
    expect(spies.readFile).toHaveBeenCalledTimes(1);
    expect(spies.readFile.mock.calls[0]).toEqual([secondTip, "plan.md"]);
    expect(spies.readBlob).not.toHaveBeenCalled();
    expect(spies.blobOids).not.toHaveBeenCalled();
    expect(spies.snapshot).not.toHaveBeenCalled();
  });

  it("neither fills nor consults the tip snapshot: a later sweep still builds its own tree", async () => {
    const h = await makeHarness("ws-1039-no-fill");
    await h.stage(manyDocs());
    const store = h.newStore();
    expect((await store.read("notes/1/doc-1.md")).ok).toBe(true);

    const snapshot = vi.spyOn(h.backend, "snapshot");
    const opened = await store.sweepReads!.open();
    expect(opened).not.toBeNull();
    // The read left nothing behind for this tip: the sweep paid its one tree.
    expect(snapshot).toHaveBeenCalledTimes(1);

    // And with the tree now cached, a read STILL goes to its one blob.
    const readFile = vi.spyOn(h.inner, "readFile");
    expect((await store.read("notes/2/doc-2.md")).ok).toBe(true);
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it("records the read as the bounded path-only phase, never the tree phase", async () => {
    const h = await makeHarness("ws-1039-phase");
    await h.stage(manyDocs());
    const collector = new PhaseCollector();
    const read = await runWithRequestPhases(collector, () => h.newStore().read("notes/3/doc-3.md"));
    expect(read.ok).toBe(true);
    const names = collector.records.map((r) => r.name);
    expect(names).toEqual(["docs.read_target"]);
  });
});

describe("#1039 — the read contract is unchanged", () => {
  /** The pre-#1039 answer: `readAtTip` over the tip tree, via the pinned sweep reader. */
  async function treeAnswer(store: DocStore, path: string): Promise<DocResult<ReadResult>> {
    const pinned = await store.sweepReads!.open();
    if (pinned === null) throw new Error("expected a pinned reader");
    const loaded = await pinned.load(path);
    return loaded.ok ? { ok: true, value: loaded.value.read() } : loaded;
  }

  it("answers exactly what the tree read answered, success and refusal alike", async () => {
    const h = await makeHarness("ws-1039-parity");
    await h.stage({
      ...manyDocs(),
      "plan.md": `# Plan\n\n${MARKER}\nship it\n`,
      "no-newline.md": "no trailing newline",
      "crlf.md": "line one\r\nline two\r\n",
      "unicode.md": "héllo — 漢字 🎉\n",
      "data.json": '{"a":1}\n',
      "report.docx": toFileContent(ZIP_BYTES),
      // ASCII-only bytes under a binary extension: canonicalized to a string
      // in storage, still served as the exact bytes.
      "plain.docx": "PK plain ascii",
      "big.md": `${"x".repeat(MAX_DOC_BYTES)}\n`,
      // Bytes under a text extension are not a document (issue #41).
      "mislabeled.md": toFileContent(new Uint8Array([0xff, 0xfe, 0xfd])),
      "folder.md/inside.md": "a directory where a file name might be\n",
      "img/logo.png": toFileContent(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff])),
    });
    const store = h.newStore();

    const cases: Array<[string, string]> = [
      ["plan.md", "ok"],
      ["no-newline.md", "ok"],
      ["crlf.md", "ok"],
      ["unicode.md", "ok"],
      ["data.json", "ok"],
      ["notes/2/doc-6.md", "ok"],
      ["report.docx", "ok"],
      ["plain.docx", "ok"],
      ["big.md", "payload_too_large"],
      ["mislabeled.md", "not_found"],
      ["folder.md", "not_found"],
      ["missing.md", "not_found"],
      ["notes/9/doc-0.md", "not_found"],
      // Spellings the exact-key tree lookup never matched; a tree DESCENT
      // would normalize them onto a real document if they reached it.
      ["notes//0/doc-0.md", "not_found"],
      ["/plan.md", "not_found"],
      ["./plan.md", "not_found"],
      ["notes/0/../0/doc-0.md", "not_found"],
      ["plan.md/", "not_found"],
      // Not a document format at all.
      ["img/logo.png", "not_found"],
    ];

    const pinned = await store.sweepReads!.open();
    if (pinned === null) throw new Error("expected a pinned reader");
    for (const [path, expected] of cases) {
      const got = await store.read(path);
      expect(got, path).toEqual(await treeAnswer(store, path));
      expect(got.ok ? "ok" : got.error.code, path).toBe(expected);
      // #1642: the hash the pinned reader vouches without the marker parse is
      // the full read's own, for every text format (markerless ones included).
      const loaded = await pinned.load(path);
      if (loaded.ok && loaded.value.text !== null) {
        expect(loaded.value.contentHash?.(), path).toBe(got.ok ? got.value.contentHash : undefined);
      }
    }

    // Spot-check the parity is not two wrong answers agreeing.
    const plan = await store.read("plan.md");
    if (!plan.ok || plan.value.encoding !== "text") throw new Error("expected text");
    expect(plan.value.markers.map((m) => m.id)).toEqual(["m-1039"]);
    const docx = await store.read("plain.docx");
    if (!docx.ok || docx.value.encoding !== "binary") throw new Error("expected binary");
    expect(Buffer.from(docx.value.bytes).toString("utf8")).toBe("PK plain ascii");
  });

  it("is not_found in an empty workspace without reading a blob", async () => {
    const h = await makeHarness("ws-1039-empty");
    const spies = h.spyInner();
    const got = await h.newStore().read("plan.md");
    expect(!got.ok && got.error.code).toBe("not_found");
    expect(spies.readFile).not.toHaveBeenCalled();
  });

  it("pairs the bytes with the head they were read at when a commit lands mid-read", async () => {
    const h = await makeHarness("ws-1039-torn");
    const oldTip = await h.stage({ ...manyDocs(), "plan.md": "old bytes\n" });

    // The push lands AFTER the head resolve and BEFORE the blob read — the
    // exact window a torn read would need.
    const original = h.inner.readFile.bind(h.inner);
    let newTip: string | undefined;
    vi.spyOn(h.inner, "readFile").mockImplementationOnce(async (ref, path) => {
      newTip = await h.stage({ "plan.md": "new bytes\n" });
      return original(ref, path);
    });

    const raced = await h.newStore().read("plan.md");
    if (!raced.ok || raced.value.encoding !== "text") throw new Error("expected text");
    expect(newTip).toBeDefined();
    expect(newTip).not.toBe(oldTip);
    expect(raced.value.versionId).toBe(oldTip);
    expect(raced.value.content).toBe("old bytes\n");

    const after = await h.newStore().read("plan.md");
    if (!after.ok || after.value.encoding !== "text") throw new Error("expected text");
    expect(after.value.versionId).toBe(newTip);
    expect(after.value.content).toBe("new bytes\n");
    expect(after.value.contentHash).not.toBe(raced.value.contentHash);
  });

  it("hands back a versionId the per-document write gate accepts and refuses exactly as before", async () => {
    const h = await makeHarness("ws-1039-gate");
    await h.stage(manyDocs());
    const store = h.newStore();

    const headBefore = await h.backend.head("main");
    const read = await store.read("notes/0/doc-0.md");
    if (!read.ok) throw new Error("expected a read");
    const base = read.value.versionId;
    expect(base).toBe(headBefore);
    // Reading wrote nothing: the ref has not moved.
    expect(await h.backend.head("main")).toBe(headBefore);

    // An unrelated path commits: the stale base is still admissible for this doc.
    await h.stage({ "notes/1/doc-1.md": "# Doc 1\n\nunrelated edit\n" });
    const lenient = await store.save(
      "notes/0/doc-0.md",
      { content: "# Doc 0\n\nmine\n", baseVersionId: base },
      PRINCIPAL
    );
    expect(lenient.ok).toBe(true);

    // The target itself moved under the reader's base: refused.
    const stale = await store.save(
      "notes/0/doc-0.md",
      { content: "# Doc 0\n\nclobber\n", baseVersionId: base },
      PRINCIPAL
    );
    expect(!stale.ok && stale.error.code).toBe("precondition_failed");
  });
});

describe("#1039 — the semantic index sweep keeps the cached tree", () => {
  /** Two-word vectors are plenty: this case is about reads, not ranking. */
  function toyEmbedder(): Embedder & { calls: string[][] } {
    const calls: string[][] = [];
    return {
      modelId: "toy-1039",
      calls,
      async embed(texts: string[]): Promise<Float32Array[]> {
        calls.push(texts);
        return texts.map((t) => new Float32Array([t.length, t.includes("edited") ? 1 : 0]));
      },
    };
  }

  function memoryIndexStore(): EmbeddingIndexStore {
    let saved: StoredIndex | null = null;
    return {
      async load() {
        return saved;
      },
      async save(_workspaceId: string, index: StoredIndex) {
        saved = index;
      },
    };
  }

  it("re-sweeps after a commit from the pinned tree, not one blob per document", async () => {
    const h = await makeHarness("ws-1039-semantic");
    await h.stage(manyDocs());
    const store = h.newStore();
    const index = memoryIndexStore();
    const embedder = toyEmbedder();

    const built = await refreshIndex(store, index, embedder, "ws-1039-semantic");
    expect(built.ok).toBe(true);

    // A save through the store writes the new tip's tree through (#497), the
    // state every query-led sweep after a commit starts from.
    const before = await store.read("notes/0/doc-0.md");
    if (!before.ok) throw new Error("expected a read");
    const saved = await store.save(
      "notes/0/doc-0.md",
      { content: "# Doc 0\n\nedited body\n", baseVersionId: before.value.versionId },
      PRINCIPAL
    );
    expect(saved.ok).toBe(true);

    const spies = h.spyInner();
    embedder.calls.length = 0;
    const refreshed = await refreshIndex(store, index, embedder, "ws-1039-semantic");
    expect(refreshed.ok).toBe(true);

    // Every document came out of the cached tree: no blob read, no decrypt.
    expect(spies.readFile).not.toHaveBeenCalled();
    expect(spies.readBlob).not.toHaveBeenCalled();
    expect(spies.snapshot).not.toHaveBeenCalled();
    // And the sweep still saw the edit: only the changed document re-embedded.
    expect(embedder.calls.flat().some((text) => text.includes("edited body"))).toBe(true);
    expect(embedder.calls.flat().some((text) => /Doc [1-9]/.test(text))).toBe(false);
  });
});
