import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { REPO_SLUG } from "../../scripts/npm-release-plan.mjs";

// scripts/release-npm.sh with every outside command stubbed.
// git, gh, npm and pnpm are shell stubs on PATH that log their arguments; the
// smoke is a stub too (its own tests run it for real). Nothing here can reach
// a registry, build, push or open a PR. --dry-run is the path the publish
// tests take; the non-dry-run cases exist to prove the gate in front of
// `npm publish`, against the stub.

const scratch: string[] = [];
afterEach(() => scratch.splice(0).forEach(p => rmSync(p, { recursive: true, force: true })));
function fixture(over: Record<string, string | undefined> = {}) {
  // Real git prints --absolute-git-dir symlink-resolved, and the script compares it
  // with `pwd -P` of the common dir, so the stub must echo a resolved root too.
  // macOS's tmpdir() (/var → /private/var) refused the primary case otherwise (#1257).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "release-script-"))); scratch.push(root);
  for (const dir of ["scripts", "apps/daemon/publish", "packages/mcp", "bin"]) mkdirSync(join(root, dir), { recursive: true });
  // A worktree's .git is a file; the primary checkout's is a directory.
  if (over.DOTGIT_FILE) writeFileSync(join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/test\n");
  else mkdirSync(join(root, ".git/worktrees/test"), { recursive: true });
  copyFileSync(resolve("scripts/release-npm.sh"), join(root, "scripts/release-npm.sh"));
  // The real plan module: the bump reads REPO_SLUG from it.
  copyFileSync(resolve("scripts/npm-release-plan.mjs"), join(root, "scripts/npm-release-plan.mjs"));
  writeFileSync(join(root, "apps/daemon/package.json"), `{"version":"${over.DAEMON_VERSION ?? "0.3.20"}"}\n`);
  // Internal since 1.0.0: never read or bumped, so it may disagree.
  writeFileSync(join(root, "packages/mcp/package.json"), '{"version":"0.3.19"}\n');
  writeFileSync(join(root, "scripts/npm-package-smoke.mjs"), `import { appendFileSync } from "node:fs";
appendFileSync(process.env.CALLS, "smoke " + process.argv.slice(2).join(" ") + "\\n");
// SMOKE_TAMPER: the tarball changes under the smoke.
if (process.env.SMOKE_TAMPER) appendFileSync(process.argv[process.argv.indexOf("--tgz") + 1], "tampered");
process.exit(process.env.SMOKE_FAIL ? 1 : 0);
`);
  const log = join(root, "calls");
  const scripts = {
    git: `#!/usr/bin/env bash
printf 'git %s\\n' "$*" >> "$CALLS"
# Whatever GIT_* reached git (the script clears them all).
env | grep '^GIT_' | sed 's/^/git-env /' >> "$CALLS" || true
case "$1 $2" in
 'status --porcelain') printf '%s' "\${DIRTY:-}";;
 'symbolic-ref --quiet') echo "\${BRANCH:-main}";;
 'rev-parse --absolute-git-dir') echo "$FIXTURE/.git\${WORKTREE:+/worktrees/test}";;
 'rev-parse --git-common-dir') echo "$FIXTURE/.git";;
 'rev-parse HEAD') echo head;;
 'rev-parse refs/remotes/origin/main') echo "\${REMOTE:-head}";;
 'show-ref --verify') exit 1;;
esac
`,
    gh: `#!/usr/bin/env bash
printf 'gh %s\\n' "$*" >> "$CALLS"
if [[ "$1 $2" == 'pr create' ]]; then
 echo 'https://github.com/example/repo/pull/1'
 while [[ $# -gt 0 ]]; do
 if [[ "$1" == --body-file ]]; then cp "$2" "$FIXTURE/body"; break; fi
 shift
 done
fi
`,
    npm: `#!/usr/bin/env bash
printf 'npm %s\\n' "$*" >> "$CALLS"
# #1088: after publishing, print_integrity reads the tarball back.
if [[ "$1" == view && "$3" == dist.integrity ]]; then echo 'sha512-stub'; exit 0; fi
if [[ "$1" == whoami && -n "\${TAMPER_ON_WHOAMI:-}" ]]; then for f in "$(cat "$FIXTURE/packdest")"/*.tgz; do printf 'late' >> "$f"; done; exit 0; fi
if [[ "$1" == pack && "$2" == draftmesh@* && -n "\${NOT_SERVED_YET:-}" ]]; then exit 1; fi
if [[ "$1" == pack ]]; then
 dest=.; [[ "\${3:-}" == --pack-destination ]] && dest="$4" && echo "$dest" > "$FIXTURE/packdest"
 version="$(node -p 'require("./apps/daemon/dist/package.json").version' 2>/dev/null || echo x)"
 tgz="draftmesh-$version.tgz"; [[ "$2" == draftmesh@* ]] && tgz="\${2//@/-}.tgz"
 printf 'stub' > "$dest/$tgz"; echo "$tgz"; exit 0
fi
if [[ "$1" == view ]]; then
 if [[ "$2" == draftmesh@* && -n "\${PUBLISHED_SHA:-}" ]]; then printf '\"%s\"\\n' "$PUBLISHED_SHA"; exit 0; fi
 if [[ -n "\${REGISTRY_FAILURE:-}" ]]; then echo 'network unavailable'; exit 1; fi
 echo 'npm error E404 package missing' >&2
 echo '{"error":{"code":"E404"}}'; exit 1
fi
`,
    pnpm: `#!/usr/bin/env bash
printf 'pnpm %s\\n' "$*" >> "$CALLS"
# The build sees the commit stamp it was given.
if [[ "$1" == build:package ]]; then
 printf 'build-commit %s\\n' "\${DRAFTMESH_BUILD_COMMIT:-unset}" >> "$CALLS"
 mkdir -p apps/daemon/dist
 cp apps/daemon/package.json apps/daemon/dist/package.json
fi
`,
  };
  for (const [name, content] of Object.entries(scripts)) writeFileSync(join(root, "bin", name), content, { mode: 0o755 });
  return {
    root,
    run(args: string[], input = "n\n", extra: Record<string, string> = {}) {
      const result = spawnSync("bash", [join(root, "scripts/release-npm.sh"), ...args], {
        encoding: "utf8", input, env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, CALLS: log, FIXTURE: root, ...over, ...extra },
      });
      let calls = ""; try { calls = readFileSync(log, "utf8"); } catch { /* no command executed */ }
      return { ...result, calls };
    },
  };
}

