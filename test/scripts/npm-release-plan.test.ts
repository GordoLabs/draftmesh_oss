import { describe, expect, it } from "vitest";
import semver from "semver";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  FIRST_OSS_VERSION,
  MANIFEST_PATHS,
  PACKAGES,
  REPO_SLUG,
  checkoutRefusal,
  devVersion,
  planChannels,
  publishDecision,
  tagReady,
} from "../../scripts/npm-release-plan.mjs";
import type { PlanInput, Published } from "../../scripts/npm-release-plan.mjs";

// #672: the decisions npm-publish.yml's `plan` and `publish` jobs make, as
// pure functions. What is pinned is the spec's D4/D5: a version string is
// never reused, only a commit on main is published, latest is planned only by
// the commit that changes the version, and a half-failed run resumes.
// draftmesh (the self-hosted server, CLI and web app) is the one package.

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";

type Registry = Record<string, Published>;

function input(over: Partial<PlanInput> & { registry?: Registry } = {}): PlanInput {
  const { registry = {}, ...rest } = over;
  return {
    event: "push",
    ref: "refs/heads/main",
    sha: SHA,
    runNumber: 42,
    armed: { dev: true, latest: true },
    onMain: true,
    manifests: { draftmesh: "1.0.0" },
    previousManifests: { draftmesh: "0.3.26" },
    published: (pkg, version) => registry[`${pkg}@${version}`] ?? null,
    ...rest,
  };
}

const channelsOf = (plan: ReturnType<typeof planChannels>) => plan.channels.map((c) => c.channel);

