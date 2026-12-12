import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confineToRoot, confineExisting } from "@draftmesh/daemon/path-confine";
import { getCount, reset as resetMetrics } from "@draftmesh/platform/obs/metrics";

let rootDir: string;
let siblingDir: string;

beforeAll(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "dm-confine-root-"));
  siblingDir = await mkdtemp(join(tmpdir(), "dm-confine-sibling-"));
});

afterAll(async () => {
  await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(siblingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  resetMetrics();
});

describe("confineToRoot", () => {
  it("resolves a normal nested path under root", () => {
    const result = confineToRoot(rootDir, "sub/doc.md");
    expect(result).toBe(join(rootDir, "sub/doc.md"));
  });

  it("resolves a shallow relative path under root", () => {
    const result = confineToRoot(rootDir, "doc.md");
    expect(result).toBe(join(rootDir, "doc.md"));
  });

  it("rejects ../ traversal", () => {
    expect(confineToRoot(rootDir, "../escape.md")).toBeNull();
  });

  it("rejects nested ../ traversal", () => {
    expect(confineToRoot(rootDir, "sub/../../escape.md")).toBeNull();
  });

  it("rejects absolute paths", () => {
    expect(confineToRoot(rootDir, "/etc/passwd")).toBeNull();
  });

  it("rejects empty string", () => {
    expect(confineToRoot(rootDir, "")).toBeNull();
  });

  it("rejects paths with NUL bytes", () => {
    expect(confineToRoot(rootDir, "sub\0/doc.md")).toBeNull();
  });

  it("rejects a lone dot segment", () => {
    expect(confineToRoot(rootDir, "./doc.md")).toBeNull();
  });

  it("rejects a lone double-dot", () => {
    expect(confineToRoot(rootDir, "..")).toBeNull();
  });
});

describe("confineExisting", () => {
  it("allows a non-existent new path under root (lexical pass)", async () => {
    const result = await confineExisting(rootDir, "new-file.md");
    expect(result).toBe(join(rootDir, "new-file.md"));
  });

  it("rejects ../ traversal", async () => {
    expect(await confineExisting(rootDir, "../escape.md")).toBeNull();
  });

  it("rejects absolute paths", async () => {
    expect(await confineExisting(rootDir, "/etc/passwd")).toBeNull();
  });

  it("rejects empty string", async () => {
    expect(await confineExisting(rootDir, "")).toBeNull();
  });

  it("rejects a symlink whose target escapes the root", async () => {
    // Create a symlink inside rootDir that points to siblingDir (/etc equivalent)
    const linkPath = join(rootDir, "escape-link");
    try {
      await symlink(siblingDir, linkPath);
    } catch {
      // If symlink creation fails (e.g. permissions), skip this assertion
      return;
    }
    const result = await confineExisting(rootDir, "escape-link");
    expect(result).toBeNull();
  });

  it("rejects a new file under a symlinked intermediate directory that escapes the root", async () => {
    // Plant: rootDir/inner -> siblingDir
    // Then ask confineExisting for "inner/new-file.md" — the leaf does not exist
    // but traversing inner/ would escape the workspace root.
    const { mkdir, rm: rmFs, symlink: symlinkFs } = await import("node:fs/promises");
    const linkPath = join(rootDir, "inner-escape");
    try {
      await symlinkFs(siblingDir, linkPath);
    } catch {
      return; // symlink not supported, skip
    }
    try {
      const result = await confineExisting(rootDir, "inner-escape/new-file.md");
      expect(result).toBeNull();
    } finally {
      await rmFs(linkPath, { force: true });
    }
  });

  it("allows a new file under a normal (non-symlink) intermediate directory", async () => {
    // rootDir/normal-dir/new-file.md — normal-dir exists, new-file.md does not
    const { mkdir, rm: rmFs } = await import("node:fs/promises");
    const dirPath = join(rootDir, "normal-dir");
    await mkdir(dirPath, { recursive: true });
    try {
      const result = await confineExisting(rootDir, "normal-dir/new-file.md");
      expect(result).toBe(join(rootDir, "normal-dir/new-file.md"));
    } finally {
      await rmFs(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("allows a new file in a non-existent intermediate directory (no ancestors present)", async () => {
    // Both the subdir and file are new — no existing ancestors to check beyond root
    const result = await confineExisting(rootDir, "nonexistent-dir/also-new/file.md");
    expect(result).toBe(join(rootDir, "nonexistent-dir/also-new/file.md"));
  });

  it("emits daemon.path_confine.denied when a symlink escapes the root (existing target)", async () => {
    const linkPath = join(rootDir, "escape-link-metric");
    try {
      await symlink(siblingDir, linkPath);
    } catch {
      return; // symlink not supported, skip
    }
    try {
      const result = await confineExisting(rootDir, "escape-link-metric");
      expect(result).toBeNull();
      expect(getCount("daemon.path_confine.denied")).toBe(1);
    } finally {
      await rm(linkPath, { force: true });
    }
  });

  it("emits daemon.path_confine.denied when a symlinked ancestor escapes the root (new leaf)", async () => {
    const linkPath = join(rootDir, "inner-escape-metric");
    try {
      await symlink(siblingDir, linkPath);
    } catch {
      return; // symlink not supported, skip
    }
    try {
      const result = await confineExisting(rootDir, "inner-escape-metric/new-file.md");
      expect(result).toBeNull();
      expect(getCount("daemon.path_confine.denied")).toBe(1);
    } finally {
      await rm(linkPath, { force: true });
    }
  });

});
