import { describe, expect, it } from "vitest";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  HUMAN_CONTACT_FILES,
  IDENTIFIER_RULES,
  SECRET_RULES,
  globToRegExp,
  isTestPath,
  redact,
  scanText,
} from "../../scripts/secret-scan.mjs";

// Phase 7 secret-scan-tool. Every sample that would match a rule is built
// from fragments at runtime, so this file never matches the scanner (or
// gitleaks) itself. Synthetic secrets live only in mkdtemp dirs.

const REPO = resolve(__dirname, "../..");
const SCRIPT = join(REPO, "scripts/secret-scan.mjs");

const DOMAIN = "draft" + "mesh" + ".com";
const SUPPORT = "sup" + "port@" + DOMAIN;
const HOST = "app." + DOMAIN;
const ORG = "Gordo" + "Labs";
const dmToken = () => "dm_" + "agt_" + randomBytes(32).toString("base64url");

const rules = (text: string, file: string) => scanText(text, { file }).map((f) => f.rule);

function tmp(prefix: string): string {
  // No "test" segment in the prefix: isTestPath must not excuse seeded hits.
  return mkdtempSync(join(tmpdir(), prefix));
}

function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [SCRIPT, ...args], { cwd: REPO }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 99) : 0;
      done({ code, stdout, stderr });
    });
  });
}

describe("rule tables", () => {
  it("lists every §11 identifier rule and the secret rules", () => {
    expect(IDENTIFIER_RULES.map((r) => r.id)).toEqual([
      "hosted-hostname",
      "hosted-address",
      "support-address",
      "org-name",
      "private-repo",
      "internal-workspace-id",
      "workos-client-id",
      "infra-vendor",
      "founder-name",
    ]);
    expect(SECRET_RULES.map((r) => r.id)).toEqual([
      "dm-token",
      "stripe-key",
      "private-key",
      "aws-access-key",
      "github-token",
      "npm-token",
      "slack-token",
    ]);
    for (const r of [...IDENTIFIER_RULES, ...SECRET_RULES]) expect(r.pattern.flags).toContain("g");
  });

  it("scanText is repeatable (global patterns carry no state between calls)", () => {
    const line = `see ${HOST} and ${HOST}`;
    expect(rules(line, "src/a.ts")).toEqual(["hosted-hostname", "hosted-hostname"]);
    expect(rules(line, "src/a.ts")).toEqual(["hosted-hostname", "hosted-hostname"]);
  });
});