describe("planChannels", () => {
  it("plans dev only on a push whose manifest version is already on npm", () => {
    const plan = planChannels(
      input({
        previousManifests: { draftmesh: "1.0.0" },
        registry: { "draftmesh@1.0.0": { gitHead: OTHER } },
      })
    );
    expect(plan.channels).toEqual([
      { channel: "dev", version: "1.0.1-dev.42.g0123456", tag: "dev" },
    ]);
  });

  it("plans latest and dev when the manifest carries an unpublished version, and bakes no cloud environment", () => {
    const plan = planChannels(input());
    expect(plan.channels).toEqual([
      { channel: "dev", version: "1.0.1-dev.42.g0123456", tag: "dev" },
      { channel: "latest", version: "1.0.0", tag: "latest" },
    ]);
  });

  it("publishes draftmesh alone, from apps/daemon/package.json: no other package is planned, published or waited for", () => {
    expect(PACKAGES).toEqual(["draftmesh"]);
    expect(MANIFEST_PATHS).toEqual({ draftmesh: "apps/daemon/package.json" });
    const asked: string[] = [];
    // Another package's version from another commit, or none at all, changes nothing.
    const plan = planChannels(
      input({
        manifests: { draftmesh: "1.0.0" },
        previousManifests: { draftmesh: "0.3.26" },
        published: (pkg) => {
          asked.push(pkg);
          return pkg === "draftmesh" ? null : { gitHead: OTHER };
        },
      })
    );
    expect(channelsOf(plan)).toEqual(["dev", "latest"]);
    expect(plan.channels.find((c) => c.channel === "latest")?.version).toBe("1.0.0");
    expect(asked.every((pkg) => pkg === "draftmesh")).toBe(true);
    expect(tagReady({ version: "1.0.0", sha: SHA, published: (pkg) => (pkg === "draftmesh" ? { gitHead: SHA } : null), waitMs: 0 })).toBeNull();
  });

  it("re-plans latest when draftmesh is already published from this sha, so a resume publishes nothing new", () => {
    const plan = planChannels(
      input({ event: "workflow_dispatch", dispatchChannel: "latest", registry: { "draftmesh@1.0.0": { gitHead: SHA } } })
    );
    expect(channelsOf(plan)).toEqual(["latest"]);
    // ...and the publish job's decision for it is skip.
    expect(publishDecision({ pkg: "draftmesh", version: "1.0.0", sha: SHA, published: { gitHead: SHA } })).toEqual({ action: "skip" });
  });

  it("refuses latest when the version is on npm from a different gitHead", () => {
    const plan = planChannels(
      input({ event: "workflow_dispatch", dispatchChannel: "latest", registry: { "draftmesh@1.0.0": { gitHead: OTHER } } })
    );
    expect(plan.channels).toEqual([]);
    expect(plan.notes.join("\n")).toContain(`draftmesh@1.0.0 was already published from ${OTHER}`);
  });

  it("refuses latest for a dispatch on a ref that is not main", () => {
    const plan = planChannels(
      input({ event: "workflow_dispatch", dispatchChannel: "latest", ref: "refs/heads/release/v0.3.20", onMain: false })
    );
    expect(plan.channels).toEqual([]);
    expect(plan.notes.join("\n")).toContain("is not on main");
    // A main ref whose sha is somehow not an ancestor of origin/main is refused too.
    expect(planChannels(input({ onMain: false })).channels).toEqual([]);
  });

  it("a later push with an unchanged, unpublished version does not plan latest", () => {
    const plan = planChannels(input({ previousManifests: { draftmesh: "1.0.0" } }));
    expect(channelsOf(plan)).toEqual(["dev"]);
    expect(plan.notes.join("\n")).toContain("not a version change");
  });

  it("a re-run of an older sha still on main resumes latest", () => {
    // The re-run's commit is still an ancestor of origin/main and still the
    // version change; the daemon went out on the first attempt.
    const plan = planChannels(input({ registry: { "draftmesh@1.0.0": { gitHead: SHA } } }));
    expect(channelsOf(plan)).toContain("latest");
  });

  it("plans nothing for an unarmed push and says so, and an unarmed dispatch is refused outright", () => {
    const unarmed = planChannels(input({ armed: { dev: false, latest: false } }));
    expect(unarmed.channels).toEqual([]);
    expect(unarmed.notes).toEqual(["dev: not armed for push runs", "latest: not armed for push runs"]);
    // A dispatch honours the same arm (#672): after an unarmed bump merge, a
    // channel=latest dispatch must not publish.
    for (const channel of ["dev", "latest"] as const) {
      expect(() =>
        planChannels(input({ event: "workflow_dispatch", dispatchChannel: channel, armed: { dev: false, latest: false } }))
      ).toThrow(`refused: ${channel} is not armed (set NPM_${channel.toUpperCase()}_PUBLISH_ENABLED=true`);
    }
    // Arming one channel arms only that one.
    expect(channelsOf(planChannels(input({ event: "workflow_dispatch", dispatchChannel: "dev", armed: { dev: true, latest: false } })))).toEqual(["dev"]);
    expect(() => planChannels(input({ event: "workflow_dispatch", dispatchChannel: "latest", armed: { dev: true, latest: false } }))).toThrow(/latest is not armed/u);
  });

  it("enforces the freeze: no plan below FIRST_OSS_VERSION (1.0.0) on any channel, by push or dispatch (no 0.x release)", () => {
    expect(FIRST_OSS_VERSION).toBe("1.0.0");
    // Today's main: 0.3.26. A dev dispatch would otherwise plan 0.3.27-dev.N.
    for (const over of [
      { event: "workflow_dispatch" as const, dispatchChannel: "dev" },
      { event: "workflow_dispatch" as const, dispatchChannel: "latest" },
      { event: "push" as const },
    ]) {
      expect(() => planChannels(input({ ...over, manifests: { draftmesh: "0.3.26" }, previousManifests: { draftmesh: "0.3.25" } }))).toThrow(
        "refused: apps/daemon/package.json is 0.3.26, below 1.0.0; publishing is frozen until the 1.0.0 release PR"
      );
    }
    expect(() => planChannels(input({ manifests: { draftmesh: "0.99.99" } }))).toThrow(/below 1\.0\.0/u);
    expect(channelsOf(planChannels(input({ manifests: { draftmesh: "1.0.0" } })))).toEqual(["dev", "latest"]);
    expect(channelsOf(planChannels(input({ manifests: { draftmesh: "2.0.0" }, previousManifests: { draftmesh: "1.4.0" } })))).toEqual(["dev", "latest"]);
    // An unarmed push still answers quietly: nothing was asked for.
    expect(planChannels(input({ armed: { dev: false, latest: false }, manifests: { draftmesh: "0.3.26" } })).channels).toEqual([]);
  });

  it("refuses a dev version already published from another commit", () => {
    const plan = planChannels(
      input({ armed: { dev: true, latest: false }, registry: { "draftmesh@1.0.1-dev.42.g0123456": { gitHead: OTHER } } })
    );
    expect(plan.channels).toEqual([]);
  });

  it("rejects a dispatch channel it does not know", () => {
    expect(() => planChannels(input({ event: "workflow_dispatch", dispatchChannel: "beta" }))).toThrow(/neither dev nor latest/u);
  });
});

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

