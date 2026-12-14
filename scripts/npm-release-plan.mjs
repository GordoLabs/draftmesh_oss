#!/usr/bin/env node

// The decisions behind .github/workflows/npm-publish.yml, kept here as pure
// functions so they are tested rather than buried in YAML expressions.
//
// One package, `draftmesh` (the self-hosted server, CLI and web app), versioned
// by apps/daemon/package.json and published from the repository REPO_SLUG.
// Other workspace manifests carry internal version numbers that never gate a
// release.
//
// The workflow is inert until the owner configures npm trusted publishers and
// the two GitHub Environments (npm-dev, npm-latest), and a push run plans a
// channel only when that channel's repository variable arms it. Nothing here
// holds or reads an npm credential: the CLI below only runs `npm view`.
//
//   node scripts/npm-release-plan.mjs plan              # the `plan` job: writes `channels` to $GITHUB_OUTPUT
//   node scripts/npm-release-plan.mjs set-version <v>   # write <v> into the draftmesh workspace manifest (dev builds)
//   node scripts/npm-release-plan.mjs decide <pkg> <v>  # publish | skip, or exit 1 naming the other gitHead
//   node scripts/npm-release-plan.mjs tag-ready <v>     # exit 0 once draftmesh@<v> carries $GITHUB_SHA (waits up to TAG_WAIT_MS)
//   node scripts/npm-release-plan.mjs checkout-guard    # exit 1 when this checkout is a git worktree or under .claude/worktrees/
//
// Exit 0 = decided · 1 = refused (the reason on stderr) · 2 = usage error.

import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The published packages: `draftmesh` alone. */
export const PACKAGES = /** @type {const} */ (["draftmesh"]);

/** Workspace manifest per published package. */
export const MANIFEST_PATHS = {
  draftmesh: "apps/daemon/package.json",
};

/**
 * The GitHub repository that publishes `draftmesh` (owner/name). npm trusted
 * publishing names this exact repository; `release-npm.sh` opens its bump PR
 * against it.
 */
export const REPO_SLUG = "GordoLabs/draftmesh_oss";

/**
 * The first open-source draftmesh version. Every plan, on every channel and
 * from either trigger, refuses a manifest below it (no 0.x release, dev or
 * latest).
 */
export const FIRST_OSS_VERSION = "1.0.0";

/** -1, 0 or 1 for two stable X.Y.Z versions. */
function compareStable(/** @type {string} */ a, /** @type {string} */ b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  }
  return 0;
}

/**
 * Why this checkout must not build or publish, or null. A publish never runs
 * from a git worktree (#672: the primary checkout only) or from anything under
 * `.claude/worktrees/`, which is where agent sessions put theirs.
 *
 * @param {{ root: string, gitDir: string, commonDir: string, dotGitIsDirectory?: boolean }} input
 *   `gitDir` / `commonDir` as `git rev-parse --absolute-git-dir` and the
 *   resolved `--git-common-dir` print them (run with every GIT_* variable
 *   removed); `dotGitIsDirectory` whether `<root>/.git` is a real directory.
 * @returns {string | null}
 */
export function checkoutRefusal({ root, gitDir, commonDir, dotGitIsDirectory = true }) {
  const normalized = (/** @type {string} */ path) => path.replaceAll("\\", "/").replace(/\/+$/u, "");
  if (/(^|\/)\.claude\/worktrees(\/|$)/u.test(normalized(root))) {
    return `refusing to build or publish from ${root}: it is under .claude/worktrees/`;
  }
  // A worktree's .git is a FILE pointing at the common directory. Checked on
  // disk, so GIT_DIR / GIT_COMMON_DIR in the environment cannot talk past it.
  if (!dotGitIsDirectory) {
    return `refusing to build or publish from ${root}: its .git is not a directory (a git worktree); use the primary checkout`;
  }
  if (normalized(gitDir) !== normalized(commonDir)) {
    return `refusing to build or publish from a git worktree (${gitDir}); use the primary checkout`;
  }
  return null;
}

const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const SHA = /^[0-9a-f]{40}$/u;

