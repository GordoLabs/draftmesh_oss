/**
 * Tests for confineExisting error paths that require fs.realpath to be
 * controllable. These live in a separate file because vi.mock is hoisted to
 * module scope and therefore affects the entire test file.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reset as resetMetrics, getCount, getCounterTags } from "@draftmesh/platform/obs/metrics";

// Capture the real realpath before mocking so we can delegate to it.
const { realpath: _realRealpath } = await import("node:fs/promises");

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual };
});

import * as fsMock from "node:fs/promises";

// Import AFTER the mock is registered so the module under test picks up the mock.
const { confineExisting } = await import("@draftmesh/daemon/path-confine");

const rootDir = join(tmpdir(), "dm-confine-errors-root");

beforeEach(() => {
  resetMetrics();
  vi.restoreAllMocks();
});

describe("confineExisting error-path observability", () => {
  it("emits daemon.path_confine.error and fails closed when realpath(rootDir) throws EACCES", async () => {
    const eaccesErr = Object.assign(new Error("EACCES"), { code: "EACCES" });
    vi.spyOn(fsMock, "realpath").mockRejectedValueOnce(eaccesErr);

    const result = await confineExisting(rootDir, "any-file.md");
    expect(result).toBeNull();
    expect(getCount("daemon.path_confine.error")).toBe(1);
    expect(getCounterTags("daemon.path_confine.error")).toMatchObject({ code: "EACCES" });
    expect(getCount("daemon.path_confine.denied")).toBe(0);
  });

  it("emits daemon.path_confine.error and fails closed when a non-ENOENT error occurs during ancestor walk (ELOOP)", async () => {
    // Call sequence for confineExisting(rootDir, "ghost-dir/new-file.md"):
    //   1. realpath(rootDir)              → success (real impl)
    //   2. realpath(lexical leaf)         → ENOENT  (leaf doesn't exist)
    //   3. realpath(first ancestor dir)   → ELOOP   (hostile symlink cycle)
    const enoentErr = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const eloopErr = Object.assign(new Error("ELOOP"), { code: "ELOOP" });

    let callCount = 0;
    vi.spyOn(fsMock, "realpath").mockImplementation(async (p) => {
      callCount++;
      if (callCount === 1) return p as string; // rootDir resolves to itself (synthetic)
      if (callCount === 2) throw enoentErr;    // leaf doesn't exist
      throw eloopErr;                           // ancestor has a symlink cycle
    });

    const result = await confineExisting(rootDir, "ghost-dir/new-file.md");
    expect(result).toBeNull();
    expect(getCount("daemon.path_confine.error")).toBe(1);
    expect(getCounterTags("daemon.path_confine.error")).toMatchObject({ code: "ELOOP" });
    expect(getCount("daemon.path_confine.denied")).toBe(0);
  });

  it("emits daemon.path_confine.error and fails closed when realpath(leaf) throws ELOOP (leaf is a symlink loop)", async () => {
    // Call sequence for confineExisting(rootDir, "loop-link.md"):
    //   1. realpath(rootDir)       → success (real impl)
    //   2. realpath(lexical leaf)  → ELOOP  (leaf itself is a self-referential symlink loop)
    // The function must NOT fall through to the ancestor-walk branch; it must
    // return null and emit daemon.path_confine.error, not daemon.path_confine.denied.
    const eloopErr = Object.assign(new Error("ELOOP"), { code: "ELOOP" });

    let callCount = 0;
    vi.spyOn(fsMock, "realpath").mockImplementation(async (p) => {
      callCount++;
      if (callCount === 1) return p as string; // rootDir resolves to itself (synthetic)
      throw eloopErr;                           // leaf is a symlink loop
    });

    const result = await confineExisting(rootDir, "loop-link.md");
    expect(result).toBeNull();
    expect(getCount("daemon.path_confine.error")).toBe(1);
    expect(getCounterTags("daemon.path_confine.error")).toMatchObject({ code: "ELOOP" });
    expect(getCount("daemon.path_confine.denied")).toBe(0);
  });
});