describe("publishDecision", () => {
  it("publish decision: absent publishes, same gitHead skips, different gitHead fails naming both", () => {
    const base = { pkg: "draftmesh", version: "0.3.20", sha: SHA };
    expect(publishDecision({ ...base, published: null })).toEqual({ action: "publish" });
    expect(publishDecision({ ...base, published: { gitHead: SHA } })).toEqual({ action: "skip" });
    const fail = publishDecision({ ...base, published: { gitHead: OTHER } });
    expect(fail.action).toBe("fail");
    expect(fail.action === "fail" && fail.message).toContain(OTHER);
    expect(fail.action === "fail" && fail.message).toContain(SHA);
    // A version published with no gitHead at all is never ours.
    expect(publishDecision({ ...base, published: { gitHead: null } }).action).toBe("fail");
  });
});

describe("checkoutRefusal (#672: never publish from a worktree)", () => {
  it("passes the primary checkout, refuses a git worktree and anything under .claude/worktrees/", () => {
    expect(checkoutRefusal({ root: "/work/draftmesh", gitDir: "/work/draftmesh/.git", commonDir: "/work/draftmesh/.git" })).toBeNull();
    expect(
      checkoutRefusal({ root: "/work/wt/cli1", gitDir: "/work/draftmesh/.git/worktrees/cli1", commonDir: "/work/draftmesh/.git" })
    ).toContain("git worktree");
    // A fresh clone placed under .claude/worktrees/ is refused by its path alone.
    expect(
      checkoutRefusal({ root: "/work/draftmesh/.claude/worktrees/x", gitDir: "/work/draftmesh/.claude/worktrees/x/.git", commonDir: "/work/draftmesh/.claude/worktrees/x/.git" })
    ).toContain(".claude/worktrees/");
    expect(checkoutRefusal({ root: "C:\\w\\.claude\\worktrees\\y", gitDir: "C:/w/.git", commonDir: "C:/w/.git" })).not.toBeNull();
    // GIT_DIR pointed at the common directory makes git agree with itself; the
    // .git FILE a worktree has on disk still refuses it.
    expect(
      checkoutRefusal({ root: "/work/wt/cli1", gitDir: "/work/draftmesh/.git", commonDir: "/work/draftmesh/.git", dotGitIsDirectory: false })
    ).toContain("its .git is not a directory");
  });
});

