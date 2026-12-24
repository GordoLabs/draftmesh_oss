// Structural checks on the Woodpecker pipelines: .woodpecker/ (this project's own CI: the
// Docker-free default suite, the Docker suite grouping, image pinning, Node versions), the opt-in
// pipelines and server stack in deploy/ci/, and .github/ (CODEOWNERS, dependabot). Docker-free;
// reads files only. `woodpecker-cli lint .woodpecker/` checks the syntax (deploy/ci/README.md).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { NODE_FLOOR } from "../../apps/daemon/publish-manifest.mjs";
import { trackedFiles } from "../../scripts/secret-scan.mjs";
import { hostedIdentifierFindings, REPO_ROOT, readRepoFile } from "../helpers/doc-claims.js";

type When = { event?: string | string[]; branch?: string; ref?: string; matrix?: Record<string, string> };
type Step = {
  name: string;
  image: string;
  commands?: string[];
  privileged?: boolean;
  volumes?: string[];
  environment?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  when?: When[];
};
type Pipeline = {
  when?: When[];
  matrix?: { include?: Record<string, string>[] };
  clone?: Step[];
  steps: Step[];
  concurrency?: { group?: string; limit?: number };
};

function load(dir: string) {
  return readdirSync(join(REPO_ROOT, dir))
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((file) => {
      const path = `${dir}/${file}`;
      const text = readRepoFile(path);
      return { name: file.replace(/\.ya?ml$/, ""), path, text, doc: parseYaml(text) as Pipeline };
    });
}

/** What deploy/ci/pipeline.sh writes in somebody's own copy; test/deploy/ci-pipeline.test.ts covers it. */
const generated = (p: { text: string }) => p.text.startsWith("# Written by deploy/ci/pipeline.sh from deploy/environments/");
const own = load(".woodpecker").filter((p) => !generated(p));
const optIn = load("deploy/ci/pipelines");
const files = trackedFiles(REPO_ROOT);
const pipeline = (name: string) => {
  const found = own.find((p) => p.name === name);
  if (!found) throw new Error(`no .woodpecker/${name}.yml`);
  return found;
};

/** What the server does before parsing: replace `${NAME}` with the matrix value. */
function withMatrix(text: string, vars: Record<string, string>): string {
  return text.replace(/\$\{(\w+)\}/g, (whole, key: string) => vars[key] ?? whole);
}
/** The pipeline once per matrix entry (once when it has none). */
function legs(p: { text: string; doc: Pipeline }): Pipeline[] {
  const include = p.doc.matrix?.include;
  return include ? include.map((vars) => parseYaml(withMatrix(p.text, vars)) as Pipeline) : [p.doc];
}
const commandsOf = (doc: Pipeline): string => doc.steps.flatMap((s) => s.commands ?? []).join("\n");

