// No hosted identifiers in test files, fixtures or snapshots outside apps/web
// (p7-interfaces §0 rule 6, §11). The rules live in scripts/secret-scan.mjs;
// this guard holds no forbidden literal of its own: it only runs the scanner.
// `support-address` is allowed in any test file (tests assert UI copy).

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isTestPath, main, scanText, trackedFiles } from "../../scripts/secret-scan.mjs";
import { REPO_ROOT } from "../helpers/doc-claims.js";

/**
 * Test files another Phase 7 unit owns and has not cleaned yet, keyed by path,
 * with the unit that removes the entry once its file is clean. Narrow by design:
 * a whole-directory exclusion would hide new files.
 */
const PENDING_OWNER: Readonly<Record<string, string>> = {};

const MAX_BYTES = 4 * 1024 * 1024;

function scannedTestFiles(): string[] {
  return trackedFiles(REPO_ROOT).filter(
    (file) => isTestPath(file) && !file.startsWith("apps/web/") && !(file in PENDING_OWNER),
  );
}

describe("hosted identifiers in test files (outside apps/web)", () => {
  it("the scanner flags an identifier in a test path (the guard is not vacuous)", () => {
    const name = "Sc" + "ott";
    expect(isTestPath("test/x.test.ts")).toBe(true);
    expect(scanText(`const who = "${name}";\n`, { file: "test/x.test.ts", kinds: ["identifier"] }).map((f) => f.rule)).toContain(
      "founder-name",
    );
  });

  it("no hosted identifiers in test files and fixtures", () => {
    const files = scannedTestFiles();
    expect(files.length).toBeGreaterThan(100);
    const findings = [];
    for (const file of files) {
      const abs = join(REPO_ROOT, file);
      if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size > MAX_BYTES) continue;
      const buf = readFileSync(abs);
      if (buf.includes(0)) continue;
      for (const f of scanText(buf.toString("utf8"), { file, kinds: ["identifier"] })) {
        if (f.rule !== "support-address") findings.push(`${f.file}:${f.line} ${f.rule} ${f.preview}`);
      }
    }
    expect(findings).toEqual([]);
  });

  // .woodpecker/test.yml runs `node scripts/secret-scan.mjs --kinds identifier` over every tracked
  // file; PENDING_OWNER above only narrows THIS guard, so the CI step must pass on its own too.
  it("the CI identifier scan (`secret-scan.mjs --kinds identifier`) exits 0 on the repository", () => {
    let stdout = "";
    let stderr = "";
    const code = main(["--kinds", "identifier"], {
      cwd: REPO_ROOT,
      out: (s: string) => {
        stdout += s;
      },
      err: (s: string) => {
        stderr += s;
      },
    });
    expect({ code, stdout, stderr }).toMatchObject({ code: 0, stderr: "" });
    expect(stdout).toContain("0 findings");
  });
});