describe("identifier rules", () => {
  it("hosted-hostname fires on a hostname, not on the non-hosted draftmesh names or an email domain", () => {
    expect(rules(`https://${HOST}/x`, "src/a.ts")).toEqual(["hosted-hostname"]);
    expect(rules(`visit ${DOMAIN}`, "src/a.ts")).toEqual(["hosted-hostname"]);
    for (const tld of ["device", "internal", "agent", "local"]) {
      expect(rules(`host draftmesh.${tld} here`, "src/a.ts")).toEqual([]);
    }
    expect(rules(SUPPORT, "README.md")).toEqual([]);
  });

  it("hosted-hostname is allowed in README.md and SECURITY.md only", () => {
    expect(rules(`https://${HOST}`, "README.md")).toEqual([]);
    expect(rules(`https://${HOST}`, "SECURITY.md")).toEqual([]);
    expect(rules(`https://${HOST}`, "docs/x.md")).toEqual(["hosted-hostname"]);
    expect(rules(`https://${HOST}`, "test/x.ts")).toEqual(["hosted-hostname"]);
  });

  it("support-address is allowed on contact surfaces and in tests, a hit elsewhere", () => {
    expect(rules(`mail ${SUPPORT}`, "apps/daemon/src/a.ts")).toEqual(["support-address"]);
    expect(rules(`mail ${SUPPORT}`, "apps/web/x.test.ts")).toEqual([]);
    expect(rules(`mail ${SUPPORT}`, "README.md")).toEqual([]);
    expect(rules(`mail ${SUPPORT}`, "apps/web/src/ui/help-panel.tsx")).toEqual([]);
    expect(rules(`mail ${SUPPORT}`, "apps/web/src/help/content/getting-started.md")).toEqual([]);
  });

  it("hosted-address fires on any other DraftMesh mailbox, everywhere", () => {
    const other = "hel" + "lo@" + DOMAIN;
    expect(rules(other, "README.md")).toEqual(["hosted-address"]);
    expect(rules(other, "test/a.ts")).toEqual(["hosted-address"]);
    expect(rules("sup" + "port@eu." + DOMAIN, "README.md")).toEqual(["hosted-address"]);
    expect(rules(SUPPORT, "src/a.ts")).toEqual(["support-address"]);
  });

  it("org-name is allowed in NOTICE only, case-insensitively matched", () => {
    expect(rules(`(c) ${ORG}`, "NOTICE")).toEqual([]);
    expect(rules(`see ${ORG}/x`, "src/a.ts")).toEqual(["org-name"]);
    expect(rules(ORG.toLowerCase(), "src/a.ts")).toEqual(["org-name"]);
  });

  it("private-repo and internal-workspace-id fire anywhere; infra-vendor outside the Terraform templates and their two pointers", () => {
    expect(rules("draftmesh" + "_storage/apps", "test/a.ts")).toEqual(["private-repo"]);
    expect(rules("ws " + "01M03351" + "BGZ4EFZ0CARE8HGEJ4", "README.md")).toEqual(["internal-workspace-id"]);
    expect(rules("Digital" + "Ocean droplet", "docs/a.md")).toEqual(["infra-vendor"]);
    expect(rules("Digital" + "Ocean droplet", "apps/daemon/src/a.ts")).toEqual(["infra-vendor"]);
    expect(rules("Digital" + "Ocean droplet", "deploy/terraform/README.md")).toEqual([]);
    expect(rules("Digital" + "Ocean droplet", "README.md")).toEqual([]);
    expect(rules("draftmesh-storage", "src/a.ts")).toEqual([]);
  });

  it("workos-client-id fires on 24 ULID chars and is redacted", () => {
    const id = "client" + "_01" + "ABCDEFGHJKMNPQRSTVWXYZ01";
    const [f] = scanText(`id=${id}`, { file: "src/a.ts" });
    expect(f!.rule).toBe("workos-client-id");
    expect(f!.preview).toBe(redact(id));
    expect(rules("client" + "_01" + "ABC", "src/a.ts")).toEqual([]);
  });

  it("founder-name matches the whole word, case-sensitively", () => {
    const name = "Sc" + "ott";
    expect(rules(`by ${name}.`, "src/a.ts")).toEqual(["founder-name"]);
    expect(rules(`${name}y and ${name.toLowerCase()}ish`, "src/a.ts")).toEqual([]);
    expect(rules(name.toLowerCase(), "src/a.ts")).toEqual([]);
  });

  it("kinds filters rules", () => {
    const text = `${HOST} ${dmToken()}`;
    expect(scanText(text, { file: "src/a.ts", kinds: ["identifier"] }).map((f) => f.rule)).toEqual(["hosted-hostname"]);
    expect(scanText(text, { file: "src/a.ts", kinds: ["secret"] }).map((f) => f.rule)).toEqual(["dm-token"]);
  });

  it("reports 1-based line numbers", () => {
    const [f] = scanText(`a\nb\nsee ${HOST}\n`, { file: "src/a.ts" });
    expect(f!.line).toBe(3);
    expect(f!.preview).toBe(HOST);
  });
});

