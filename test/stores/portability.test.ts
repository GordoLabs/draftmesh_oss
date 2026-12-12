// Phase 3 done-when (p3-interfaces §13): a workspace exported from one store
// imports into every other store byte-identical, markers and history tip
// included. Every ordered pair of the four Docker-free stores — memory, fs
// (a tmp folder, watch off), s3 (one fake client, a random prefix each) and
// github (the fake API, a fresh repo with a README commit, workspace in
// `ws/`) — plus a chain through all four and back to memory.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import {
  assertRoundTrip,
  chainRoundTrip,
  createDockerFreeFactories,
  firstDifference,
  sha256Hex,
  type TipEntry,
} from "./portability-fixtures.js";

const stores = createDockerFreeFactories();

beforeEach(() => resetTipSnapshotCache());
afterEach(() => stores.cleanup());

describe("portability: every ordered pair of memory × fs × s3 × github round-trips byte-identical", () => {
  const pairs = stores.all.flatMap((a) => stores.all.filter((b) => b !== a).map((b) => [a, b] as const));

  it("the matrix is all 12 ordered pairs", () => {
    expect(pairs).toHaveLength(12);
  });

  for (const [source, target] of pairs) {
    it(`${source.name} → ${target.name}`, () => assertRoundTrip(source, target), 60_000);
  }
});

describe("portability: a chain ends where it started", () => {
  it("memory → fs → s3 → github → memory", () =>
    chainRoundTrip([stores.memory, stores.fs, stores.s3, stores.github, stores.memory]), 120_000);
});

describe("portability: the tip comparison names the first difference", () => {
  const entry = (path: string, text: string): TipEntry => {
    const bytes = new Uint8Array(Buffer.from(text, "utf8"));
    return [path, sha256Hex(bytes), bytes];
  };

  it("equal tips compare equal", () => {
    expect(firstDifference([entry("a.md", "x")], [entry("a.md", "x")])).toBeNull();
  });

  it("a changed byte is reported with its path and offset", () => {
    expect(firstDifference([entry("a.md", "abcd")], [entry("a.md", "abXd")])).toMatch(/"a\.md" differ at offset 2/);
  });

  it("a missing, an extra and a renamed path are each reported", () => {
    expect(firstDifference([entry("a.md", "x"), entry("b.md", "y")], [entry("a.md", "x")])).toMatch(/missing path in target: "b\.md"/);
    expect(firstDifference([entry("a.md", "x")], [entry("a.md", "x"), entry("c.md", "z")])).toMatch(/extra path in target: "c\.md"/);
    expect(firstDifference([entry("a.md", "x")], [entry("b.md", "x")])).toMatch(/path #0 differs/);
  });

  it("a truncated file is reported at the end of the shorter one", () => {
    expect(firstDifference([entry("a.md", "abcd")], [entry("a.md", "ab")])).toMatch(/offset 2 .*got 2 bytes, byte EOF/);
  });
});
