// Structural checks on .github/: the CI workflow's Docker-free default job and
// its Docker job grouping, action pinning, Node versions, test-file references,
// CODEOWNERS and dependabot. Docker-free; reads files only.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { NODE_FLOOR } from "../../apps/daemon/publish-manifest.mjs";
import { trackedFiles } from "../../scripts/secret-scan.mjs";
import { hostedIdentifierFindings, REPO_ROOT } from "../helpers/doc-claims.js";

/**
 * Paths a later or parallel Phase 7 unit creates. Tolerated ONLY while missing:
 * once the file exists every check applies to it as usual. Remove an entry when
 * its unit has landed.
 */
const PENDING_PATHS: Record<string, string> = {
  ".gitleaksignore": "secret-sweep (wave 6)",
  "test/container/container.docker.test.ts": "container (wave 4)",
};

type Step = { uses?: string; run?: string; name?: string; if?: string; with?: Record<string, unknown>; env?: Record<string, unknown> };
type Job = {
  "runs-on"?: string;
  "timeout-minutes"?: number;
  services?: unknown;
  steps?: Step[];
  strategy?: { matrix?: Record<string, unknown> };
  permissions?: unknown;
};
type Workflow = { on?: unknown; permissions?: unknown; jobs: Record<string, Job> };

const WF_DIR = join(REPO_ROOT, ".github", "workflows");
const workflowFiles = readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f)).sort();
const workflows = workflowFiles.map((file) => {
  const text = readFileSync(join(WF_DIR, file), "utf8");
  return { file, text, doc: parseYaml(text) as Workflow };
});
const ci = workflows.find((w) => w.file === "ci.yml");
const files = trackedFiles(REPO_ROOT);
const fileSet = new Set(files);

function present(path: string): boolean {
  return fileSet.has(path) || existsSync(join(REPO_ROOT, path));
}
function presentOrPending(path: string): boolean {
  return present(path) || path in PENDING_PATHS;
}

/** The path filters after `vitest run` in a run script (flags dropped). */
function vitestFilters(run: string): string[] {
  const out: string[] = [];
  for (const m of run.matchAll(/vitest run((?:[ \t\\\n]+[^\s&|;]+)*)/g)) {
    for (const tok of (m[1] ?? "").split(/[\s\\]+/)) {
      if (tok && !tok.startsWith("-") && !tok.startsWith("$")) out.push(tok);
    }
  }
  return out;
}

/** For each Docker file, the jobs whose filters match it (vitest filters are path substrings). */
function dockerCoverage(dockerFiles: string[], jobFilters: Record<string, string[]>): Map<string, string[]> {
  const cover = new Map<string, string[]>();
  for (const f of dockerFiles) {
    cover.set(
      f,
      Object.entries(jobFilters)
        .filter(([, filters]) => filters.some((flt) => f.includes(flt)))
        .map(([job]) => job),
    );
  }
  return cover;
}