describe("release-npm.sh: the bump PR", () => {
  it("prepares a synchronized main bump PR of draftmesh alone, without any npm or build command", () => {
    const f = fixture(); const r = f.run(["0.3.21"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).not.toMatch(/npm |pnpm |smoke /);
    expect(r.calls).toContain("git switch -c release/v0.3.21");
    expect(r.calls).toContain("git commit -m Bump draftmesh to 0.3.21");
    expect(r.calls).toContain("git add apps/daemon/package.json");
    expect(r.calls).not.toContain("packages/mcp");
    expect(r.calls).toContain("--body-file");
    expect(JSON.parse(readFileSync(join(f.root, "apps/daemon/package.json"), "utf8")).version).toBe("0.3.21");
    // The shim's workspace version is internal now: neither read nor bumped.
    expect(JSON.parse(readFileSync(join(f.root, "packages/mcp/package.json"), "utf8")).version).toBe("0.3.19");
    const body = readFileSync(join(f.root, "body"), "utf8");
    expect(body).toContain("Human merge hold");
    expect(body).toContain("Merging this does not publish.");
    expect(body).toContain("`scripts/release-npm.sh --publish`");
    expect(r.stdout).toContain("merging does not publish");
    expect(body).toContain("the self-hosted server, CLI and web app");
    // The retired GitHub Actions publish path.
    expect(body).not.toMatch(/npm-publish\.yml|PUBLISH_ENABLED|trusted publish/iu);
    expect(body).not.toContain("draftmesh" + "-mcp");
    expect(body).not.toContain("--deprecate-mcp");
  });
  it("opens the bump PR and its merge-hold comment against REPO_SLUG, GordoLabs/draftmesh_oss", () => {
    expect(REPO_SLUG).toBe("GordoLabs/draftmesh_oss");
    const f = fixture({ DAEMON_VERSION: "0.3.26" }); const r = f.run(["1.0.0"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContain("git commit -m Bump draftmesh to 1.0.0");
    expect(r.calls).toMatch(/^gh pr create -R GordoLabs\/draftmesh_oss --base main --head release\/v1\.0\.0 /mu);
    expect(r.calls).toMatch(/^gh pr comment \S+ -R GordoLabs\/draftmesh_oss --body Human merge hold/mu);
    const body = readFileSync(join(f.root, "body"), "utf8");
    expect(body).not.toContain("draftmesh" + "-mcp");
    expect(body).not.toContain("deprecat");
  });
  it("permits bump preparation from a worktree and starts the changelog with an optional note", () => {
    const f = fixture({ WORKTREE: "1" }); const r = f.run(["0.3.21"], "y\nFix CLI help\n");
    expect(r.status, r.stderr).toBe(0);
    const changelog = readFileSync(join(f.root, "apps/daemon/publish/CHANGELOG.md"), "utf8");
    expect(changelog).not.toContain("docs/archive");
    expect(changelog).toContain("The self-hosted server, CLI and web app, from 1.0.0.");
    expect(changelog).toMatch(/- \*\*\d{4}-\d{2}-\d{2}\*\* — `draftmesh@0\.3\.21`\. Fix CLI help\n$/u);
    expect(changelog).not.toContain("draftmesh-mcp@");
    expect(r.calls).toContain("git add apps/daemon/publish/CHANGELOG.md");
    expect(r.calls).not.toMatch(/npm |pnpm /);
  });
  it.each(["0.3.20", "0.3.19", "01.3.21", "0.3.21-dev.1", "0.3.21+meta", "0.3.21'; throw Error('injected')//"])("rejects invalid or nonincreasing %s before mutations", version => {
    const r = fixture().run([version]); expect(r.status).not.toBe(0);
    expect(r.calls).not.toMatch(/git switch|git commit|git push|npm |pnpm /);
  });
});

describe("release-npm.sh --publish", () => {
  const released = (env: Record<string, string | undefined> = {}) => fixture({ DAEMON_VERSION: "1.0.0", ...env });
  it.each([{ BRANCH: "feature" }, { REMOTE: "stale" }, { DIRTY: " M file" }, { WORKTREE: "1" }, { DOTGIT_FILE: "1" }])("refuses unsafe publication %j before npm or builds, dry run or not", env => {
    for (const args of [["--publish", "--dry-run"], ["--publish"]]) {
      const r = released(env).run(args, "y\ny\ny\n");
      expect(r.status).not.toBe(0); expect(r.calls).not.toMatch(/npm |pnpm |smoke |git switch|git commit|git push/);
      if (env.WORKTREE) expect(r.stderr).toContain("refusing to build/publish from a worktree");
      if (env.DOTGIT_FILE) expect(r.stderr).toContain(".git is not a directory");
    }
  });
  it("clears every GIT_* variable, so GIT_DIR pointed at the primary cannot pass a worktree (#672)", () => {
    const r = released({ DOTGIT_FILE: "1" }).run(["--publish", "--dry-run"], "", { GIT_DIR: "/primary/.git", GIT_COMMON_DIR: "/primary/.git", GIT_WORK_TREE: "/primary" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(".git is not a directory");
    expect(r.calls).not.toContain("git-env ");
    const ok = released().run(["--publish", "--dry-run"], "", { GIT_DIR: "/somewhere/else" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.calls).not.toContain("git-env ");
  });
  it("--dry-run packs once, smoke-tests that tarball for latest, and stops before npm login or publish", () => {
    const r = released().run(["--publish", "--dry-run"], "");
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContain("pnpm install --frozen-lockfile");
    // The package build (web bundle included), stamped with the commit.
    expect(r.calls).toContain("pnpm build:package\nbuild-commit head\n");
    expect(r.calls).not.toContain("--filter @draftmesh/daemon build");
    expect(r.calls.match(/npm pack apps\/daemon\/dist --pack-destination \S+ --silent/gu)).toHaveLength(1);
    expect(r.calls).toMatch(/smoke --version 1\.0\.0 --commit head --channel latest --tgz \S+\/draftmesh-1\.0\.0\.tgz/u);
    expect(r.calls).not.toMatch(/npm (publish|whoami|login|deprecate)/u);
    expect(r.calls).not.toMatch(/packages\/mcp|draftmesh-mcp/);
    expect(r.stdout).toMatch(/draftmesh-1\.0\.0\.tgz sha256 [0-9a-f]{64} \(smoke-tested\)/u);
    expect(r.stdout).toContain("Dry run: draftmesh@1.0.0 built, packed and smoke-tested");
  });
  it("--dry-run refuses when the smoke fails, and nothing publishes", () => {
    const r = released({ SMOKE_FAIL: "1" }).run(["--publish", "--dry-run"], "");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("the pre-publish smoke failed");
    expect(r.calls).not.toContain("npm publish");
  });
  it("refuses a tarball that changed during the smoke", () => {
    const r = released({ SMOKE_TAMPER: "1" }).run(["--publish"], "y\ny\n");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("the tarball changed during the smoke");
    expect(r.calls).not.toContain("npm publish");
  });
  it("refuses a tarball that changed after the smoke, before npm publish runs", () => {
    const r = released({ TAMPER_ON_WHOAMI: "1" }).run(["--publish"], "y\ny\n");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("the tarball changed after the smoke");
    expect(r.calls).not.toContain("npm publish");
  });
  it("--dry-run from the commit npm already holds reports that a publish would skip it", () => {
    const r = released({ PUBLISHED_SHA: "head" }).run(["--publish", "--dry-run"], "");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("already on npm from head; a publish would skip it");
    expect(r.calls).not.toContain("npm publish");
  });
  it("enforces the freeze: a real publish below 1.0.0 refuses before building; a dry run says it would", () => {
    const real = fixture({ DAEMON_VERSION: "0.3.26" }).run(["--publish"], "y\ny\ny\n");
    expect(real.status).not.toBe(0);
    expect(real.stderr).toContain("draftmesh 0.3.26 is below 1.0.0; publishing is frozen");
    expect(real.calls).not.toMatch(/pnpm |smoke |npm publish/);
    const dry = fixture({ DAEMON_VERSION: "0.3.26" }).run(["--publish", "--dry-run"], "");
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("a real publish would refuse");
  });
  it("publishes the smoke-tested tarball itself, never a directory or a re-pack: draftmesh alone, tagged latest (#672)", () => {
    const r = released().run(["--publish"], "y\ny\ny\n");
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).not.toMatch(/git switch|git commit|git push|gh /);
    const lines = r.calls.split("\n");
    const pack = lines.findIndex((l) => l.startsWith("npm pack apps/daemon/dist"));
    const smoke = lines.findIndex((l) => l.startsWith("smoke "));
    const publish = lines.findIndex((l) => l.startsWith("npm publish"));
    expect(pack).toBeGreaterThan(-1);
    expect(pack).toBeLessThan(smoke);
    expect(smoke).toBeLessThan(publish);
    // One pack of dist/, and nothing packs dist/ again after the smoke.
    expect(lines.filter((l) => l.startsWith("npm pack apps/daemon/dist"))).toHaveLength(1);
    const smoked = /--tgz (\S+)/u.exec(lines[smoke]!)![1]!;
    expect(lines[publish]).toBe(`npm publish ${smoked} --tag latest`);
    expect(r.calls).not.toMatch(/npm publish apps\/daemon\/dist|npm publish \S*\/ /u);
    expect(r.calls).not.toMatch(/packages\/mcp|npm deprecate/);
    expect(r.stdout).toContain("draftmesh@1.0.0 sha256 ");
    expect(r.stdout).not.toContain("draftmesh-mcp@");
    expect(r.stdout).toContain("integrity sha512-stub");
  });
  it.each([{}, { PUBLISHED_SHA: "head" }])("prints the tag commands for the published commit without running them %j", env => {
    const r = released(env).run(["--publish"], "y\ny\n");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('git tag -a v1.0.0 head -m "draftmesh 1.0.0"\n  git push origin v1.0.0\n');
    expect(r.stdout).toContain("\n  scripts/release-image.sh 1.0.0\n");
    expect(r.calls).not.toMatch(/git (tag|push)/u);
    // A dry run published nothing, so there is nothing to tag.
    expect(released(env).run(["--publish", "--dry-run"], "").stdout).not.toContain("git tag");
  });
  it("still prints the tag commands when npm does not serve the new version yet", () => {
    const r = released({ NOT_SERVED_YET: "1" }).run(["--publish"], "y\ny\n");
    expect(r.calls).toContain("npm publish");
    expect(r.stdout).toContain("git push origin v1.0.0");
  });
  it("resumes a release already published from the same commit without publishing again", () => {
    const r = released({ PUBLISHED_SHA: "head" }).run(["--publish"], "y\ny\n");
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).not.toContain("npm publish");
    expect(r.stdout).toContain("already published from head; skipping");
    expect(r.stdout).toContain("draftmesh@1.0.0 sha256 ");
  });
  it.each([{ PUBLISHED_SHA: "foreign" }, { REGISTRY_FAILURE: "1" }])("fails closed on registry conflict or uncertainty %j", env => {
    const r = released(env).run(["--publish", "--dry-run"], "");
    expect(r.status).not.toBe(0); expect(r.calls).not.toMatch(/pnpm |npm publish|smoke /);
  });
});

describe("release-npm.sh usage", () => {
  it.each([["--publish", "--now"], ["--deprecate-mcp"], ["--deprecate-mcp", "--dry-run"], ["--bogus"], []])("refuses usage %j before running anything", (...args) => {
    const r = fixture().run(args.flat());
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Usage: release-npm.sh <X.Y.Z> | --publish [--dry-run]");
    expect(r.stderr).not.toContain("deprecate");
    expect(r.calls).toBe("");
  });
});
