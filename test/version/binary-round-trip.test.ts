import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import type { FileContent, VersionBackend } from "@draftmesh/engine/version/backend";
import { toFileContent, contentEquals } from "@draftmesh/engine/version/file-content";
import { MemoryBlobStore } from "@draftmesh/engine/store/blob-store";
import type { BlobKey } from "@draftmesh/engine/store/envelope";
import { createSealedBlobStore } from "@draftmesh/server/store/sealed-blob-store";
import type { KeySource } from "@draftmesh/server/store/sealed-blob-store";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";

// ---------------------------------------------------------------------------
// Issue #41 — binary content must round-trip byte-identically through every
// VersionBackend content path. The old contract decoded every blob as UTF-8,
// turning each invalid byte into U+FFFD: a PNG, a sqlite db, any non-UTF-8
// file came back from snapshot() mangled and grew on every round trip.
//
// #1407 wave E: run against the git-free version store (the in-memory
// backend that passes the same contract as the Postgres one). Encryption at
// rest is the sealed blob store's job now, so the envelope case seals the
// bytes directly through it.
// ---------------------------------------------------------------------------

const AUTHOR = { name: "Alice", email: "alice@draftmesh.test" };

// PNG magic + IHDR-ish tail: 0x89 is invalid UTF-8 lead byte.
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0xff, 0xfe, 0x00, 0x80,
]);

// SQLite shape from the issue: pure-ASCII header (survives UTF-8 decoding),
// first invalid byte later in the file — the offset-98 pattern.
const SQLITE_BYTES = Buffer.concat([
  Buffer.from("SQLite format 3\0"),
  Buffer.alloc(82, 0x20),
  Buffer.from([0xc3, 0x28, 0xa0, 0xa1, 0xf0, 0x28, 0x8c, 0x28, 0x00, 0xff]),
]);

const TEXT = "# hello\n\nplain text stays a string\n";

type Made = { backend: VersionBackend };

async function makeVersionStore(): Promise<Made> {
  return { backend: createTestVersionBackend() };
}

function asBytes(value: FileContent | undefined): Buffer {
  expect(value).toBeDefined();
  expect(typeof value).not.toBe("string");
  return Buffer.from(value as Uint8Array);
}

describe.each([
  ["version store", makeVersionStore],
] as const)("issue #41 binary round-trip — %s adapter", (_name, make) => {
  it("commit -> snapshot returns binary files byte-identical and text as strings", async () => {
    const { backend } = await make();

    await backend.commit({
      files: { "img.png": PNG_BYTES, "state.db": SQLITE_BYTES, "doc.md": TEXT },
      message: "binary + text",
      author: AUTHOR,
      ref: "main",
    });

    const snap = await backend.snapshot("main");
    expect(asBytes(snap["img.png"]).equals(PNG_BYTES)).toBe(true);
    expect(asBytes(snap["state.db"]).equals(SQLITE_BYTES)).toBe(true);
    expect(snap["doc.md"]).toBe(TEXT);
  });

  it("save version, edit, restore earlier version: bytes identical to the original (the issue's acceptance test)", async () => {
    const { backend } = await make();

    const v1 = await backend.commit({
      files: { "img.png": PNG_BYTES, "state.db": SQLITE_BYTES },
      message: "v1",
      author: AUTHOR,
      ref: "main",
    });
    await backend.commit({
      files: { "state.db": Buffer.concat([SQLITE_BYTES, Buffer.from([0x01, 0xfe])]) },
      message: "v2 edit",
      author: AUTHOR,
      ref: "main",
    });

    // Restore = rollback-as-new-version: materialize v1's content forward.
    const v1Snap = await backend.snapshot(v1);
    await backend.commit({
      files: v1Snap,
      message: "restore v1",
      author: AUTHOR,
      ref: "main",
    });

    const restored = await backend.snapshot("main");
    expect(asBytes(restored["img.png"]).equals(PNG_BYTES)).toBe(true);
    expect(asBytes(restored["state.db"]).equals(SQLITE_BYTES)).toBe(true);
  });

  it("repeated snapshot -> commit round-trips are stable: no growth, no drift", async () => {
    const { backend } = await make();

    await backend.commit({
      files: { "state.db": SQLITE_BYTES },
      message: "seed",
      author: AUTHOR,
      ref: "main",
    });

    // The corruption in the issue GREW the file on every round trip
    // (94,208 -> 94,680 -> 107,008) because U+FFFD is 3 bytes replacing 1.
    for (let i = 0; i < 3; i++) {
      const snap = await backend.snapshot("main");
      await backend.commit({ files: snap, message: `round ${i}`, author: AUTHOR, ref: "main" });
    }
    const final = await backend.snapshot("main");
    const bytes = asBytes(final["state.db"]);
    expect(bytes.length).toBe(SQLITE_BYTES.length);
    expect(bytes.equals(SQLITE_BYTES)).toBe(true);
  });

  it("stageBlob -> commit({ staged }) -> snapshot preserves binary bytes (the staged write path)", async () => {
    const { backend } = await make();
    expect(backend.stageBlob).toBeDefined();

    const img = await backend.stageBlob!(PNG_BYTES);
    const doc = await backend.stageBlob!(TEXT);
    expect(img.encoding).toBe("binary");
    expect(doc.encoding).toBe("text");
    await backend.commit({
      files: {},
      staged: { "nested/img.png": img, "doc.md": doc },
      message: "staged",
      author: AUTHOR,
    });

    const snap = await backend.snapshot("main");
    expect(asBytes(snap["nested/img.png"]).equals(PNG_BYTES)).toBe(true);
    expect(snap["doc.md"]).toBe(TEXT);
  });
});