describe("secret rules", () => {
  it("dm-token needs entropy, and the allow marker suppresses it", () => {
    expect(rules("dm_" + "agt_" + "a".repeat(40), "src/a.ts")).toEqual([]);
    const tok = dmToken();
    expect(tok.length - "dm_agt_".length).toBe(43);
    const hits = scanText(`token = "${tok}"`, { file: "src/a.ts" });
    expect(hits.map((f) => f.rule)).toEqual(["dm-token"]);
    expect(hits[0]!.preview).toBe(redact(tok));
    expect(hits[0]!.preview).not.toContain(tok.slice(6));
    expect(rules(`token = "${tok}" // secret-scan:allow dm-token`, "src/a.ts")).toEqual([]);
    expect(rules(`token = "${tok}" // secret-scan:allow npm-token`, "src/a.ts")).toEqual(["dm-token"]);
    expect(rules("dm_" + "pat_" + randomBytes(32).toString("base64url"), "src/a.ts")).toEqual(["dm-token"]);
  });

  it("PEM, AWS, GitHub, npm, Slack and sk_ samples are hits", () => {
    const alnum = (n: number) => randomBytes(n).toString("hex").slice(0, n);
    const upper = (n: number) => alnum(n).toUpperCase();
    expect(rules("-----BEGIN " + "RSA PRIVATE" + " KEY-----", "src/a.ts")).toEqual(["private-key"]);
    expect(rules("-----BEGIN " + "PRIVATE" + " KEY-----", "src/a.ts")).toEqual(["private-key"]);
    expect(rules("AK" + "IA" + upper(16), "src/a.ts")).toEqual(["aws-access-key"]);
    expect(rules("gh" + "p_" + alnum(36), "src/a.ts")).toEqual(["github-token"]);
    expect(rules("np" + "m_" + alnum(36), "src/a.ts")).toEqual(["npm-token"]);
    expect(rules("xo" + "xb-" + alnum(20), "src/a.ts")).toEqual(["slack-token"]);
    expect(rules("sk" + "_live_" + alnum(24), "src/a.ts")).toEqual(["stripe-key"]);
    expect(rules("-----BEGIN PUBLIC KEY-----", "src/a.ts")).toEqual([]);
  });

  it("secret rules fire in test files too", () => {
    expect(rules(dmToken(), "test/a.ts")).toEqual(["dm-token"]);
  });

  it("redact keeps 6 characters and the length", () => {
    expect(redact("abcdefghij")).toBe("abcdef…(10)");
  });
});

describe("paths", () => {
  it.each([
    ["test/a.ts", true],
    ["apps/web/test/x.tsx", true],
    ["apps/daemon/src/a.test.ts", true],
    ["apps/web/test/fixtures/x.md", true],
    ["packages/x/fixtures/a.md", true],
    ["src/__snapshots__/a.snap", true],
    ["apps/daemon/src/a.ts", false],
    ["apps/daemon/src/testing.ts", false],
  ])("isTestPath(%s) = %s", (file, want) => {
    expect(isTestPath(file)).toBe(want);
  });

  it("globToRegExp handles *, ** and ?", () => {
    expect(globToRegExp("apps/web/src/help/content/**").test("apps/web/src/help/content/a/b.md")).toBe(true);
    expect(globToRegExp("apps/**/x.md").test("apps/x.md")).toBe(true);
    expect(globToRegExp("apps/**/x.md").test("apps/a/b/x.md")).toBe(true);
    expect(globToRegExp("docs/*.md").test("docs/a/b.md")).toBe(false);
    expect(globToRegExp("docs/?.md").test("docs/a.md")).toBe(true);
    expect(globToRegExp("a.md").test("aXmd")).toBe(false);
  });

  it("HUMAN_CONTACT_FILES names only paths or globs that exist", () => {
    for (const entry of HUMAN_CONTACT_FILES) {
      if (/[*?]/.test(entry) || ["CONTRIBUTING.md", "CODE_OF_CONDUCT.md"].includes(entry)) continue;
      expect(existsSync(join(REPO, entry)), entry).toBe(true);
    }
  });
});