function versionParts(v: string): number[] {
  const parts = v.split(".").map(Number);
  while (parts.length < 3) parts.push(0);
  return parts;
}
function compareVersions(a: string, b: string): number {
  const pa = versionParts(a);
  const pb = versionParts(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** Every node-version a workflow can run, with `${{ matrix.x }}` resolved. */
function nodeVersions(wf: Workflow): string[] {
  const out: string[] = [];
  for (const job of Object.values(wf.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      const v = step.with?.["node-version"];
      if (v === undefined) continue;
      const s = String(v);
      const m = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(s);
      if (m) {
        const values = job.strategy?.matrix?.[m[1] as string];
        if (!Array.isArray(values)) throw new Error(`matrix.${m[1]} is not a list`);
        out.push(...values.map(String));
      } else {
        out.push(s);
      }
    }
  }
  return out;
}

const runsOf = (job: Job): string => (job.steps ?? []).map((s) => s.run ?? "").join("\n");

describe("helpers", () => {
  it("vitestFilters reads folded and multi-line run scripts", () => {
    expect(vitestFilters("pnpm exec vitest run a.test.ts b/c.docker.test.ts\n")).toEqual(["a.test.ts", "b/c.docker.test.ts"]);
    expect(vitestFilters("pnpm exec vitest run \\\n  x.test.ts \\\n  --silent")).toEqual(["x.test.ts"]);
    expect(vitestFilters("pnpm test")).toEqual([]);
  });
  it("dockerCoverage reports a file claimed twice and a file claimed by none", () => {
    const cov = dockerCoverage(["t/a.docker.test.ts", "t/b.docker.test.ts"], { x: ["t/a"], y: ["t/"] });
    expect(cov.get("t/a.docker.test.ts")).toEqual(["x", "y"]);
    expect(dockerCoverage(["t/c.docker.test.ts"], { x: ["t/a"] }).get("t/c.docker.test.ts")).toEqual([]);
  });
  it("nodeVersions resolves matrix expressions", () => {
    const wf: Workflow = {
      jobs: { j: { strategy: { matrix: { node: ["26", "24.11.0"] } }, steps: [{ with: { "node-version": "${{ matrix.node }}" } }] } },
    };
    expect(nodeVersions(wf)).toEqual(["26", "24.11.0"]);
    expect(compareVersions("24.11.0", "26")).toBeLessThan(0);
    expect(compareVersions("24.9.0", "24.11.0")).toBeLessThan(0);
  });
});

describe("every workflow", () => {
  it("there is a ci.yml", () => {
    expect(ci).toBeDefined();
  });

  for (const { file, text, doc } of workflows) {
    describe(file, () => {
      it("pins every `uses:` to a 40-hex commit SHA", () => {
        const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1] as string);
        expect(uses.length).toBeGreaterThan(0);
        for (const u of uses) expect(u, `${file}: ${u}`).toMatch(/@[0-9a-f]{40}$/);
      });
      it("has no pull_request_target trigger", () => {
        expect(text).not.toMatch(/pull_request_target/);
        const on = doc.on;
        if (on && typeof on === "object") expect(Object.keys(on)).not.toContain("pull_request_target");
      });
      it("declares top-level permissions", () => {
        expect(doc.permissions).toBeDefined();
      });
      it("runs only the supported Node versions, the lowest being NODE_FLOOR", () => {
        const versions = nodeVersions(doc);
        if (versions.length === 0) return;
        for (const v of versions) expect(["24.11.0", "26"], `${file}: ${v}`).toContain(v);
        const min = [...versions].sort(compareVersions)[0];
        expect(min).toBe(NODE_FLOOR);
      });
      it("names no hosted identifier", () => {
        expect(hostedIdentifierFindings(`.github/workflows/${file}`, text)).toEqual([]);
      });
      it("every test file named in a run line exists", () => {
        const runs = Object.values(doc.jobs ?? {}).map(runsOf).join("\n");
        const named = [...runs.matchAll(/[\w./-]+\.test\.ts\b/g)].map((m) => m[0]);
        for (const p of named) expect(presentOrPending(p), `${file}: ${p}`).toBe(true);
      });
    });
  }

  it("the Node floor in CI matches NODE_FLOOR (no workflow runs older)", () => {
    const all = workflows.flatMap((w) => nodeVersions(w.doc));
    expect([...all].sort(compareVersions)[0]).toBe(NODE_FLOOR);
  });
});

