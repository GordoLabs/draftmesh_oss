// The container image recipe (Dockerfile + .dockerignore), read as text: multi-stage, non-root, pinned
// by digest, the package installed with --ignore-scripts, and an ENV that boots builtin sign-in on the
// folder store at /data. Docker-free; container.docker.test.ts builds and runs the image.
//
// Builtin over plain http is meant for http://localhost on the machine running the container (the
// Dockerfile's default publicOrigin). Teams use docker-compose.yml, where Caddy terminates TLS.
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { loadOssConfig } from "../../apps/daemon/src/oss/config.js";
import { hostedIdentifierFindings, readRepoFile } from "../helpers/doc-claims.js";

interface Instruction {
  keyword: string; // upper-cased
  args: string;
}

/** Dockerfile instructions in order: continuation lines joined, comments and the parser directive dropped. */
function instructions(text: string): Instruction[] {
  const logical: string[] = [];
  let pending = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (pending === "" && /^\s*#/.test(line)) continue;
    if (line.endsWith("\\")) {
      pending += line.slice(0, -1) + " ";
      continue;
    }
    pending += line;
    if (pending.trim() !== "") logical.push(pending.trim());
    pending = "";
  }
  if (pending.trim() !== "") logical.push(pending.trim());
  return logical.map((l) => {
    const m = /^(\S+)\s*(.*)$/.exec(l)!;
    return { keyword: m[1]!.toUpperCase(), args: m[2]!.replace(/\s+/g, " ").trim() };
  });
}

/** The stages, split at each FROM. Instructions before the first FROM (global ARGs) are `globals`. */
function stages(all: Instruction[]): { globals: Instruction[]; stages: Instruction[][] } {
  const globals: Instruction[] = [];
  const out: Instruction[][] = [];
  for (const ins of all) {
    if (ins.keyword === "FROM") out.push([ins]);
    else if (out.length === 0) globals.push(ins);
    else out[out.length - 1]!.push(ins);
  }
  return { globals, stages: out };
}

/** KEY=VALUE pairs of an ENV/ARG instruction (values in this file carry no spaces). */
function pairs(args: string): Array<[string, string]> {
  return args.split(" ").filter((p) => p !== "").map((p) => {
    const eq = p.indexOf("=");
    return eq === -1 ? [p, ""] : [p.slice(0, eq), p.slice(eq + 1).replace(/^"(.*)"$/, "$1")];
  });
}

/** `FROM <image> [AS name]` with ${ARG} resolved from the global ARG defaults. */
function fromImage(from: Instruction, globals: Instruction[]): { image: string; name: string | null } {
  const defaults = new Map(globals.filter((g) => g.keyword === "ARG").flatMap((g) => pairs(g.args)));
  const [image, as, name] = from.args.split(" ");
  const resolved = image!.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a: string | undefined, b: string | undefined) => defaults.get((a ?? b)!) ?? "");
  return { image: resolved, name: as?.toUpperCase() === "AS" ? name! : null };
}

/** Does a .dockerignore pattern exclude `rel` (or one of its parent directories)? Docker's
 *  filepath.Match semantics plus `**`; enough for the patterns this repo uses. */
