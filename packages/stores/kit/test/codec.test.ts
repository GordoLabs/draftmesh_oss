import { describe, expect, it } from "vitest";
import {
  decodeStoredCommit,
  decodeTreeManifest,
  encodeStoredCommit,
  encodeTreeManifest,
  isValidPath,
  requirePath,
  sha256Hex,
} from "../src/codec.js";
import type { StoredCommit, TreeManifest } from "../src/codec.js";

const SHA_A = sha256Hex(Buffer.from("A\n"));
const SHA_B = sha256Hex(Buffer.from("B\n"));
const ID = "01JZ0000000000000000000001";
const PARENT = "01JZ0000000000000000000000";

const commit = (over: Partial<StoredCommit> = {}): StoredCommit => ({
  v: 1,
  id: ID,
  parent: PARENT,
  seq: 2,
  createdAt: 1_780_000_000_123,
  author: { name: "Ada", email: "ada@example.com" },
  committer: { name: "Op", email: "op@example.com" },
  message: "edit",
  kind: "save",
  changes: [
    ["a.md", { sha256: SHA_A, bytes: 2, enc: "utf8" }],
    ["gone.md", null],
  ],
  tree: null,
  ...over,
});

/** The canonical JSON with one field replaced (keeps field order). */
const withField = (field: string, value: unknown): string => {
  const o = JSON.parse(encodeStoredCommit(commit())) as Record<string, unknown>;
  o[field] = value;
  return JSON.stringify(o);
};

describe("sha256Hex", () => {
  it("is lower-case hex sha256", () => {
    expect(sha256Hex(Buffer.from(""))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("StoredCommit codec", () => {
  it("round-trips, including a root and a null committer/kind", () => {
    const c = commit();
    expect(decodeStoredCommit(encodeStoredCommit(c))).toEqual(c);
    const root = commit({ parent: null, seq: 1, committer: null, kind: null, changes: [], tree: SHA_B });
    expect(decodeStoredCommit(encodeStoredCommit(root), ID)).toEqual(root);
  });

  it("encodes canonically: declared field order, no whitespace, whatever order the object was built in", () => {
    const golden =
      `{"v":1,"id":"${ID}","parent":"${PARENT}","seq":2,"createdAt":1780000000123,` +
      `"author":{"name":"Ada","email":"ada@example.com"},"committer":{"name":"Op","email":"op@example.com"},` +
      `"message":"edit","kind":"save","changes":[["a.md",{"sha256":"${SHA_A}","bytes":2,"enc":"utf8"}],["gone.md",null]],` +
      `"tree":null}`;
    expect(encodeStoredCommit(commit())).toBe(golden);
    const c = commit();
    const shuffled = {
      tree: c.tree,
      changes: [[c.changes[0]![0], { enc: "utf8", bytes: 2, sha256: SHA_A }], c.changes[1]],
      kind: c.kind,
      message: c.message,
      committer: { email: "op@example.com", name: "Op" },
      author: { email: "ada@example.com", name: "Ada" },
      createdAt: c.createdAt,
      seq: c.seq,
      parent: c.parent,
      id: c.id,
      v: 1,
    } as unknown as StoredCommit;
    expect(encodeStoredCommit(shuffled)).toBe(golden);
  });

  const rejects = (json: string, id = ID) =>
    expect(() => decodeStoredCommit(json, id)).toThrowError(`store: corrupt commit ${id}`);

  it("rejects unsorted changes and duplicate paths", () => {
    rejects(withField("changes", [["b.md", null], ["a.md", null]]));
    rejects(withField("changes", [["a.md", null], ["a.md", { sha256: SHA_A, bytes: 2, enc: "utf8" }]]));
  });

  it("rejects a bad sha (in a change and as the tree)", () => {
    rejects(withField("changes", [["a.md", { sha256: SHA_A.toUpperCase(), bytes: 2, enc: "utf8" }]]));
    rejects(withField("changes", [["a.md", { sha256: "abc", bytes: 2, enc: "utf8" }]]));
    rejects(withField("tree", "not-a-sha"));
  });

  it("rejects v:2, invalid paths and other shape errors", () => {
    rejects(withField("v", 2));
    rejects(withField("changes", [["../x.md", null]]));
    rejects(withField("changes", [["/abs.md", null]]));
    rejects(withField("changes", [["a//b.md", null]]));
    rejects(withField("seq", 0));
    rejects(withField("seq", 1)); // a parent with seq 1
    rejects(withField("parent", null)); // seq 2 without a parent
    rejects(withField("parent", "../../etc"));
    rejects(withField("createdAt", "yesterday"));
    rejects(withField("kind", "explode"));
    rejects(withField("message", 7));
    rejects(withField("committer", { name: "x" }));
    rejects(withField("changes", [["a.md", { sha256: SHA_A, bytes: -1, enc: "utf8" }]]));
    rejects(withField("changes", [["a.md", { sha256: SHA_A, bytes: 2, enc: "text" }]]));
    rejects(withField("extra", true));
    rejects(JSON.stringify([1, 2]));
    rejects("null");
  });

  it("rejects extra non-JSON and a mismatching id, without crashing", () => {
    rejects(`${encodeStoredCommit(commit())}garbage`);
    rejects(`${encodeStoredCommit(commit())}\n{}`);
    rejects("");
    rejects(encodeStoredCommit(commit()), "01JZ0000000000000000000009");
    expect(() => decodeStoredCommit("{")).toThrowError("store: corrupt commit ?");
    expect(() => decodeStoredCommit(withField("v", 2))).toThrowError(`store: corrupt commit ${ID}`);
  });
});

describe("TreeManifest codec", () => {
  const manifest: TreeManifest = {
    v: 1,
    entries: [
      ["docs/a.md", { sha256: SHA_A, bytes: 2, enc: "utf8" }],
      ["img.png", { sha256: SHA_B, bytes: 8, enc: "binary" }],
    ],
  };

  it("round-trips binary and utf8 entries, and checks the address", () => {
    const bytes = encodeTreeManifest(manifest);
    expect(decodeTreeManifest(bytes)).toEqual(manifest);
    expect(decodeTreeManifest(bytes, sha256Hex(bytes))).toEqual(manifest);
    expect(() => decodeTreeManifest(bytes, SHA_A)).toThrowError(`store: corrupt tree ${SHA_A}`);
    expect(decodeTreeManifest(encodeTreeManifest({ v: 1, entries: [] }))).toEqual({ v: 1, entries: [] });
  });

  it("rejects unsorted entries, a deleted entry, bad paths, v:2 and invalid UTF-8", () => {
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8");
    const bad = [
      enc({ v: 1, entries: [manifest.entries[1], manifest.entries[0]] }),
      enc({ v: 1, entries: [["a.md", null]] }),
      enc({ v: 1, entries: [["../a.md", manifest.entries[0]![1]]] }),
      enc({ v: 2, entries: [] }),
      Buffer.from([0x7b, 0xff, 0x7d]),
      Buffer.concat([encodeTreeManifest(manifest), Buffer.from("x")]),
    ];
    for (const b of bad) expect(() => decodeTreeManifest(b)).toThrowError("store: corrupt tree ?");
  });
});

describe("path validation", () => {
  it("is the memory backend's rule", () => {
    for (const ok of ["a.md", "docs/a.md", "a b/.hidden", "constructor", "__proto__"]) expect(isValidPath(ok)).toBe(true);
    for (const bad of ["", "/a.md", "a/", "a//b", "./a", "a/../b", ".."]) {
      expect(isValidPath(bad)).toBe(false);
      expect(() => requirePath(bad)).toThrowError("version store: invalid path");
    }
  });
});