/**
 * D4: `X.Y.(Z+1)-dev.<run>.g<sha7>` — above the current stable, below the next
 * one, ordered by run number, and identical on a re-run of the same run.
 *
 * @param {string} base the manifest's stable `X.Y.Z`
 * @param {number} runNumber `github.run_number`
 * @param {string} sha the full commit sha
 */
export function devVersion(base, runNumber, sha) {
  const match = STABLE.exec(base);
  if (match === null) throw new Error(`manifest version ${JSON.stringify(base)} is not a stable X.Y.Z`);
  if (!Number.isSafeInteger(runNumber) || runNumber < 1) throw new Error(`run number ${runNumber} is not a positive integer`);
  if (!SHA.test(sha)) throw new Error(`${JSON.stringify(sha)} is not a full lowercase commit sha`);
  // The `g` keeps an all-digit short sha a valid identifier (no leading zero
  // rule applies to alphanumerics) and marks it as a git hash.
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}-dev.${runNumber}.g${sha.slice(0, 7)}`;
}

/** How long `tag-ready` waits for npm to serve a version it just accepted. */
export const TAG_WAIT_MS = 600_000;

const sleepSync = (/** @type {number} */ ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * The tag job's gate. npm answers a publish before its registry serves the
 * version ("may take a few minutes to become available"), and the tag job
 * starts seconds later, so an absent version is waited for; one published
 * from another commit refuses at once.
 *
 * @param {{
 *   version: string,
 *   sha: string,
 *   published: (pkg: string, version: string) => { gitHead: string | null } | null,
 *   waitMs?: number,
 *   pollMs?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => unknown,
 * }} input
 * @returns {string | null} null when every package carries `sha`, else why not
 */
export function tagReady({ version, sha, published, waitMs = TAG_WAIT_MS, pollMs = 15_000, now = Date.now, sleep = sleepSync }) {
  const deadline = now() + waitMs;
  for (const pkg of PACKAGES) {
    for (;;) {
      const decision = publishDecision({ pkg, version, sha, published: published(pkg, version) });
      if (decision.action === "skip") break;
      if (decision.action === "fail") return decision.message;
      if (now() >= deadline) return `${pkg}@${version} is still not on npm after ${waitMs / 1000}s`;
      sleep(pollMs);
    }
  }
  return null;
}

/**
 * D4's never-reuse rule, made re-run safe: a version already published from
 * THIS commit is skipped, so a re-run of a run that already published
 * publishes nothing (the resume is idempotent).
 *
 * @param {{ pkg: string, version: string, sha: string, published: { gitHead: string | null } | null }} input
 *   `published` is null when the version is absent from npm.
 * @returns {{ action: "publish" } | { action: "skip" } | { action: "fail", message: string }}
 */
export function publishDecision({ pkg, version, sha, published }) {
  if (published === null) return { action: "publish" };
  if (published.gitHead === sha) return { action: "skip" };
  return {
    action: "fail",
    message: `${pkg}@${version} was already published from ${published.gitHead ?? "an unknown commit"}, not ${sha}; bump instead`,
  };
}

/**
 * @typedef {{ channel: "dev" | "latest", version: string, tag: "dev" | "latest" }} PlannedChannel
 * @typedef {{
 *   event: "push" | "workflow_dispatch",
 *   ref: string,
 *   sha: string,
 *   runNumber: number,
 *   dispatchChannel?: string,
 *   armed: { dev: boolean, latest: boolean },
 *   onMain: boolean,
 *   manifests: { draftmesh: string },
 *   previousManifests: { draftmesh: string | null } | null,
 *   published: (pkg: string, version: string) => { gitHead: string | null } | null,
 * }} PlanInput
 */

/**
 * D1/D5: which channels this run publishes. A push plans a channel only when
 * its repository variable arms it; a dispatch plans exactly the channel it
 * names. Every refusal is reported, so a run that plans nothing says why.
 *
 * @param {PlanInput} input
 * @returns {{ channels: PlannedChannel[], notes: string[] }}
 * @throws when the manifest is below FIRST_OSS_VERSION (any channel), or a
 *   dispatch names a channel its arm variable does not arm
 */
export function planChannels(input) {
  const notes = [];
  const { event, ref, sha } = input;
  if (!SHA.test(sha)) throw new Error(`${JSON.stringify(sha)} is not a full lowercase commit sha`);

  /** @type {Array<"dev" | "latest">} */
  let wanted;
  if (event === "workflow_dispatch") {
    if (input.dispatchChannel !== "dev" && input.dispatchChannel !== "latest") {
      throw new Error(`dispatch channel ${JSON.stringify(input.dispatchChannel)} is neither dev nor latest`);
    }
    // A dispatch honours the same arm as a push: an unarmed channel is never
    // published, however it is asked for.
    if (!input.armed[input.dispatchChannel]) {
      throw new Error(
        `refused: ${input.dispatchChannel} is not armed (set NPM_${input.dispatchChannel.toUpperCase()}_PUBLISH_ENABLED=true to allow a ${input.dispatchChannel} publish, by push or by dispatch)`
      );
    }
    wanted = [input.dispatchChannel];
  } else if (event === "push") {
    wanted = /** @type {const} */ (["dev", "latest"]).filter((channel) => {
      if (!input.armed[channel]) notes.push(`${channel}: not armed for push runs`);
      return input.armed[channel];
    });
  } else {
    throw new Error(`event ${JSON.stringify(event)} is neither push nor workflow_dispatch`);
  }
  if (wanted.length === 0) return { channels: [], notes };

  // D5: only a commit on main is ever published, from either trigger.
  if (ref !== "refs/heads/main" || !input.onMain) {
    notes.push(`refused: ${ref} at ${sha} is not on main`);
    return { channels: [], notes };
  }
  const daemon = input.manifests.draftmesh;
  if (!STABLE.test(daemon)) {
    notes.push(`refused: manifest version ${daemon} is not a stable X.Y.Z`);
    return { channels: [], notes };
  }
  // The freeze, enforced: below the first open-source version nothing is
  // planned, not even a dev build (it would be 0.x on npm).
  if (compareStable(daemon, FIRST_OSS_VERSION) < 0) {
    throw new Error(
      `refused: apps/daemon/package.json is ${daemon}, below ${FIRST_OSS_VERSION}; publishing is frozen until the ${FIRST_OSS_VERSION} release PR (no 0.x release, dev or latest)`
    );
  }

  /** @param {string} version */
  const blockedBy = (version) => {
    for (const pkg of PACKAGES) {
      const decision = publishDecision({ pkg, version, sha, published: input.published(pkg, version) });
      if (decision.action === "fail") return decision.message;
    }
    return null;
  };

  /** @type {PlannedChannel[]} */
  const channels = [];
  for (const channel of wanted) {
    if (channel === "latest") {
      // A push plans latest only on the commit that CHANGED the version, so a
      // code PR merged while a bump's publish is pending neither races it nor
      // trips the gitHead check. A dispatch is the deliberate override.
      if (event === "push") {
        const previous = input.previousManifests;
        const changed =
          previous === null || PACKAGES.some((pkg) => previous[pkg] !== input.manifests[pkg]);
        if (!changed) {
          notes.push(`latest: ${daemon} is not a version change in this commit`);
          continue;
        }
      }
      const blocked = blockedBy(daemon);
      if (blocked !== null) {
        notes.push(`latest refused: ${blocked}`);
        continue;
      }
      channels.push({ channel, version: daemon, tag: "latest" });
    } else {
      const version = devVersion(daemon, input.runNumber, sha);
      const blocked = blockedBy(version);
      if (blocked !== null) {
        notes.push(`dev refused: ${blocked}`);
        continue;
      }
      channels.push({ channel, version, tag: "dev" });
    }
  }
  return { channels, notes };
}

// --- CLI: the I/O around the pure functions above -----------------------------

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** @param {string} file */
function readManifestVersion(file) {
  return JSON.parse(readFileSync(join(repoRoot, file), "utf8")).version;
}

/** @param {string} rev @param {string} file */
function manifestVersionAt(rev, file) {
  try {
    const text = execFileSync("git", ["show", `${rev}:${file}`], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return JSON.parse(text).version;
  } catch {
    return null;
  }
}

/** @param {string} pkg @param {string} version */
function npmPublished(pkg, version) {
  let out;
  try {
    out = execFileSync("npm", ["view", `${pkg}@${version}`, "version", "gitHead", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    // E404 is "no such package", which is absent too; anything else (network,
    // auth) must refuse rather than read as "not published yet".
    const stderr = String(/** @type {{ stderr?: unknown }} */ (error).stderr ?? "");
    if (/E404/u.test(stderr)) return null;
    throw error;
  }
  // An absent version of an existing package prints nothing at all.
  if (out === "") return null;
  const parsed = JSON.parse(out);
  if (typeof parsed !== "object" || parsed === null || parsed.version !== version) return null;
  return { gitHead: typeof parsed.gitHead === "string" ? parsed.gitHead : null };
}

function isOnMain(sha) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, "origin/main"], { cwd: repoRoot, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** @param {string} name */
function env(name) {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

/** @param {string[]} argv */
function main(argv) {
  const [command, ...rest] = argv;
  if (command === "plan") {
    const sha = env("GITHUB_SHA");
    const manifests = { draftmesh: readManifestVersion(MANIFEST_PATHS.draftmesh) };
    const previousDaemon = manifestVersionAt(`${sha}^`, MANIFEST_PATHS.draftmesh);
    const { channels, notes } = planChannels({
      event: /** @type {"push" | "workflow_dispatch"} */ (env("GITHUB_EVENT_NAME")),
      ref: env("GITHUB_REF"),
      sha,
      runNumber: Number(env("GITHUB_RUN_NUMBER")),
      dispatchChannel: process.env.INPUT_CHANNEL,
      armed: {
        dev: process.env.NPM_DEV_PUBLISH_ENABLED === "true",
        latest: process.env.NPM_LATEST_PUBLISH_ENABLED === "true",
      },
      onMain: isOnMain(sha),
      manifests,
      previousManifests: previousDaemon === null ? null : { draftmesh: previousDaemon },
      published: npmPublished,
    });
    for (const note of notes) process.stderr.write(`${note}\n`);
    const json = JSON.stringify(channels);
    process.stdout.write(`${json}\n`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `channels=${json}\n`);
    return 0;
  }
  if (command === "set-version" && rest.length === 1) {
    for (const file of Object.values(MANIFEST_PATHS)) {
      const path = join(repoRoot, file);
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.version = rest[0];
      writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    return 0;
  }
  if (command === "decide" && rest.length === 2) {
    const [pkg, version] = /** @type {[string, string]} */ (rest);
    const decision = publishDecision({ pkg, version, sha: env("GITHUB_SHA"), published: npmPublished(pkg, version) });
    if (decision.action === "fail") {
      process.stderr.write(`${decision.message}\n`);
      return 1;
    }
    process.stdout.write(`${decision.action}\n`);
    return 0;
  }
  if (command === "tag-ready" && rest.length === 1) {
    const refusal = tagReady({ version: /** @type {string} */ (rest[0]), sha: env("GITHUB_SHA"), published: npmPublished });
    if (refusal !== null) {
      process.stderr.write(`${refusal}; not tagging\n`);
      return 1;
    }
    return 0;
  }
  if (command === "checkout-guard" && rest.length === 0) {
    // GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE and friends would let git
    // describe another checkout than the one this script sits in.
    const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const git = (/** @type {string[]} */ args) =>
      execFileSync("git", args, { cwd: repoRoot, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    let dotGitIsDirectory = false;
    try {
      const stat = lstatSync(join(repoRoot, ".git"));
      dotGitIsDirectory = stat.isDirectory() && !stat.isSymbolicLink();
    } catch {
      // absent: not a checkout this script may publish from
    }
    const refusal = checkoutRefusal({
      dotGitIsDirectory,
      root: realpathSync(repoRoot),
      gitDir: realpathSync(git(["rev-parse", "--absolute-git-dir"])),
      commonDir: realpathSync(resolve(repoRoot, git(["rev-parse", "--git-common-dir"]))),
    });
    if (refusal !== null) {
      process.stderr.write(`${refusal}\n`);
      return 1;
    }
    return 0;
  }
  process.stderr.write("Usage: npm-release-plan.mjs plan | set-version <v> | decide <pkg> <v> | tag-ready <v> | checkout-guard\n");
  return 2;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