function ignoreMatches(pattern: string, rel: string): boolean {
  const p = pattern.replace(/^\/+/, "").replace(/\/+$/, "");
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === "*" && p[i + 1] === "*") {
      re += p[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += p[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const rx = new RegExp(`^${re}$`);
  const parts = rel.split("/");
  for (let n = 1; n <= parts.length; n++) if (rx.test(parts.slice(0, n).join("/"))) return true;
  return false;
}

function ignorePatterns(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

const dockerfile = readRepoFile("Dockerfile");
const all = instructions(dockerfile);
const { globals, stages: stageList } = stages(all);
const runtime = stageList[stageList.length - 1]!;
const dockerignore = readRepoFile(".dockerignore");
const patterns = ignorePatterns(dockerignore);

describe("Dockerfile: stages and base images", () => {
  it("is multi-stage: the first stage is `build`, the last `runtime`", () => {
    expect(stageList.length).toBeGreaterThanOrEqual(2);
    expect(fromImage(stageList[0]![0]!, globals).name).toBe("build");
    expect(fromImage(runtime[0]!, globals).name).toBe("runtime");
  });

  it("pins every FROM image by digest", () => {
    for (const stage of stageList) {
      const { image } = fromImage(stage[0]!, globals);
      expect(image, stage[0]!.args).toMatch(/^[\w./:-]+@sha256:[0-9a-f]{64}$/);
    }
  });

  it("builds on the Node Active LTS (26) Debian slim image", () => {
    for (const stage of stageList) expect(fromImage(stage[0]!, globals).image).toMatch(/^node:26-[a-z]+-slim@sha256:/);
  });
});

describe("Dockerfile: the runtime stage", () => {
  const keyword = (k: string) => runtime.filter((i) => i.keyword === k);

  it("runs as node: USER node before ENTRYPOINT and no USER root after it", () => {
    const users = runtime.map((i, n) => ({ i, n })).filter(({ i }) => i.keyword === "USER");
    const entry = runtime.findIndex((i) => i.keyword === "ENTRYPOINT");
    expect(entry).toBeGreaterThan(-1);
    const lastUserBeforeEntry = users.filter(({ n }) => n < entry).at(-1);
    expect(lastUserBeforeEntry?.i.args).toBe("node");
    expect(users.filter(({ n }) => n > entry)).toEqual([]);
    for (const { i } of users) expect(i.args).not.toMatch(/^(root|0)(:|$)/);
  });

  it("exposes 4400, declares the /data volume and works in it", () => {
    expect(keyword("EXPOSE").map((i) => i.args)).toEqual(["4400"]);
    expect(keyword("VOLUME").map((i) => i.args)).toEqual(['["/data"]']);
    expect(keyword("WORKDIR").at(-1)?.args).toBe("/data");
  });

  it("starts `draftmesh start` and health-checks /v1/health", () => {
    expect(keyword("ENTRYPOINT").map((i) => i.args)).toEqual(['["draftmesh"]']);
    expect(keyword("CMD").map((i) => i.args)).toEqual(['["start"]']);
    const health = keyword("HEALTHCHECK");
    expect(health).toHaveLength(1);
    expect(health[0]!.args).toContain("/v1/health");
  });

  it("binds 0.0.0.0, stores on /data, and leaves the provider to the bind (no DRAFTMESH_AUTH_PROVIDER)", () => {
    const env = new Map(keyword("ENV").flatMap((i) => pairs(i.args)));
    expect(env.get("DRAFTMESH_BIND")).toBe("0.0.0.0");
    expect(env.get("DRAFTMESH_STORE")).toBe("file:/data");
    expect(env.get("DRAFTMESH_PORT")).toBe("4400");
    expect(env.get("DRAFTMESH_PUBLIC_ORIGIN")).toBe("http://localhost:4400");
    expect(env.has("DRAFTMESH_AUTH_PROVIDER")).toBe(false);
    expect(all.filter((i) => i.args.includes("DRAFTMESH_AUTH_PROVIDER"))).toEqual([]);
  });

  it("copies only the packed package from the build stage, not the source tree", () => {
    const copies = keyword("COPY");
    expect(copies.length).toBeGreaterThan(0);
    for (const c of copies) expect(c.args).toMatch(/^--from=build \/out\/ /);
  });
});

describe("Dockerfile: the deployer stage", () => {
  const deployer = stageList.find((stage) => fromImage(stage[0]!, globals).name === "deployer")!;
  const keyword = (k: string) => deployer.filter((i) => i.keyword === k);

  it("starts with the line a Deployer looks for in a repository (apps/desktop/src/engine/source.ts)", () => {
    expect(dockerfile).toMatch(/^FROM \S+ AS deployer$/m);
  });

  it("runs the bundle as node, with everything it keeps on /data", () => {
    expect(keyword("USER").map((i) => i.args)).toEqual(["node"]);
    expect(deployer.at(-1)).toEqual({ keyword: "ENTRYPOINT", args: '["node", "/app/server.cjs"]' });
    expect(new Map(keyword("ENV").flatMap((i) => pairs(i.args))).get("DRAFTMESH_DEPLOYER_DATA")).toBe("/data");
    expect(keyword("VOLUME").map((i) => i.args)).toEqual(['["/data"]']);
    expect(keyword("HEALTHCHECK")[0]!.args).toContain("/v1/health");
  });

  it("copies the bundle and the Terraform configuration, and no Terraform state or settings", () => {
    expect(keyword("COPY").map((i) => i.args)).toEqual([
      "--from=build /deployer/ /app/", "deploy/terraform/ /app/terraform/", "apps/desktop/locks/ /app/locks/",
    ]);
    const excluded = (rel: string) => patterns.some((p) => ignoreMatches(p, rel));
    for (const file of ["terraform.tfstate", "terraform.tfstate.backup", "terraform.tfvars", ".terraform/providers/x"]) {
      expect(excluded(`deploy/terraform/aws/${file}`), file).toBe(true);
    }
    for (const file of ["aws/main.tf", "aws/terraform.tfvars.example", "modules/bootstrap/files/docker-compose.yml", "modules/bootstrap/files/Caddyfile"]) {
      expect(excluded(`deploy/terraform/${file}`), file).toBe(false);
    }
  });
});

describe("Dockerfile: PDF export", () => {
  it("installs pdfkit beside the package, at the version the installed manifest names", () => {
    const steps = runtime.filter((i) => i.keyword === "RUN").flatMap((r) => r.args.split(/\s*&&\s*/));
    const tarball = steps.findIndex((c) => /^npm install -g .*draftmesh-\*\.tgz$/.test(c));
    const version = steps.findIndex((c) => /^PDFKIT_VERSION=.*\/draftmesh\/package\.json'\)\.peerDependencies\.pdfkit/.test(c));
    const pdfkit = steps.findIndex((c) => /^npm install -g .*"pdfkit@\$PDFKIT_VERSION"$/.test(c));
    expect(tarball).toBeGreaterThan(-1);
    expect(version).toBeGreaterThan(tarball);
    expect(pdfkit).toBeGreaterThan(version);
  });
});

describe("Dockerfile: WorkOS sign-in", () => {
  it("installs @workos-inc/node beside the package, at the version the installed manifest names", () => {
    const steps = runtime.filter((i) => i.keyword === "RUN").flatMap((r) => r.args.split(/\s*&&\s*/));
    const tarball = steps.findIndex((c) => /^npm install -g .*draftmesh-\*\.tgz$/.test(c));
    const version = steps.findIndex((c) => /^WORKOS_VERSION=.*\/draftmesh\/package\.json'\)\.peerDependencies\['@workos-inc\/node'\]/.test(c));
    const sdk = steps.findIndex((c) => /^npm install -g .*"@workos-inc\/node@\$WORKOS_VERSION"$/.test(c));
    expect(tarball).toBeGreaterThan(-1);
    expect(version).toBeGreaterThan(tarball);
    expect(sdk).toBeGreaterThan(version);
  });
});

describe("Dockerfile: supply chain and secrets", () => {
  it("passes --ignore-scripts to every npm install", () => {
    const runs = all.filter((i) => i.keyword === "RUN");
    const installs = runs.flatMap((r) => r.args.split(/&&|;/)).filter((c) => /\bnpm\s+(install|i)\b/.test(c));
    expect(installs.length).toBeGreaterThanOrEqual(2);
    for (const c of installs) expect(c, c).toContain("--ignore-scripts");
  });

  it("installs the pnpm version the root packageManager names", () => {
    const pm = (JSON.parse(readRepoFile("package.json")) as { packageManager: string }).packageManager;
    const version = /^pnpm@(\d+\.\d+\.\d+)/.exec(pm)![1];
    const named = [...dockerfile.matchAll(/pnpm@(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    for (const v of named) expect(v).toBe(version);
  });

  it("publishes nothing and carries no credential ARG", () => {
    expect(dockerfile).not.toMatch(/docker\s+push/);
    expect(dockerfile).not.toMatch(/npm\s+publish/);
    for (const arg of all.filter((i) => i.keyword === "ARG")) {
      expect(arg.args).not.toMatch(/(TOKEN|PASSWORD|KEY|SECRET)/i);
    }
    expect(all.some((i) => i.args.includes("--mount=type=secret"))).toBe(false);
  });

  it("names no hosted hostname or address", () => {
    expect(hostedIdentifierFindings("Dockerfile", dockerfile)).toEqual([]);
    expect(hostedIdentifierFindings(".dockerignore", dockerignore)).toEqual([]);
  });
});

describe(".dockerignore", () => {
  it("keeps VCS data, installs, build output and secrets out of the build context", () => {
    for (const p of [".git", "**/node_modules", "**/dist", ".env*", "**/*.pem"]) expect(patterns).toContain(p);
    const excluded = (rel: string) => patterns.some((p) => ignoreMatches(p, rel));
    for (const rel of [
      ".git/HEAD",
      "node_modules/vite/package.json",
      "apps/web/node_modules/react/index.js",
      "apps/daemon/dist/package.json",
      "apps/web/dist/index.html",
      ".env",
      ".env.local",
      "certs/server.pem",
      ".draftmesh/meta.db",
      "docker-compose.yml",
      "Caddyfile",
    ]) {
      expect(excluded(rel), rel).toBe(true);
    }
  });

  it("does not exclude anything the package build needs", () => {
    expect(patterns.some((p) => p.startsWith("!"))).toBe(false);
    const excluded = (rel: string) => patterns.filter((p) => ignoreMatches(p, rel));
    for (const rel of [
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "tsconfig.base.json",
      "LICENSE",
      "NOTICE",
      "README.md",
      "scripts/secret-scan.mjs",
      "apps/daemon/build.mjs",
      "apps/daemon/src/cli-main.ts",
      "apps/web/index.html",
      "apps/web/src/main.tsx",
      "apps/server/package.json",
      "packages/engine/src/export/fonts/DejaVuSans.ttf",
      "packages/stores/fs/src/index.ts",
    ]) {
      expect(excluded(rel), rel).toEqual([]);
    }
    for (const dir of ["scripts", "packages", "apps"]) {
      expect(patterns.filter((p) => p === dir || p === `${dir}/` || p === `${dir}/*` || p === `${dir}/**`)).toEqual([]);
    }
  });
});

describe("the image's ENV boots as builtin (cross-check with the config loader)", () => {
  it("loadOssConfig with exactly the runtime ENV (/data → a tmp dir) gives builtin on 0.0.0.0", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "dm-container-env-"));
    try {
      const env: NodeJS.ProcessEnv = {};
      for (const ins of runtime.filter((i) => i.keyword === "ENV")) {
        for (const [k, v] of pairs(ins.args)) env[k] = v.replace(/^\/data$|(?<=:)\/data$/, tmp);
      }
      expect(env.DRAFTMESH_STORE).toBe(`file:${tmp}`);
      const cfg = await loadOssConfig({ cwd: tmp, env });
      expect(cfg.auth.provider).toBe("builtin");
      expect(cfg.server.bind).toBe("0.0.0.0");
      expect(cfg.server.port).toBe(4400);
      expect(cfg.server.publicOrigin).toBe("http://localhost:4400");
      // The meta DB defaults to a path relative to the working directory (/data in the image): the volume.
      expect(cfg.meta.url).toMatch(/\.draftmesh\/meta\.db$/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
