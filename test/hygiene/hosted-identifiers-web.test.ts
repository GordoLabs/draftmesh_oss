// No hosted identifiers anywhere under apps/web (p7-interfaces §0 rule 6, §11,
// E15). The rules and their allow lists live in scripts/secret-scan.mjs; this
// guard holds no forbidden literal of its own: every one it needs is built by
// concatenation.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HUMAN_CONTACT_FILES, isTestPath, scanText, trackedFiles } from "../../scripts/secret-scan.mjs";
import { REPO_ROOT } from "../helpers/doc-claims.js";

const MAX_BYTES = 5 * 1024 * 1024;
const SUPPORT = "support" + "@" + "draftmesh" + ".com";

function webFiles(): string[] {
  return trackedFiles(REPO_ROOT).filter((file) => file.startsWith("apps/web/"));
}

/** Text of a tracked file, or null when it is gone, binary or oversized. */
function readText(file: string): string | null {
  const abs = join(REPO_ROOT, file);
  if (!existsSync(abs)) return null;
  const st = statSync(abs);
  if (!st.isFile() || st.size > MAX_BYTES) return null;
  const buf = readFileSync(abs);
  if (buf.subarray(0, 8192).includes(0)) return null;
  return buf.toString("utf8");
}

function findingsIn(files: readonly string[], allow: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (const file of files) {
    const text = readText(file);
    if (text === null) continue;
    for (const f of scanText(text, { file, kinds: ["identifier"] })) {
      if (allow.has(f.rule)) continue;
      out.push(`${f.file}:${f.line} ${f.rule}`);
    }
  }
  return out;
}

/** Minimal matcher for HUMAN_CONTACT_FILES entries: exact paths and a trailing "/**". */
function isContactSurface(file: string): boolean {
  return HUMAN_CONTACT_FILES.some((entry) =>
    entry.endsWith("/**") ? file.startsWith(entry.slice(0, -2)) : file === entry,
  );
}

describe("hosted identifiers in apps/web", () => {
  it("the scan covers apps/web and the scanner is not vacuous", () => {
    const files = webFiles();
    expect(files.filter((f) => !isTestPath(f)).length).toBeGreaterThan(100);
    expect(files.filter((f) => isTestPath(f)).length).toBeGreaterThan(100);
    const host = "app.dev" + ".draftmesh" + ".com";
    const rules = scanText(`const origin = "https://${host}";\n`, {
      file: "apps/web/src/x.ts",
      kinds: ["identifier"],
    }).map((f) => f.rule);
    expect(rules).toContain("hosted-hostname");
  });

  it("no hosted identifiers in apps/web source", () => {
    expect(findingsIn(webFiles().filter((f) => !isTestPath(f)))).toEqual([]);
  });

  it("no hosted identifiers in apps/web tests and fixtures", () => {
    expect(findingsIn(webFiles().filter((f) => isTestPath(f)), new Set(["support-address"]))).toEqual([]);
  });

  it("support@ appears only on contact surfaces", () => {
    expect(isContactSurface("apps/web/src/ui/boot-screens.tsx")).toBe(true);
    expect(isContactSurface("apps/web/src/help/content/getting-started.md")).toBe(true);
    expect(isContactSurface("apps/web/src/ui/settings-menu.tsx")).toBe(false);
    const offenders: string[] = [];
    for (const file of webFiles().filter((f) => !isTestPath(f))) {
      const text = readText(file);
      if (text !== null && text.includes(SUPPORT) && !isContactSurface(file)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("the founder's surname and personal address are gone from apps/web", () => {
    const surname = new RegExp("gor" + "don", "i");
    const personal = "g" + "mail" + ".com";
    const offenders: string[] = [];
    for (const file of webFiles()) {
      const text = readText(file);
      if (text !== null && (surname.test(text) || text.includes(personal))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
