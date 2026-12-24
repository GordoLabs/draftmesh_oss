// Keeping a server on a branch: deploy/ci/pipeline.sh (what it writes for every choice, what it
// refuses) and scripts/ci/update.sh, run against real git repositories with a stub docker.
// Docker-free. `woodpecker-cli lint` checks the syntax (deploy/ci/README.md).
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { REPO_ROOT, hostedIdentifierFindings, readRepoFile } from "../helpers/doc-claims.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "dm-ci-pipeline-"));
  roots.push(root);
  return root;
};
function put(root: string, file: string, text: string, mode = 0o644) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
  chmodSync(join(root, file), mode);
}

type Step = { name: string; image: string; privileged?: boolean; when?: { event: string[] }[]; environment: Record<string, unknown>; commands: string[] };
type Pipeline = { when: Record<string, string>[]; concurrency: unknown; steps: Step[] };
const UPSTREAM = "https://git.example.com/them/draftmesh.git";
const SETTINGS = { SOURCE: UPSTREAM, BRANCH: "main", IMAGE: "registry.example.com/draftmesh" };

function render(over: Record<string, string> = {}, { cloud = "aws", environment = "staging", before = (_root: string) => {} } = {}) {
  const root = temp();
  put(root, `deploy/environments/${cloud}/${environment}.ci`, `# a comment\n\n${Object.entries({ ...SETTINGS, ...over }).map(([k, v]) => `${k}=${v}`).join("\n")}`);
  before(root);
  const r = spawnSync(join(REPO_ROOT, "deploy/ci/pipeline.sh"), [cloud, environment, root], { encoding: "utf8" });
  const file = join(root, `.woodpecker/deploy-${environment}.yml`);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  return { ...r, root, text, doc: parse(text, { merge: true }) as Pipeline };
}
const step = (doc: Pipeline, name: string) => doc.steps.find((s) => s.name === name)!;

const DEPLOYMENT = { event: "deployment", evaluate: 'CI_PIPELINE_DEPLOY_TARGET == "staging"' };
const CRON = { event: "cron", cron: "deploy-staging" };
const OWN_PUSH = { event: "push", branch: "main" };
const ANY_PUSH = { event: "push", evaluate: "CI_COMMIT_BRANCH == CI_REPO_DEFAULT_BRANCH" };
const OWN_RUN = { ...OWN_PUSH, event: "manual" };
const ANY_RUN = { ...ANY_PUSH, event: "manual" };

