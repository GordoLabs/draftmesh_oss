import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Guard (Phase 6 legacy-sweep): the WorkOS SDK is confined to the OSS provider, and the new auth
// stack never reaches back into the retired hosted WorkOS sign-in / sealed-session stack.

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ROOTS = ["apps", "packages", "test"];
const SKIP_DIRS = new Set(["node_modules", ".claude", "dist"]);
const SOURCE_EXT = /\.(ts|tsx|mts)$/;

const WORKOS_SDK_IMPORT = /from\s+["']@workos-inc\/node["']|import\(\s*["']@workos-inc\/node["']\s*\)/;

const SANCTIONED_SDK_IMPORTER = "apps/server/src/auth/providers/workos.ts";
// This guard's own fixture strings exercise the pattern, so it is not scanned.
const SELF = "test/server/oss/workos-sdk-confinement.test.ts";

// Residue: files that still import the WorkOS SDK because a surviving file outside this sweep keeps
// them alive. Each entry documents debt, not permission. Empty since the Phase 6b dead-code sweep cut
// workos-client.ts and its chain (identity-standing, browser-session-revocation, jwt-verify).
const RESIDUE_SDK_IMPORTERS: readonly string[] = [];

// The retired hosted WorkOS auth stack (p6-legacy-sweep deletion candidates).
const LEGACY_AUTH_BASENAMES = [
  "workos-client",
  "authkit-session",
  "auth-routes",
  "session-refresh",
  "browser-session-revocation",
  "browser-login-audit",
  "identity-standing",
  "workos-jwt-caller",
  "authkit-resolver",
  "cli-token",
  "mcp-oauth",
  "jwt-verify",
];
const LEGACY_AUTH_DIR = "apps/server/src/auth";

function walk(dirRel: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(join(REPO_ROOT, dirRel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = posix.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith("e2e")) continue;
      walk(rel, out);
    } else if (entry.isFile() && SOURCE_EXT.test(entry.name)) {
      out.push(rel);
    }
  }
}

function sourceFiles(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of roots) walk(root, out);
  return out.sort();
}

const IMPORT_SPECIFIER =
  /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\bexport\s+\*\s+from\s+)["']([^"']+)["']/g;

/** Module specifiers a file imports or re-exports (static, side-effect and dynamic). */
function importSpecifiers(text: string): string[] {
  const specs: string[] = [];
  for (const m of text.matchAll(IMPORT_SPECIFIER)) specs.push(m[1]!);
  return specs;
}

/** The legacy auth basename a specifier resolves to from `fileRel`, or null. */
function legacyTarget(fileRel: string, spec: string): string | null {
  let resolved: string | null = null;
  if (spec.startsWith(".")) {
    resolved = posix.normalize(posix.join(posix.dirname(fileRel), spec));
  } else if (spec.startsWith("@draftmesh/server/")) {
    resolved = posix.join("apps/server/src", spec.slice("@draftmesh/server/".length));
  }
  if (resolved === null) return null;
  const stem = resolved.replace(/\.(js|ts|mts|mjs)$/, "");
  if (posix.dirname(stem) !== LEGACY_AUTH_DIR) return null;
  const base = posix.basename(stem);
  return LEGACY_AUTH_BASENAMES.includes(base) ? base : null;
}

describe("WorkOS SDK confinement", () => {
  it("only providers/workos.ts (plus documented residue) imports @workos-inc/node", () => {
    const importers = sourceFiles(ROOTS).filter(
      (rel) => rel !== SELF && WORKOS_SDK_IMPORT.test(readFileSync(join(REPO_ROOT, rel), "utf8")),
    );
    expect(importers).toEqual([SANCTIONED_SDK_IMPORTER, ...RESIDUE_SDK_IMPORTERS].sort());
  });

  it("the retired hosted WorkOS auth modules are gone from the tree", () => {
    const present = LEGACY_AUTH_BASENAMES.filter((base) =>
      existsSync(join(REPO_ROOT, LEGACY_AUTH_DIR, `${base}.ts`)),
    );
    expect(present).toEqual([]);
  });

  it("the SDK pattern catches static and dynamic imports and ignores mentions", () => {
    expect(WORKOS_SDK_IMPORT.test(`import { WorkOS } from "@workos-inc/node";`)).toBe(true);
    expect(WORKOS_SDK_IMPORT.test(`const m = await import( '@workos-inc/node' );`)).toBe(true);
    expect(WORKOS_SDK_IMPORT.test(`// could not load @workos-inc/node`)).toBe(false);
    expect(WORKOS_SDK_IMPORT.test(`vi.mock("@workos-inc/node", () => ({}));`)).toBe(false);
  });

  it("the new auth stack imports nothing from the retired hosted WorkOS stack", () => {
    const files = sourceFiles(["apps/server/src/auth/providers", "apps/daemon/src/oss"]);
    expect(files.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const rel of files) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      for (const spec of importSpecifiers(text)) {
        const hit = legacyTarget(rel, spec);
        if (hit !== null) offenders.push(`${rel} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("legacy-import resolution flags the old stack but not same-named new modules", () => {
    expect(legacyTarget("apps/server/src/auth/providers/x.ts", "../workos-client.js")).toBe("workos-client");
    expect(legacyTarget("apps/daemon/src/oss/x.ts", "@draftmesh/server/auth/jwt-verify")).toBe("jwt-verify");
    expect(legacyTarget("apps/daemon/src/oss/x.ts", "../../../server/src/auth/cli-token.js")).toBe("cli-token");
    // The daemon's own OSS mcp-oauth module is the replacement, not the retired server one.
    expect(legacyTarget("apps/daemon/src/oss/compose-oss-host.ts", "./mcp-oauth.js")).toBeNull();
    expect(legacyTarget("apps/server/src/auth/providers/x.ts", "../pkce.js")).toBeNull();
    expect(importSpecifiers(`import a from "./a.js";\nimport "./b.js";\nexport * from "./c.js";\nawait import("./d.js");`))
      .toEqual(["./a.js", "./b.js", "./c.js", "./d.js"]);
  });
});
