// No hosted identifiers in shipped non-test source outside apps/web
// (p7-interfaces §0 rule 6, §11; plan acceptance: no hard-coded DraftMesh
// hostname, key or address outside README and SECURITY). The rules and their
// allow lists live in scripts/secret-scan.mjs; this guard holds no forbidden
// literal of its own: it only runs the scanner.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isTestPath, scanText, trackedFiles } from "../../scripts/secret-scan.mjs";
import { REPO_ROOT } from "../helpers/doc-claims.js";

/**
 * Phase 7-owned paths whose own units check them (docs, container, CI,
 * release and package scripts, examples, gitleaks config). Everything else
 * outside apps/web and test paths is held to the scanner here.
 */
const EXCLUDED: readonly RegExp[] = [
  /^apps\/web\//,
  /^README\.md$/,
  /^docs\//,
  /^CONTRIBUTING\.md$/,
  /^CODE_OF_CONDUCT\.md$/,
  /^SECURITY\.md$/,
  /^AGENTS\.md$/,
  /^CLAUDE\.md$/,
  /^Dockerfile$/,
  /^docker-compose\.yml$/,
  /^Caddyfile$/,
  /^\.dockerignore$/,
  /^\.github\//,
  /^scripts\/(npm-package-smoke|npm-release-plan|secret-scan)\.[^/]+$/,
  /^scripts\/release-npm\.sh$/,
  /^apps\/daemon\/(build|bundle-options|publish-manifest|optional-packages|bundle-graph|package-bundle)\.mjs$/,
  /^apps\/daemon\/build-cloud\.mjs$/,
  /^apps\/daemon\/publish\//,
  /^examples\//,
  /^\.gitleaks\.toml$/,
  /^\.gitleaksignore$/,
];

const MAX_BYTES = 5 * 1024 * 1024;

function scannedSourceFiles(): string[] {
  return trackedFiles(REPO_ROOT).filter((file) => !isTestPath(file) && !EXCLUDED.some((re) => re.test(file)));
}

describe("hosted identifiers in shipped source (outside apps/web)", () => {
  it("the scan covers source files and the scanner flags a hostname in one (the guard is not vacuous)", () => {
    const files = scannedSourceFiles();
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain("packages/contracts/src/errors.ts");
    const host = "app" + ".draftmesh" + ".com";
    expect(
      scanText(`const origin = "https://${host}";\n`, { file: "apps/daemon/src/x.ts", kinds: ["identifier"] }).map((f) => f.rule),
    ).toContain("hosted-hostname");
  });

  it("no hosted identifiers in shipped non-web source", () => {
    const findings: string[] = [];
    for (const file of scannedSourceFiles()) {
      const abs = join(REPO_ROOT, file);
      // trackedFiles() lists a tracked file that was deleted in the working tree.
      if (!existsSync(abs)) continue;
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_BYTES) continue;
      const buf = readFileSync(abs);
      if (buf.subarray(0, 8192).includes(0)) continue;
      for (const f of scanText(buf.toString("utf8"), { file, kinds: ["identifier"] })) {
        findings.push(`${f.file}:${f.line} ${f.rule}`);
      }
    }
    expect(findings).toEqual([]);
  });

  it("hosted distribution files are gone", () => {
    expect(existsSync(join(REPO_ROOT, "apps/daemon/cloud-envs"))).toBe(false);
    expect(existsSync(join(REPO_ROOT, "apps/daemon/mcp-registry"))).toBe(false);
  });
});