describe("CLI", () => {
  it("--root with seeded files exits 1, writes a redacted report, prints no secret", async () => {
    const root = tmp("dm-scan-root-");
    const out = tmp("dm-scan-out-");
    try {
      const tok = dmToken();
      mkdirSync(join(root, "src"));
      mkdirSync(join(root, "node_modules"));
      writeFileSync(join(root, "src/a.ts"), `const t = "${tok}";\nconst m = "${SUPPORT}";\n`);
      writeFileSync(join(root, "node_modules/b.ts"), `const t = "${tok}";\n`);
      writeFileSync(join(root, "bin.dat"), Buffer.concat([Buffer.from([0]), Buffer.from(tok)]));
      writeFileSync(join(root, "pnpm-lock.yaml"), `x: ${tok}\n`);
      writeFileSync(join(root, "README.md"), `${SUPPORT}\n`);
      const report = join(out, "nested/dir/report.json");
      const r = await run(["--root", root, "--report", report]);
      expect(r.code).toBe(1);
      expect(r.stdout + r.stderr).not.toContain(tok);
      expect(r.stdout).toContain("dm-token: 1");
      expect(r.stdout).toContain("support-address: 1");
      expect(r.stdout.trim().split("\n").at(-1)).toBe("2 findings");
      const json = JSON.parse(readFileSync(report, "utf8"));
      expect(json.counts["dm-token"]).toBe(1);
      expect(json.skippedLarge).toBe(0);
      expect(json.suppressed).toBe(0);
      const base = root.split("/").at(-1);
      expect(json.findings).toEqual([
        { rule: "dm-token", kind: "secret", file: `${base}/src/a.ts`, line: 1, preview: redact(tok) },
        { rule: "support-address", kind: "identifier", file: `${base}/src/a.ts`, line: 2, preview: SUPPORT },
      ]);
      expect(JSON.stringify(json)).not.toContain(tok);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("counts large files and suppressed lines", async () => {
    const root = tmp("dm-scan-root-");
    const out = tmp("dm-scan-out-");
    try {
      writeFileSync(join(root, "big.txt"), "x".repeat(5 * 1024 * 1024 + 1));
      writeFileSync(join(root, "a.ts"), `"${dmToken()}" // secret-scan:allow dm-token\n`);
      const report = join(out, "r.json");
      const r = await run(["--root", root, "--report", report]);
      expect(r.code).toBe(0);
      const json = JSON.parse(readFileSync(report, "utf8"));
      expect(json.skippedLarge).toBe(1);
      expect(json.suppressed).toBe(1);
      expect(json.findings).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses a report path inside the repository and creates nothing", async () => {
    const root = tmp("dm-scan-root-");
    try {
      const inside = join(REPO, "secret-scan-probe-" + randomBytes(4).toString("hex"));
      const r = await run(["--root", root, "--report", join(inside, "r.json")]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("refusing to write the report inside the repository");
      expect(existsSync(inside)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("an empty root exits 0", async () => {
    const root = tmp("dm-scan-root-");
    try {
      const r = await run(["--root", root]);
      expect(r.code).toBe(0);
      expect(r.stdout.trim().split("\n").at(-1)).toBe("0 findings");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--exit-zero with findings exits 0", async () => {
    const root = tmp("dm-scan-root-");
    try {
      const tok = dmToken();
      writeFileSync(join(root, "a.ts"), tok + "\n");
      const r = await run(["--root", root, "--exit-zero"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("1 findings");
      expect(r.stdout + r.stderr).not.toContain(tok);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("usage errors exit 2", async () => {
    expect((await run(["--bogus"])).code).toBe(2);
    expect((await run(["--kinds", "nope", "--root", tmpdir()])).code).toBe(2);
    expect((await run(["--root"])).code).toBe(2);
  });
});

const hasGitleaks = spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status === 0;

describe("gitleaks config", () => {
  it.skipIf(!hasGitleaks)("loads .gitleaks.toml and finds a seeded DraftMesh token", () => {
    const dir = tmp("dm-gitleaks-");
    try {
      mkdirSync(join(dir, "scan"));
      mkdirSync(join(dir, "scan/node_modules"));
      writeFileSync(join(dir, "scan/a.txt"), `token: ${dmToken()}\n`);
      writeFileSync(join(dir, "scan/node_modules/b.txt"), `token: ${dmToken()}\n`);
      writeFileSync(join(dir, "scan/low.txt"), "token: " + "dm_" + "agt_" + "a".repeat(40) + "\n");
      const report = join(dir, "report.json");
      const r = spawnSync(
        "gitleaks",
        ["dir", join(dir, "scan"), "--config", join(REPO, ".gitleaks.toml"), "--no-banner", "--redact",
          "--report-format", "json", "--report-path", report, "--exit-code", "3"],
        { encoding: "utf8" },
      );
      expect(r.status).toBe(3);
      const found = JSON.parse(readFileSync(report, "utf8")) as Array<{ RuleID: string; File: string }>;
      expect(found.filter((f) => f.RuleID === "draftmesh-token").map((f) => f.File.split("/").at(-1))).toEqual(["a.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // CI (pr-checks.yml) runs gitleaks in GIT mode over the PR's commits: the path allowlist must not
  // hide a committed token under .claude/ (settings.json is shared), .draftmesh/ or a stray dist/.
  it.skipIf(!hasGitleaks)("git mode: tokens committed under .claude/, .draftmesh/ and a non-build dist/ are found", () => {
    const dir = tmp("dm-gitleaks-git-");
    try {
      const git = (...args: string[]) => {
        const r = spawnSync(
          "git",
          ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
          { cwd: dir, encoding: "utf8" },
        );
        expect(r.status, r.stderr).toBe(0);
      };
      git("init", "-q");
      const seeded: Record<string, string> = {
        ".claude/settings.json": `{"env":{"DRAFTMESH_API_TOKEN":"${dmToken()}"}}\n`,
        ".draftmesh/config.yaml": `token: ${dmToken()}\n`,
        "examples/foo/dist/config.js": `export const token = "${dmToken()}";\n`,
        "src/a.ts": `export const token = "${dmToken()}";\n`,
        // Skipped on purpose: agent worktrees and the gitignored apps/* build outputs.
        ".claude/worktrees/w1/b.ts": `export const token = "${dmToken()}";\n`,
        "apps/daemon/dist/c.js": `export const token = "${dmToken()}";\n`,
      };
      for (const [rel, text] of Object.entries(seeded)) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), text);
      }
      git("add", "-f", ".");
      git("commit", "-q", "-m", "seed");
      const report = join(tmp("dm-gitleaks-report-"), "report.json");
      const r = spawnSync(
        "gitleaks",
        ["git", dir, "--config", join(REPO, ".gitleaks.toml"), "--no-banner", "--redact",
          "--report-format", "json", "--report-path", report, "--exit-code", "3"],
        { encoding: "utf8" },
      );
      expect(r.status, r.stderr).toBe(3);
      const found = JSON.parse(readFileSync(report, "utf8")) as Array<{ RuleID: string; File: string }>;
      const files = [...new Set(found.filter((f) => f.RuleID === "draftmesh-token").map((f) => f.File))].sort();
      expect(files).toEqual([".claude/settings.json", ".draftmesh/config.yaml", "examples/foo/dist/config.js", "src/a.ts"]);
      rmSync(join(report, ".."), { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasGitleaks)("an empty fixture dir passes with --exit-code 0", () => {
    const dir = tmp("dm-gitleaks-");
    try {
      writeFileSync(join(dir, "a.txt"), "nothing here\n");
      const r = spawnSync("gitleaks", ["dir", dir, "--config", join(REPO, ".gitleaks.toml"), "--no-banner", "--exit-code", "0"], {
        encoding: "utf8",
      });
      expect(r.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