describe("deploy/ci/pipeline.sh", () => {
  it.each([
    ["self", "schedule", [DEPLOYMENT, OWN_PUSH, OWN_RUN, CRON], ["deployment", "cron"]],
    ["self", "commit", [DEPLOYMENT, OWN_PUSH, OWN_RUN, CRON], ["deployment", "cron"]],
    ["self", "manual", [DEPLOYMENT, OWN_PUSH, OWN_RUN], ["deployment"]],
    [UPSTREAM, "schedule", [DEPLOYMENT, ANY_PUSH, ANY_RUN, CRON], ["deployment", "cron"]],
    [UPSTREAM, "commit", [DEPLOYMENT, ANY_PUSH, ANY_RUN, CRON], ["deployment", "cron"]],
    [UPSTREAM, "manual", [DEPLOYMENT, ANY_PUSH, ANY_RUN], ["deployment"]],
  ])("SOURCE=%s UPDATE=%s: starts on the right events, and never deploys on a push", (SOURCE, UPDATE, when, deploys) => {
    const { doc, status, stderr } = render({ SOURCE, UPDATE });
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(doc.when).toEqual(when);
    expect(doc.steps.map((s) => s.commands)).toEqual(["fetch", "build", "check", "deploy"].map((p) => [`scripts/ci/update.sh ${p}`]));
    for (const name of ["check", "deploy"]) expect(step(doc, name).when, name).toEqual([{ event: deploys }]);
    for (const name of ["fetch", "build"]) expect(step(doc, name).when, name).toBeUndefined();
    expect(doc.concurrency).toEqual({ group: "deploy-staging", limit: 1 });
    for (const s of doc.steps) expect(s.environment, s.name).toMatchObject({ SOURCE, BRANCH: "main", IMAGE: SETTINGS.IMAGE });
  });

  it("updates on a schedule unless told otherwise, and says what to set up", () => {
    const { doc, stdout } = render({ SCHEDULE: "30 4 * * 1" });
    expect(doc.when).toContainEqual(CRON);
    expect(stdout).toContain("name deploy-staging, branch (the default), schedule 30 4 * * 1");
    expect(render().stdout).toContain("schedule 0 3 * * *");
    expect(render({ SOURCE: "self", BRANCH: "release/1.2" }).stdout).toContain("branch release/1.2, schedule");
    expect(render({ UPDATE: "commit" }).stdout).toContain("schedule @every 15m");
    expect(render({ UPDATE: "manual" }).stdout).not.toContain("Cron:");
    expect(stdout).toContain("Still missing: deploy/environments/aws/staging.tfvars");
  });

  it("gives each step only its own secrets, by the environment's name", () => {
    const secrets = (s: Step) => Object.values(s.environment).flatMap((v) => (typeof v === "object" ? [(v as { from_secret: string }).from_secret] : []));
    for (const cloud of ["aws", "digitalocean"]) {
      const { doc, stdout } = render({}, { cloud, environment: "production" });
      expect(secrets(step(doc, "fetch"))).toEqual([]);
      expect(secrets(step(doc, "build"))).toEqual(["registry_user", "registry_password"]);
      expect(secrets(step(doc, "check"))).toEqual([]);
      const wanted = ["production_state_access_key_id", "production_state_secret_access_key", "production_extra_env"];
      if (cloud === "digitalocean") wanted.unshift("production_digitalocean_token");
      expect(secrets(step(doc, "deploy"))).toEqual(wanted);
      for (const s of wanted) expect(stdout).toContain(s);
      expect(step(doc, "deploy").environment).toMatchObject({ CLOUD: cloud, ENVIRONMENT: "production" });
    }
  });

  it("uses the images the other pipelines pin, and only the build is privileged", () => {
    const pinned = ["image", "deploy"].map((p) => readRepoFile(`deploy/ci/pipelines/${p}.yml`)).join("\n");
    const { doc, text } = render();
    for (const s of doc.steps) {
      expect(s.image).toMatch(/@sha256:[0-9a-f]{64}$/);
      expect(pinned, s.name).toContain(s.image);
      expect(s.privileged === true, s.name).toBe(s.name === "build");
    }
    expect(hostedIdentifierFindings(".woodpecker/deploy-staging.yml", text)).toEqual([]);
  });

  it("keeps a branch that looks like a number a branch, and brings the script along", () => {
    const { doc, root } = render({ SOURCE: "self", BRANCH: "1.10" });
    expect(doc.when[1]).toEqual({ event: "push", branch: "1.10" });
    expect(step(doc, "fetch").environment.BRANCH).toBe("1.10");
    expect(readFileSync(join(root, "scripts/ci/update.sh"), "utf8")).toBe(readRepoFile("scripts/ci/update.sh"));
  });

  it.each([
    [{ SOURCE: "git@git.example.com:them/draftmesh.git" }, "SOURCE must be self or the https URL"],
    [{ SOURCE: "https://user:token@git.example.com/x.git" }, "may not hold a user name"],
    [{ SOURCE: 'https://git.example.com/x"' }, "SOURCE has a character"],
    [{ SOURCE: "" }, "SOURCE must be self"],
    [{ BRANCH: "" }, "BRANCH must be"],
    [{ BRANCH: "main; id" }, "BRANCH must be"],
    [{ BRANCH: "$(id)" }, "BRANCH must be"],
    [{ BRANCH: "a..b" }, "BRANCH must be"],
    [{ BRANCH: "--upload-pack=id" }, "BRANCH must be"],
    [{ IMAGE: "you/draftmesh" }, "start with the registry"],
    [{ IMAGE: "draftmesh" }, "start with the registry"],
    [{ IMAGE: "registry.example.com/draftmesh:1.2.3" }, "may not have a tag"],
    [{ IMAGE: "registry.example.com/You/draftmesh" }, "lower-case"],
    [{ UPDATE: "always" }, "UPDATE must be"],
    [{ SCHEDULE: "0 3 * * *;" }, "SCHEDULE must be"],
    [{ BRNACH: "main" }, "not a setting"],
  ])("refuses %j and writes nothing", (over, message) => {
    const r = render(over as Record<string, string>);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(existsSync(join(r.root, ".woodpecker"))).toBe(false);
  });

  it("says what to clean up when the environment moves, and never takes another cloud's pipeline", () => {
    const r = render({ SOURCE: "self" });
    const again = (cloud: string, branch: string) => {
      put(r.root, `deploy/environments/${cloud}/staging.ci`, `SOURCE=self\nBRANCH=${branch}\nIMAGE=${SETTINGS.IMAGE}\n`);
      return spawnSync(join(REPO_ROOT, "deploy/ci/pipeline.sh"), [cloud, "staging", r.root], { encoding: "utf8" });
    };
    expect(again("aws", "main").stdout).not.toContain("followed something else");
    expect(again("aws", "release/1.0").stdout).toContain("Delete .woodpecker/deploy-staging.yml on the branch main.");
    const file = join(r.root, ".woodpecker/deploy-staging.yml");
    const text = readFileSync(file, "utf8");
    const other = again("digitalocean", "main");
    expect(other.status).toBe(1);
    expect(other.stderr).toContain("another name");
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it.each([
    [UPSTREAM, UPSTREAM, null],
    ["self", UPSTREAM, "If main is not your repository's default branch, delete .woodpecker/deploy-staging.yml on main."],
    [UPSTREAM, "self", "If release/1.0 is not your repository's default branch, delete .woodpecker/deploy-staging.yml on the default branch."],
  ])("moving from %s to %s never asks to delete the file it just wrote", (from, to, message) => {
    const r = render({ SOURCE: from });
    put(r.root, "deploy/environments/aws/staging.ci", `SOURCE=${to}\nBRANCH=release/1.0\nIMAGE=${SETTINGS.IMAGE}\n`);
    const { stdout } = spawnSync(join(REPO_ROOT, "deploy/ci/pipeline.sh"), ["aws", "staging", r.root], { encoding: "utf8" });
    expect(stdout).toContain("followed something else before");
    if (message) expect(stdout).toContain(message);
    else expect(stdout).not.toMatch(/delete/i);
  });

  it("works through a link to the folder", () => {
    const { root } = render();
    cpSync(join(REPO_ROOT, "deploy/ci/pipeline.sh"), join(root, "deploy/ci/pipeline.sh"));
    symlinkSync(root, join(root, "link"));
    const r = spawnSync("sh", [join(root, "deploy/ci/pipeline.sh"), "aws", "staging", join(root, "link")], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  });

  it("refuses to stand beside deploy.yml, and an environment without settings", () => {
    expect(render({}, { before: (root) => put(root, ".woodpecker/deploy.yml", "") }).stderr).toContain("remove it first");
    expect(render({}, { before: (root) => rmSync(join(root, "deploy"), { recursive: true }) }).stderr).toContain("no deploy/environments/aws/staging.ci");
    expect(render({}, { cloud: "gcp" }).stderr).toContain("deploy/ci/pipeline.sh <aws|digitalocean>");
  });

  it.each(["aws", "digitalocean"])("the %s example is accepted as it is", (cloud) => {
    const example = readRepoFile(`deploy/environments/${cloud}/staging.ci.example`);
    const r = render({}, { cloud, before: (root) => put(root, `deploy/environments/${cloud}/staging.ci`, example) });
    expect(r.stderr).toBe("");
    expect(r.doc.when).toContainEqual(CRON);
  });
});

// --- scripts/ci/update.sh ---------------------------------------------------

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
/** Records the call and whether the code host's token was there to see. */
const recorder = (root: string, name: string) => `#!/bin/sh\necho "${name} $* [\${CI_NETRC_PASSWORD:-}]" >> "${root}/calls"\n`;

/** A source repository with one commit, whose own scripts only record how they were called. */
function sourceRepo(root: string, dir: string) {
  for (const f of ["scripts/ci/run.sh", "scripts/ci/check-image.sh", "deploy/terraform/env.sh"]) put(join(root, dir), f, recorder(root, f), 0o755);
  put(join(root, dir), "deploy/environments/aws/staging.tfvars.example", "");
  git(join(root, dir), "init", "-q", "-b", "main");
  return commitAll(join(root, dir));
}
function commitAll(dir: string) {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "change");
  return git(dir, "rev-parse", "HEAD");
}

function world(source: "self" | "other") {
  const root = temp();
  const head = sourceRepo(root, source === "self" ? "mine" : "theirs");
  const mine = join(root, "mine");
  mkdirSync(join(mine, "scripts/ci"), { recursive: true });
  cpSync(join(REPO_ROOT, "scripts/ci/update.sh"), join(mine, "scripts/ci/update.sh"));
  put(mine, "deploy/environments/aws/staging.tfvars", 'name = "mine"\n');
  put(root, "bin/docker", `#!/bin/sh\ncase "$*" in "manifest inspect "*) grep -qxF "$3" "${root}/registry" 2>/dev/null ;; *) exit 9 ;; esac\n`, 0o755);
  const run = (phase: string, env: Record<string, string> = {}) =>
    spawnSync("sh", [join(mine, "scripts/ci/update.sh"), phase], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, SOURCE: source === "self" ? "self" : join(root, "theirs"), BRANCH: "main",
        IMAGE: "registry.example.com/draftmesh", CLOUD: "aws", ENVIRONMENT: "staging", CI_COMMIT_REF: "refs/heads/main", CI_REPO_DEFAULT_BRANCH: "main", CI_COMMIT_SHA: "f".repeat(40),
        CI_NETRC_PASSWORD: "hidden", ...env,
      },
    });
  const calls = () => (existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n") : []);
  return { root, mine, head, run, calls };
}

describe("scripts/ci/update.sh", () => {
  it.each(["self", "other"] as const)("SOURCE=%s: builds, checks and deploys one commit", (source) => {
    const w = world(source);
    const commit = source === "self" ? "f".repeat(40) : w.head;
    for (const phase of ["fetch", "build", "check", "deploy"]) {
      const r = w.run(phase);
      expect(r.status, r.stderr).toBe(0);
    }
    expect(w.calls()).toEqual([
      `scripts/ci/run.sh --docker scripts/ci/image.sh registry.example.com/draftmesh ${commit} []`,
      `scripts/ci/check-image.sh registry.example.com/draftmesh:${commit} []`,
      `deploy/terraform/env.sh aws staging deploy -var image=registry.example.com/draftmesh:${commit} -var build_from_git= []`,
    ]);
    const settings = join(w.mine, source === "self" ? "." : ".update/source", "deploy/environments/aws/staging.tfvars");
    expect(readFileSync(settings, "utf8")).toBe('name = "mine"\n');
  });

  it("follows the branch, and builds nothing when the image is there", () => {
    const w = world("other");
    w.run("fetch");
    const moved = commitAll(join(w.root, "theirs"));
    expect(moved).not.toBe(w.head);
    expect(w.run("fetch").stdout).toContain(`main is at ${moved}`);
    expect(w.run("build").status).toBe(0);
    expect(w.calls()).toHaveLength(1);
    put(w.root, "registry", `registry.example.com/draftmesh:${moved}\n`);
    w.run("fetch");
    expect(w.run("build").stdout).toContain("nothing to build");
    expect(w.calls()).toHaveLength(1);
  });

  it("takes a branch, never a tag of the same name, and stops when there is none", () => {
    const w = world("other");
    git(join(w.root, "theirs"), "tag", "release");
    const r = w.run("fetch", { BRANCH: "release" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cannot read the branch release");
    for (const phase of ["build", "check", "deploy"]) {
      const next = w.run(phase);
      expect(next.status, phase).toBe(1);
      expect(next.stderr).toContain("the fetch step has to run first");
    }
    expect(w.calls()).toEqual([]);
  });

  it.each(["refs/pull/7/head", "refs/heads/other", "refs/tags/v1.0.0", ""])("refuses a pipeline that ran for %j", (ref) => {
    for (const source of ["self", "other"] as const) {
      const r = world(source).run("fetch", { CI_COMMIT_REF: ref });
      expect(r.status, source).toBe(1);
      expect(r.stderr).toContain("updated from the branch main");
    }
  });

  it("removes the code host's token in CI, and nobody's own file elsewhere", () => {
    const w = world("other");
    put(w.root, "home/.netrc", "machine git.example.com");
    const netrc = join(w.root, "home/.netrc");
    w.run("fetch", { HOME: join(w.root, "home"), CI: "true" });
    expect(existsSync(netrc)).toBe(true);
    w.run("fetch", { HOME: join(w.root, "home"), CI: "woodpecker" });
    expect(existsSync(netrc)).toBe(false);
  });
});

// --- deploy/ci/server --------------------------------------------------------

describe("deploy/ci/server", () => {
  const compose = readRepoFile("deploy/ci/docker-compose.yml");

  function setup(over: { arch?: string; draftmesh?: boolean } = {}) {
    const root = temp();
    put(root, "ci/settings.env", "CI_DOMAIN='ci.example.com'\n");
    cpSync(join(REPO_ROOT, "deploy/ci/server/setup.sh"), join(root, "ci/setup.sh"));
    put(root, "bin/id", "#!/bin/sh\necho 0\n", 0o755);
    put(root, "bin/uname", `#!/bin/sh\necho ${over.arch ?? "x86_64"}\n`, 0o755);
    put(root, "bin/systemctl", "#!/bin/sh\n", 0o755);
    put(root, "bin/docker", `#!/bin/sh\necho "$*" >> "${root}/calls"\n`, 0o755);
    if (over.draftmesh) mkdirSync(join(root, "draftmesh"));
    const run = () => spawnSync("bash", [join(root, "ci/setup.sh")], { encoding: "utf8", env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, DM_SERVER_DIR: join(root, "draftmesh") } });
    const env = () => readFileSync(join(root, "ci/.env"), "utf8");
    return { root, run, env };
  }

  it("makes the agent's secret once and keeps it when a setting changes", () => {
    const s = setup();
    const r = s.run();
    expect(r.status, r.stderr).toBe(0);
    expect(s.env()).toMatch(/^CI_DOMAIN='ci\.example\.com'\nWOODPECKER_AGENT_SECRET='[0-9a-f]{64}'\n$/);
    const secret = s.env().split("\n")[1];
    put(s.root, "ci/settings.env", "CI_DOMAIN='new.example.com'\n");
    expect(s.run().status).toBe(0);
    expect(s.env()).toBe(`CI_DOMAIN='new.example.com'\n${secret}\n`);
    expect(readFileSync(join(s.root, "calls"), "utf8")).toContain("compose up -d --remove-orphans");
  });

  it.each([
    [{ draftmesh: true }, "needs a machine of its own"],
    [{ arch: "aarch64" }, "build them on x86-64"],
  ])("refuses %j before it starts anything", (over, message) => {
    const s = setup(over);
    const r = s.run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(existsSync(join(s.root, "calls"))).toBe(false);
    if ("draftmesh" in over) expect(existsSync(join(s.root, "ci/settings.env"))).toBe(false);
  });

  it("sets what the compose file asks for, and example settings that exist", () => {
    const main = readRepoFile("deploy/ci/server/main.tf");
    const given = [...main.matchAll(/^\s*"(\w+)='/gm)].map((m) => m[1]);
    for (const [, name] of compose.matchAll(/\$\{(\w+):/g)) expect([...given, "WOODPECKER_AGENT_SECRET"], name).toContain(name);
    const variables = readRepoFile("deploy/ci/server/variables.tf");
    const example = readRepoFile("deploy/ci/server/terraform.tfvars.example");
    for (const [, key] of example.matchAll(/^(?:# )?([a-z_]+)\s*=/gm)) expect(variables, key).toContain(`variable "${key}"`);
    expect(example).not.toMatch(/^oauth_client_secret/m);
    for (const text of [main, variables, example, readRepoFile("deploy/ci/server/setup.sh")]) expect(hostedIdentifierFindings("deploy/ci/server", text)).toEqual([]);
  });
});