/** The path filters after `vitest run`. */
function vitestFilters(run: string): string[] {
  return [...run.matchAll(/vitest run((?:[ \t]+[^\s&|;'"]+)+)/g)].flatMap((m) => (m[1] as string).trim().split(/\s+/).filter((t) => !t.startsWith("-")));
}

describe("helpers", () => {
  it("withMatrix replaces known names only", () => {
    expect(withMatrix("a ${X} ${Y} $X", { X: "1" })).toBe("a 1 ${Y} $X");
  });
  it("vitestFilters reads the paths after `vitest run`", () => {
    expect(vitestFilters("x pnpm exec vitest run a.test.ts b.docker.test.ts")).toEqual(["a.test.ts", "b.docker.test.ts"]);
    expect(vitestFilters("sh -c 'build && vitest run a.test.ts'")).toEqual(["a.test.ts"]);
    expect(vitestFilters("pnpm test")).toEqual([]);
  });
});

describe("CI runs on Woodpecker", () => {
  it("has the five pipelines and no GitHub Actions workflow", () => {
    expect(own.map((p) => p.name)).toEqual(["container", "docker-suites", "package", "security", "test"]);
    expect(existsSync(join(REPO_ROOT, ".github", "workflows"))).toBe(false);
  });
});

describe.each([...own, ...optIn].map((p) => [p.path, p] as const))("%s", (_path, p) => {
  const all = legs(p).flatMap((doc) => [...(doc.clone ?? []), ...doc.steps]);

  it("pins every image by digest", () => {
    expect(all.length).toBeGreaterThan(0);
    for (const s of all) expect(s.image, s.name).toMatch(/^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
  });
  it("mounts nothing from the agent's host", () => {
    for (const s of all) expect(s.volumes, s.name).toBeUndefined();
  });
  it("runs a script that exists and is executable in every command", () => {
    for (const s of all) {
      for (const c of s.commands ?? []) {
        const script = c.split(" ")[0] as string;
        expect(statSync(join(REPO_ROOT, script)).mode & 0o111, script).not.toBe(0);
      }
    }
  });
  it("a step is privileged exactly when it starts its own Docker daemon", () => {
    for (const s of all) {
      expect(s.privileged === true, s.name).toBe((s.commands ?? []).some((c) => c.startsWith("scripts/ci/run.sh --docker ")));
    }
  });
  it("names no hosted identifier", () => {
    expect(hostedIdentifierFindings(p.path, p.text)).toEqual([]);
  });
});

describe("the project's own pipelines", () => {
  it("read no secret and publish, push, log in to or deploy nothing", () => {
    for (const p of own) {
      expect(p.text, p.path).not.toMatch(/from_secret/);
      expect(commandsOf(p.doc), p.path).not.toMatch(/npm publish|docker (push|login)|image\.sh|env\.sh|release-npm/);
    }
  });
  it("run on pull requests, and all but security on main and by hand too", () => {
    for (const p of own) {
      const expected = [{ event: "pull_request" }, { event: "push", branch: "main" }, { event: "manual" }];
      expect(p.doc.when, p.path).toEqual(p.name === "security" ? [{ event: "pull_request" }] : expected);
    }
  });
  it("run only the supported Node versions, the lowest being NODE_FLOOR", () => {
    const images = own.flatMap((p) => legs(p).flatMap((d) => d.steps.map((s) => s.image))).filter((i) => i.startsWith("node:"));
    expect(new Set(images.map((i) => /^node:([\d.]+)-/.exec(i)?.[1]))).toEqual(new Set([NODE_FLOOR, "26"]));
  });
  it("use one digest per image tag", () => {
    const digests = new Map<string, Set<string>>();
    for (const p of [...own, ...optIn]) {
      for (const s of legs(p).flatMap((d) => d.steps)) {
        const [tag, digest] = s.image.split("@") as [string, string];
        digests.set(tag, (digests.get(tag) ?? new Set()).add(digest));
      }
    }
    for (const [tag, set] of digests) expect(set.size, tag).toBe(1);
  });
});

describe("test.yml", () => {
  const p = pipeline("test");
  it("covers the floor and the Active LTS, with the image matching the version", () => {
    const include = p.doc.matrix?.include ?? [];
    expect(include.map((i) => i.NODE_VERSION)).toEqual([NODE_FLOOR, "26"]);
    for (const i of include) expect(i.NODE_IMAGE).toMatch(new RegExp(`^node:${i.NODE_VERSION}-`));
  });
  it("runs without Docker, typechecks on the floor only, and scans for identifiers", () => {
    const step = (name: string) => p.doc.steps.find((s) => s.name === name);
    expect(step("test")?.commands).toEqual(["scripts/ci/run.sh pnpm test"]);
    expect(step("test")?.environment?.VITEST_MAX_WORKERS).toBe("2");
    expect(step("typecheck")?.commands).toEqual(["scripts/ci/run.sh pnpm typecheck"]);
    expect(step("typecheck")?.when?.[0]?.matrix).toEqual({ NODE_VERSION: NODE_FLOOR });
    expect(step("identifier-scan")?.commands).toEqual(["scripts/ci/run.sh node scripts/secret-scan.mjs --kinds identifier"]);
  });
  it("run.sh refuses a reachable Docker daemon unless asked for one", () => {
    const run = readRepoFile("scripts/ci/run.sh");
    expect(run).toMatch(/\[ ! -e \/var\/run\/docker\.sock \] \|\| die/);
    expect(run).toMatch(/\[ -z "\$\{DOCKER_HOST:-\}" \] \|\| die/);
  });
});

describe("the Docker suites", () => {
  it("cover every .docker.test.ts file exactly once", () => {
    const dockerFiles = files.filter((f) => f.endsWith(".docker.test.ts")).sort();
    const named = [...legs(pipeline("docker-suites")), pipeline("container").doc].flatMap((d) => vitestFilters(commandsOf(d))).sort();
    expect(dockerFiles.length).toBeGreaterThan(0);
    expect(named).toEqual(dockerFiles);
  });
  it("the container suite runs against the image the step built", () => {
    const step = pipeline("container").doc.steps.at(-1);
    expect(step?.environment?.DM_TEST_CONTAINER_IMAGE).toBe("draftmesh:ci");
    expect(step?.commands?.[0]).toMatch(/docker build -t draftmesh:ci --build-arg DRAFTMESH_BUILD_COMMIT="\$CI_COMMIT_SHA" \. &&/);
  });
});

describe("package.yml", () => {
  it("builds with the commit stamp, packs, and smokes that tarball with the optional packages", () => {
    expect(commandsOf(pipeline("package").doc)).toContain('scripts/ci/package.sh "$CI_COMMIT_SHA" "$CI_PIPELINE_NUMBER"');
    const script = readRepoFile("scripts/ci/package.sh");
    const order = ["set-version", 'DRAFTMESH_BUILD_COMMIT="$commit" pnpm build:package', "npm pack apps/daemon/dist", "npm-package-smoke.mjs --channel dev"].map((k) => script.indexOf(k));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(script).toContain("--with-optional");
    expect(script).not.toMatch(/npm publish/);
  });
});

describe("security.yml", () => {
  const p = pipeline("security");
  it("audits production dependencies", () => {
    expect(p.text).toMatch(/pnpm audit --prod --audit-level=high/);
  });
  it("clones full history and the target branch, and fails rather than scan an unknown range", () => {
    expect(p.doc.clone?.[0]?.settings).toEqual({ partial: false, depth: 0, "fetch-target-branch": true });
    const script = readRepoFile("scripts/ci/secret-scan.sh");
    expect(script).toMatch(/--config \.gitleaks\.toml/);
    expect(script).toMatch(/merge-base "refs\/remotes\/origin\/\$target" HEAD\)" \|\| \{/);
    expect(existsSync(join(REPO_ROOT, ".gitleaks.toml"))).toBe(true);
  });
});

describe("the opt-in deployment pipelines", () => {
  const image = optIn.find((p) => p.name === "image")!;
  const deploy = optIn.find((p) => p.name === "deploy")!;
  it("never run on a pull request, and deploy only when someone asks", () => {
    expect(image.doc.when).toEqual([{ event: "push", branch: "main" }, { event: "tag", ref: "refs/tags/v*" }]);
    expect(deploy.doc.when).toEqual([{ event: "deployment" }]);
    expect(deploy.doc.concurrency).toEqual({ group: "deploy-${CI_PIPELINE_DEPLOY_TARGET}", limit: 1 });
  });
  it("take every secret of a deployment by the environment's name", () => {
    const secrets = [...deploy.text.matchAll(/^\s*from_secret: (.+)$/gm)].map((m) => m[1] as string);
    expect(secrets).toHaveLength(4);
    for (const s of secrets) expect(s).toMatch(/^\$\{CI_PIPELINE_DEPLOY_TARGET\}_[a-z_]+$/);
  });
  it("deploy the image name image.yml pushes", () => {
    for (const s of deploy.doc.steps) expect(s.environment?.IMAGE, s.name).toBe(image.doc.steps[0]?.environment?.IMAGE);
  });
  it("check that the image can be pulled before the server is replaced", () => {
    expect(deploy.doc.steps.map((s) => s.commands?.[0]?.split(" ")[0])).toEqual(["scripts/ci/check-image.sh", "deploy/terraform/env.sh"]);
  });
});

describe("deploy/ci/docker-compose.yml", () => {
  const text = readRepoFile("deploy/ci/docker-compose.yml");
  const services = (parseYaml(text) as { services: Record<string, { image: string; environment?: Record<string, string>; ports?: string[] }> }).services;
  it("pins its images, keeps sign-in closed and forks behind approval", () => {
    for (const [name, s] of Object.entries(services)) expect(s.image, name).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(services.server?.environment?.WOODPECKER_OPEN).toBe("false");
    expect(services.server?.environment?.WOODPECKER_DEFAULT_APPROVAL_MODE).toBe("${WOODPECKER_DEFAULT_APPROVAL_MODE:-forks}");
    expect(services.server?.ports).toBeUndefined();
    // Compose reads `NAME=   # note` as the value "# note", which would defeat the :? checks.
    expect(readRepoFile("deploy/ci/.env.example")).not.toMatch(/^\w+=.*#/m);
  });
  it("names no hosted identifier", () => {
    for (const f of ["docker-compose.yml", ".env.example", "README.md"]) expect(hostedIdentifierFindings(`deploy/ci/${f}`, readRepoFile(`deploy/ci/${f}`))).toEqual([]);
  });
});

describe("CODEOWNERS", () => {
  const text = readFileSync(join(REPO_ROOT, ".github", "CODEOWNERS"), "utf8");
  const entries = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(/\s+/));

  it("every pattern path exists, and the pipelines and their scripts are owned", () => {
    const patterns = entries.map(([p]) => p as string);
    for (const p of patterns) expect(existsSync(join(REPO_ROOT, p.replace(/^\//, ""))), p).toBe(true);
    expect(patterns).toEqual(expect.arrayContaining(["/.woodpecker/", "/scripts/ci/", "/deploy/"]));
  });
  it("every entry is owned by @GordoLabs alone", () => {
    for (const [pattern, ...owners] of entries) expect(owners, pattern).toEqual(["@GordoLabs"]);
    expect(hostedIdentifierFindings(".github/CODEOWNERS", text)).toEqual([]);
  });
});

describe("dependabot.yml", () => {
  const text = readFileSync(join(REPO_ROOT, ".github", "dependabot.yml"), "utf8");
  const doc = parseYaml(text) as { updates: Array<{ "package-ecosystem": string; directory?: string }> };

  it("covers npm, docker and both compose files, in directories that exist", () => {
    const rows = doc.updates.map((u) => `${u["package-ecosystem"]} ${u.directory}`);
    expect(rows.sort()).toEqual(["docker /", "docker-compose /", "docker-compose /deploy/ci", "npm /"]);
    for (const u of doc.updates) expect(existsSync(join(REPO_ROOT, (u.directory ?? "").replace(/^\//, ""))), u.directory).toBe(true);
    expect(hostedIdentifierFindings(".github/dependabot.yml", text)).toEqual([]);
  });
});
