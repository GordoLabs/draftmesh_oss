import { describe, expect, it } from "vitest";
import semver from "semver";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FIRST_OSS_VERSION, MANIFEST_PATHS, REPO_SLUG, devVersion } from "../../scripts/npm-release-plan.mjs";

// The release constants, the dev version CI's package job stamps on its build,
// and the set-version command that writes it.

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";

describe("devVersion", () => {
  it("dev version is the next patch, a numeric run, and a g-prefixed short sha, and is valid semver", () => {
    const version = devVersion("0.3.20", 7, SHA);
    expect(version).toBe("0.3.21-dev.7.g0123456");
    expect(semver.valid(version)).toBe(version);
    // An all-digit short sha stays valid behind its `g`.
    expect(semver.valid(devVersion("1.0.0", 1, "0123456000000000000000000000000000000000"))).not.toBeNull();
  });

  it("dev.9 sorts below dev.10, and every dev version sorts above the manifest version and below the next patch", () => {
    const nine = devVersion("0.3.20", 9, SHA);
    const ten = devVersion("0.3.20", 10, OTHER);
    expect(semver.lt(nine, ten)).toBe(true);
    for (const version of [nine, ten]) {
      expect(semver.gt(version, "0.3.20")).toBe(true);
      expect(semver.lt(version, "0.3.21")).toBe(true);
    }
  });

  it("refuses a non-stable base, a bad run number and a short sha", () => {
    expect(() => devVersion("0.3.20-dev.1.gabc1234", 1, SHA)).toThrow(/stable/u);
    expect(() => devVersion("0.3.20", 0, SHA)).toThrow(/positive/u);
    expect(() => devVersion("0.3.20", 1, "0123456")).toThrow(/sha/u);
  });
});

describe("the OSS release constants and CLI", () => {
  it("publishes from the GordoLabs/draftmesh_oss repository", () => {
    expect(REPO_SLUG).toBe("GordoLabs/draftmesh_oss");
  });

  it("names no hosted DraftMesh host and no retired package", () => {
    const text = readFileSync(resolve("scripts/npm-release-plan.mjs"), "utf8");
    const declarations = readFileSync(resolve("scripts/npm-release-plan.d.mts"), "utf8");
    for (const source of [text, declarations]) {
      expect(source).not.toContain("draftmesh" + ".com");
      expect(source).not.toContain("draftmesh" + "-mcp");
      expect(source).not.toMatch(/FIRST_HOSTED_VERSION|PRODUCTION_ORIGIN|HOSTED_MCP_URL|MCP_DEPRECATION_MESSAGE|RETIRED_PACKAGE/u);
    }
  });

  it("versions draftmesh alone, from apps/daemon/package.json, and never below 1.0.0", () => {
    expect(MANIFEST_PATHS).toEqual({ draftmesh: "apps/daemon/package.json" });
    expect(FIRST_OSS_VERSION).toBe("1.0.0");
    // The script that enforces the floor keeps its own copy.
    expect(readFileSync(resolve("scripts/release-npm.sh"), "utf8")).toContain(`\nFIRST_OSS_VERSION=${FIRST_OSS_VERSION}\n`);
  });

  it("set-version writes the version into the draftmesh manifest and keeps the rest", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "set-version-")));
    try {
      mkdirSync(join(root, "scripts"));
      mkdirSync(join(root, "apps/daemon"), { recursive: true });
      const script = join(root, "scripts/npm-release-plan.mjs");
      const manifest = join(root, "apps/daemon/package.json");
      copyFileSync(resolve("scripts/npm-release-plan.mjs"), script);
      writeFileSync(manifest, '{"name":"@draftmesh/daemon","version":"1.0.0"}\n');
      const run = spawnSync(process.execPath, [script, "set-version", "1.0.1-dev.7.g0123456"], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(readFileSync(manifest, "utf8"))).toEqual({ name: "@draftmesh/daemon", version: "1.0.1-dev.7.g0123456" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["plan", "decide", "tag-ready", "checkout-guard", "deprecation-message"])("refuses the removed %s subcommand as an unknown one", (command) => {
    const run = spawnSync(process.execPath, [resolve("scripts/npm-release-plan.mjs"), command], { encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe("Usage: npm-release-plan.mjs set-version <v>\n");
  });
});