describe("ci.yml", () => {
  const doc = ci!.doc;
  const jobs = doc.jobs;

  it("triggers on pull_request and pushes to main, read-only", () => {
    const on = doc.on as Record<string, unknown>;
    expect(Object.keys(on).sort()).toEqual(["pull_request", "push"]);
    expect((on.push as { branches: string[] }).branches).toEqual(["main"]);
    expect(doc.permissions).toEqual({ contents: "read" });
    for (const [name, job] of Object.entries(jobs)) expect(job.permissions, name).toBeUndefined();
  });

  it("references no secrets", () => {
    expect(ci!.text).not.toMatch(/secrets\./);
  });

  it("every job sets timeout-minutes and checks out without persisting credentials", () => {
    for (const [name, job] of Object.entries(jobs)) {
      expect(job["timeout-minutes"], name).toBeGreaterThan(0);
      const checkouts = (job.steps ?? []).filter((s) => s.uses?.startsWith("actions/checkout@"));
      expect(checkouts.length, name).toBeGreaterThan(0);
      for (const c of checkouts) expect(c.with?.["persist-credentials"], name).toBe(false);
    }
  });

  describe("test job (Docker-free)", () => {
    const job = jobs.test as Job;
    const steps = job.steps ?? [];
    const stopIdx = steps.findIndex((s) => /systemctl stop[^\n]*docker\.socket/.test(s.run ?? ""));
    const testIdx = steps.findIndex((s) => /(^|\n)\s*pnpm test\s*($|\n)/.test(s.run ?? ""));

    it("its matrix includes the floor and the Active LTS", () => {
      expect(job.strategy?.matrix?.node).toEqual(["24.11.0", "26"]);
    });

    it("stops Docker and asserts `! docker info` as the step's last line, before pnpm test", () => {
      expect(stopIdx).toBeGreaterThanOrEqual(0);
      expect(testIdx).toBeGreaterThan(stopIdx);
      const lines = (steps[stopIdx]?.run ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
      expect(lines.at(-1)).toMatch(/^!\s*docker info\b/);
      expect(steps[testIdx]?.env?.VITEST_MAX_WORKERS).toBe(2);
    });

    it("typechecks on the floor leg only, and runs the identifier scan", () => {
      const tc = steps.find((s) => (s.run ?? "").trim() === "pnpm typecheck");
      expect(tc?.if).toMatch(/matrix\.node == '24\.11\.0'/);
      expect(steps.some((s) => /node scripts\/secret-scan\.mjs --kinds identifier/.test(s.run ?? ""))).toBe(true);
    });
  });

  describe("Docker jobs", () => {
    const dockerJobs = Object.fromEntries(
      Object.entries(jobs)
        .filter(([name]) => name !== "test")
        .map(([name, job]) => [name, vitestFilters(runsOf(job))] as const)
        .filter(([, filters]) => filters.length > 0),
    );

    it("postgres and s3 exist, on ubuntu-latest, and run vitest with paths (no services block)", () => {
      for (const name of ["postgres", "s3"]) {
        expect(dockerJobs[name]?.length, name).toBeGreaterThan(0);
        expect(jobs[name]?.["runs-on"]).toBe("ubuntu-latest");
        expect(jobs[name]?.services).toBeUndefined();
      }
    });

    it("every filter they name matches a tracked file", () => {
      for (const [job, filters] of Object.entries(dockerJobs)) {
        for (const flt of filters) {
          const hit = files.some((f) => f.includes(flt)) || flt in PENDING_PATHS;
          expect(hit, `${job}: ${flt}`).toBe(true);
        }
      }
    });

    it("covers every .docker.test.ts file exactly once", () => {
      const dockerFiles = files.filter((f) => f.endsWith(".docker.test.ts"));
      expect(dockerFiles.length).toBeGreaterThan(0);
      for (const [f, by] of dockerCoverage(dockerFiles, dockerJobs)) expect(by, f).toHaveLength(1);
    });

    it("the container test runs only in the container job, against the CI image", () => {
      expect(dockerJobs.container).toEqual(["test/container/container.docker.test.ts"]);
      const run = runsOf(jobs.container as Job);
      expect(run).toMatch(/docker build -t draftmesh:ci --build-arg DRAFTMESH_BUILD_COMMIT=\$\{\{ github\.sha \}\} \./);
      const suite = (jobs.container?.steps ?? []).find((s) => /container\.docker\.test\.ts/.test(s.run ?? ""));
      expect(suite?.env?.DM_TEST_CONTAINER_IMAGE).toBe("draftmesh:ci");
    });
  });

  it("the container job never logs in or pushes", () => {
    const run = runsOf(jobs.container as Job);
    expect(run).not.toMatch(/docker\s+(push|login)/);
    expect(JSON.stringify(jobs.container)).not.toMatch(/login-action|build-push-action/);
  });

  it("no job publishes", () => {
    for (const [name, job] of Object.entries(jobs)) {
      const run = runsOf(job);
      expect(run, name).not.toMatch(/npm publish|docker push|docker login|dist-tag|gh release/);
    }
  });

  it("the package job builds with the commit stamp, packs and smokes a dev tarball with optional deps", () => {
    const job = jobs.package as Job;
    const steps = job.steps ?? [];
    const build = steps.find((s) => /pnpm build:package/.test(s.run ?? ""));
    expect(build?.env?.DRAFTMESH_BUILD_COMMIT).toBe("${{ github.sha }}");
    const run = runsOf(job);
    expect(run).toMatch(/npm-release-plan\.mjs set-version/);
    expect(run).toMatch(/npm pack apps\/daemon\/dist --pack-destination "\$RUNNER_TEMP/);
    expect(run).toMatch(/node scripts\/npm-package-smoke\.mjs --channel dev/);
    for (const flag of ["--version", "--commit \"$GITHUB_SHA\"", "--tgz", "--with-optional"]) expect(run).toContain(flag);
    const order = ["set-version", "pnpm build:package", "npm pack", "npm-package-smoke"].map((k) => run.indexOf(k));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("pr-checks.yml", () => {
  const wf = workflows.find((w) => w.file === "pr-checks.yml")!;
  it("has no typecheck (ci.yml owns it) and keeps the audit", () => {
    expect(wf.text).not.toMatch(/\btsc\b|pnpm typecheck/);
    expect(wf.text).toMatch(/pnpm audit --prod --audit-level=high/);
  });
  it("runs gitleaks with the repository config", () => {
    expect(wf.text).toMatch(/gitleaks" git [^\n]*\\\n\s*--config \.gitleaks\.toml/);
    expect(present(".gitleaks.toml")).toBe(true);
  });
  it("keeps dependency-review and codeql gated on CODE_SECURITY_ENABLED", () => {
    for (const j of ["dependency-review", "codeql"]) {
      expect((wf.doc.jobs[j] as { if?: string }).if).toBe("vars.CODE_SECURITY_ENABLED == 'true'");
    }
  });
});

describe("CODEOWNERS", () => {
  const text = readFileSync(join(REPO_ROOT, ".github", "CODEOWNERS"), "utf8");
  const entries = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(/\s+/));

  it("every pattern path exists", () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const [pattern] of entries) {
      const path = (pattern as string).replace(/^\//, "").replace(/\*.*$/, "").replace(/\/$/, "");
      expect(presentOrPending(path), pattern).toBe(true);
    }
  });

  it("every entry is owned by @draftmesh/maintainers alone", () => {
    for (const [pattern, ...owners] of entries) expect(owners, pattern).toEqual(["@draftmesh/maintainers"]);
    expect(text).not.toMatch(new RegExp("@" + "Gordo" + "Labs", "i"));
    expect(hostedIdentifierFindings(".github/CODEOWNERS", text)).toEqual([]);
  });
});

describe("dependabot.yml", () => {
  const text = readFileSync(join(REPO_ROOT, ".github", "dependabot.yml"), "utf8");
  const doc = parseYaml(text) as { updates: Array<{ "package-ecosystem": string; directory?: string; directories?: string[] }> };

  it("every directory exists", () => {
    for (const u of doc.updates) {
      for (const d of [u.directory, ...(u.directories ?? [])].filter((x): x is string => typeof x === "string")) {
        const rel = d.replace(/^\//, "");
        expect(rel === "" || existsSync(join(REPO_ROOT, rel)), d).toBe(true);
      }
    }
  });

  it("covers github-actions, npm, docker and docker-compose", () => {
    const ecos = new Set(doc.updates.map((u) => u["package-ecosystem"]));
    for (const e of ["github-actions", "npm", "docker", "docker-compose"]) expect(ecos.has(e), e).toBe(true);
    expect(hostedIdentifierFindings(".github/dependabot.yml", text)).toEqual([]);
  });
});
