// Every test that needs a container runtime is marked as one (p7-interfaces §9):
// its file name ends in `.docker.test.ts`, and that file skips itself through
// the shared probe (`dockerAvailable` + `describe.skipIf`) when no runtime
// answers. That is how the default `pnpm test` proves the suite is Docker-free.
//
// The patterns below are built by concatenation so this guard never matches
// its own text.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../helpers/doc-claims.js";

const q = '"';
const DOCKER_PATTERNS: ReadonlyArray<{ label: string; needle: string }> = [
  { label: "startPostgres", needle: "start" + "Postgres(" },
  { label: "startTlsPostgres", needle: "start" + "TlsPostgres(" },
  { label: "startMinio", needle: "start" + "Minio(" },
  { label: "testcontainers import", needle: "from " + q + "test" + "containers" + q },
  { label: "@testcontainers import", needle: "from " + q + "@test" + "containers/" },
  { label: "generic container", needle: "Generic" + "Container" },
  { label: "postgres container", needle: "PostgreSql" + "Container" },
  { label: "MinioContainer", needle: "new " + "Minio" + "Container" },
  { label: "docker CLI run", needle: "docker" + " run" },
  { label: "execFile docker", needle: "execFile(" + q + "docker" + q },
  { label: "spawn docker", needle: "spawn(" + q + "docker" + q },
];

/**
 * Files that match a Docker pattern without needing Docker (they only mention
 * the words, in assertions or strings). Path → one-line reason.
 */
const EXEMPT: Readonly<Record<string, string>> = {
  "test/docs/readme-doc.test.ts": "asserts the README quotes the container command; never runs it",
};

/**
 * `.docker.test.ts` files that gate on an equivalent local probe instead of the
 * shared `dockerAvailable` helper. Path → one-line reason.
 */
const OWN_PROBE: Readonly<Record<string, string>> = {
  "apps/daemon/test/oss/oidc-keycloak.docker.test.ts":
    "probes getContainerRuntimeClient itself and also honours DRAFTMESH_SKIP_DOCKER=1; still describe.skipIf-gated",
};

/** Each Docker pattern hit in `text`, as "<line> <label>". */
function dockerHits(text: string): string[] {
  const hits: string[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const p of DOCKER_PATTERNS) {
      if (line.includes(p.needle)) hits.push(`${i + 1} ${p.label}`);
    }
  });
  return hits;
}

const IMPORTS_DOCKER_AVAILABLE = /import\s*\{[^}]*\bdockerAvailable\b[^}]*\}\s*from\s*["'][^"']*helpers\/docker(?:\.js)?["']/;
const SKIP_IF = "describe.skipIf" + "(";

/** What a `.docker.test.ts` file lacks of the §9 skip guard (empty when it has it). */
function missingSkipGuard(text: string): string[] {
  const missing: string[] = [];
  if (!IMPORTS_DOCKER_AVAILABLE.test(text)) missing.push("import { dockerAvailable } from \".../helpers/docker.js\"");
  if (!text.includes(SKIP_IF)) missing.push(SKIP_IF);
  return missing;
}

function testFiles(): string[] {
  // -co --exclude-standard: new, not-yet-staged test files are checked too.
  const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "--", "*.test.ts", "*.test.tsx"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set(out.split("\n").filter((f) => f !== "" && existsSync(join(REPO_ROOT, f))))].sort();
}

describe("the guard's matchers", () => {
  it("flags each Docker idiom with its line number", () => {
    const sample = ["const x = 1;", `const pg = await ${"start" + "Postgres("});`, `import { X } ${"from " + q + "@test" + "containers/"}postgresql";`].join("\n");
    expect(dockerHits(sample)).toEqual(["2 startPostgres", "3 @testcontainers import"]);
    expect(dockerHits("import { describe } from \"vitest\";\n")).toEqual([]);
  });

  it("requires the dockerAvailable import and a describe.skipIf in a Docker file", () => {
    const ok = `import { dockerAvailable } from "../helpers/docker.js";\nconst d = await dockerAvailable();\n${SKIP_IF}!d)("x", () => {});\n`;
    expect(missingSkipGuard(ok)).toEqual([]);
    expect(missingSkipGuard("describe(\"x\", () => {});\n")).toHaveLength(2);
  });
});

describe("Docker tests are marked (p7-interfaces §9)", () => {
  const files = testFiles();

  it("finds the test files", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("no test outside a .docker.test.ts file boots a container", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (file.endsWith(".docker.test.ts") || file in EXEMPT) continue;
      for (const hit of dockerHits(readFileSync(join(REPO_ROOT, file), "utf8"))) {
        const [line, ...label] = hit.split(" ");
        offenders.push(`${file}:${line} ${label.join(" ")}`);
      }
    }
    expect(offenders, "rename these to <name>.docker.test.ts and gate them with dockerAvailable + describe.skipIf").toEqual([]);
  });

  it("every .docker.test.ts file skips through dockerAvailable + describe.skipIf", () => {
    const unguarded: string[] = [];
    for (const file of files) {
      if (!file.endsWith(".docker.test.ts") || file in OWN_PROBE) continue;
      const missing = missingSkipGuard(readFileSync(join(REPO_ROOT, file), "utf8"));
      if (missing.length > 0) unguarded.push(`${file}: missing ${missing.join(", ")}`);
    }
    expect(unguarded).toEqual([]);
  });

  it("every exemption names a file that still exists, with a reason", () => {
    for (const [file, reason] of Object.entries({ ...EXEMPT, ...OWN_PROBE })) {
      expect(existsSync(join(REPO_ROOT, file)), file).toBe(true);
      expect(reason.trim().length, file).toBeGreaterThan(0);
    }
  });
});