describe("checkout-guard, with real git (#672)", () => {
  // A throwaway repository with the plan script committed, and a worktree of
  // it. The guard must refuse the worktree however GIT_* is set.
  function repo() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "checkout-guard-")));
    const main = join(base, "main");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe", env: cleanGitEnv() });
    mkdirSync(join(main, "scripts"), { recursive: true });
    git(base, "init", "-q", main);
    copyFileSync(resolve("scripts/npm-release-plan.mjs"), join(main, "scripts/npm-release-plan.mjs"));
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "x");
    git(main, "worktree", "add", "-q", join(base, "wt"));
    return { base, main, wt: join(base, "wt") };
  }
  function cleanGitEnv(extra: Record<string, string> = {}) {
    return { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), ...extra } as NodeJS.ProcessEnv;
  }
  const guard = (root: string, env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [join(root, "scripts/npm-release-plan.mjs"), "checkout-guard"], { cwd: root, env: cleanGitEnv(env), encoding: "utf8" });

  it("passes the primary checkout and refuses its worktree, even with GIT_DIR / GIT_COMMON_DIR pointed at the primary", () => {
    const { base, main, wt } = repo();
    try {
      expect(guard(main).status).toBe(0);
      const plain = guard(wt);
      expect(plain.status).toBe(1);
      expect(plain.stderr).toContain("its .git is not a directory");
      // The bypass attempt: git would now describe the primary checkout.
      const bypass = guard(wt, { GIT_DIR: join(main, ".git"), GIT_COMMON_DIR: join(main, ".git"), GIT_WORK_TREE: main });
      expect(bypass.status).toBe(1);
      expect(bypass.stderr).toContain("refusing to build or publish");
      // And a stray GIT_DIR cannot make the primary checkout look like a worktree's.
      expect(guard(main, { GIT_DIR: join(main, ".git", "worktrees", "wt") }).status).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("tagReady", () => {
  // A fake clock: each sleep advances it, so the wait is bounded without real time.
  function clock() {
    let t = 0;
    return { now: () => t, sleep: (ms: number) => void (t += ms) };
  }

  it("waits for a version npm accepted but does not serve yet, then tags", () => {
    let calls = 0;
    const published = () => (++calls < 3 ? null : { gitHead: SHA });
    expect(tagReady({ version: "0.3.21", sha: SHA, published, ...clock() })).toBeNull();
    expect(calls).toBeGreaterThan(2);
  });

  it("refuses at once when a package carries another commit", () => {
    const c = clock();
    const refusal = tagReady({ version: "0.3.21", sha: SHA, published: () => ({ gitHead: OTHER }), ...c });
    expect(refusal).toContain(OTHER);
    expect(c.now()).toBe(0);
  });

  it("gives up after waitMs when the version never appears", () => {
    const refusal = tagReady({ version: "0.3.21", sha: SHA, published: () => null, waitMs: 60_000, ...clock() });
    expect(refusal).toBe("draftmesh@0.3.21 is still not on npm after 60s");
  });
});

describe("the OSS release constants and CLI", () => {
  it("publishes from the draftmesh/draftmesh repository", () => {
    expect(REPO_SLUG).toBe("draftmesh/draftmesh");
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

  it("refuses the removed deprecation-message subcommand as an unknown one", () => {
    const run = spawnSync(process.execPath, [resolve("scripts/npm-release-plan.mjs"), "deprecation-message"], { encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("Usage:");
    expect(run.stderr).not.toContain("deprecation-message");
  });
});

describe("npm-publish.yml", () => {
  const WORKFLOW = resolve(".github/workflows/npm-publish.yml");
  const text = readFileSync(WORKFLOW, "utf8");
  type Step = { uses?: string; run?: string; name?: string; with?: Record<string, unknown> };
  type Job = { permissions?: Record<string, string>; steps: Step[] };
  const workflow = parseYaml(text) as { permissions: Record<string, string>; jobs: Record<string, Job> };
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
  // Created by the pkg-build unit (a later wave); allowed by name until it exists.
  const PENDING = new Set(["apps/daemon/test/publish-package.integration.test.ts"]);

  it("pins every action by a 40-hex commit sha", () => {
    const uses = steps.flatMap((step) => (step.uses === undefined ? [] : [step.uses]));
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u);
  });

  it("grants id-token: write to the publish job alone, and contents: read at the top", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    const minting = Object.entries(workflow.jobs)
      .filter(([, job]) => job.permissions?.["id-token"] === "write")
      .map(([name]) => name);
    expect(minting).toEqual(["publish"]);
  });

  it("runs package suites that all exist (or are the one pending pkg-build file), including the release tests", () => {
    const suites = steps.find((step) => step.name === "Package suites");
    expect(suites?.run).toBeDefined();
    const paths = suites!.run!.split(/\s+/u).filter((word) => word.endsWith(".test.ts"));
    expect(paths).toEqual([
      "apps/daemon/test/publish-manifest.test.ts",
      "apps/daemon/test/publish-package.integration.test.ts",
      "apps/daemon/test/bundle-graph.test.ts",
      "test/scripts/npm-package-smoke.test.ts",
      "test/scripts/npm-release-plan.test.ts",
      "test/scripts/release-npm.test.ts",
    ]);
    for (const path of paths) expect(existsSync(resolve(path)) || PENDING.has(path), path).toBe(true);
  });

  it("builds with pnpm build:package, stamping the commit", () => {
    const build = steps.find((step) => step.run?.trim() === "pnpm build:package") as (Step & { env?: Record<string, string> }) | undefined;
    expect(build).toBeDefined();
    expect(build!.env?.DRAFTMESH_BUILD_COMMIT).toBe("${{ github.sha }}");
    expect(text).not.toContain("--filter @draftmesh/daemon build");
  });

  it("sets up Node 24.11.0 in every job", () => {
    const setups = steps.filter((step) => step.uses?.startsWith("actions/setup-node@"));
    expect(setups).toHaveLength(Object.keys(workflow.jobs).length);
    for (const step of setups) expect(step.with?.["node-version"]).toBe("24.11.0");
  });

  it("names no private repository, retired package or DraftMesh host", () => {
    expect(text).not.toContain("Gordo" + "Labs");
    expect(text).not.toContain("draftmesh" + "_storage");
    expect(text).not.toContain("draftmesh" + "-mcp");
    expect(text).not.toMatch(new RegExp("[\\w.-]*\\.draftmesh\\.com", "u"));
  });
});