describe("issue #41 — the sealed blob store passes binary content through its envelope", () => {
  /** One fixed DEK for every tenant: enough to seal and open. */
  function oneKey(): KeySource {
    const key: BlobKey = { dekId: ulid(), dek: Buffer.alloc(32, 7) };
    return {
      activeKey: async () => key,
      keyById: async (_tenantId, dekId) => {
        if (dekId !== key.dekId) throw new Error(`unknown dek ${dekId}`);
        return key;
      },
    };
  }

  it("write -> read round-trips binary and text byte-identically through sealing", async () => {
    const mem = new MemoryBlobStore();
    // No plaintext cache: every read opens the stored envelope.
    const sealed = createSealedBlobStore({ blobs: mem, keys: oneKey(), cache: { maxTotalBytes: 0 } });
    const tenantId = ulid();
    const inputs: [string, Buffer][] = [
      ["img.png", PNG_BYTES],
      ["state.db", SQLITE_BYTES],
      ["doc.md", Buffer.from(TEXT, "utf8")],
    ];
    const addresses = new Map<string, string>();
    for (const [name, bytes] of inputs) addresses.set(name, (await sealed.write(tenantId, bytes)).sha256);

    const back = async (name: string): Promise<FileContent> =>
      toFileContent(await sealed.read(tenantId, addresses.get(name)!));
    expect(asBytes(await back("img.png")).equals(PNG_BYTES)).toBe(true);
    expect(asBytes(await back("state.db")).equals(SQLITE_BYTES)).toBe(true);
    expect(await back("doc.md")).toBe(TEXT);

    // At rest the object store holds only sealed envelopes, binary included.
    const keys = mem.keys();
    expect(keys).toHaveLength(inputs.length);
    for (const key of keys) {
      const raw = (await mem.get(key))!;
      expect(raw.subarray(0, 4).toString("ascii")).toBe("DMB1");
      for (const [, bytes] of inputs) expect(raw.includes(bytes)).toBe(false);
    }
  });
});

describe("toFileContent / contentEquals invariants", () => {
  it("is canonical: equal bytes always yield the same representation", () => {
    expect(typeof toFileContent(Buffer.from(TEXT, "utf8"))).toBe("string");
    expect(typeof toFileContent(PNG_BYTES)).not.toBe("string");
    // U+FFFD round-trips losslessly, so already-corrupted content stays a
    // string — it is not mistaken for binary.
    const replaced = Buffer.from("a�b", "utf8");
    expect(typeof toFileContent(replaced)).toBe("string");
  });

  it("contentEquals compares by bytes across representations", () => {
    expect(contentEquals(TEXT, Buffer.from(TEXT, "utf8"))).toBe(true);
    expect(contentEquals(PNG_BYTES, Buffer.from(PNG_BYTES))).toBe(true);
    expect(contentEquals(PNG_BYTES, SQLITE_BYTES)).toBe(false);
    expect(contentEquals(undefined, undefined)).toBe(true);
    expect(contentEquals(TEXT, undefined)).toBe(false);
  });
});
