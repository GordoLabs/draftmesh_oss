import { afterEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// scripts/release-image.sh with every outside command stubbed: docker, npm, git and pnpm are shell stubs
// on PATH that log their arguments, so nothing here builds, pulls or pushes. check-image.sh and the plan
// module are the real ones.

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const IMAGE = "ghcr.io/gordolabs/draftmesh_oss";
const scratch: string[] = [];
afterEach(() => scratch.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })));

function fixture(over: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "release-image-")));
  scratch.push(root);
  for (const dir of ["scripts/ci", "bin"]) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ["scripts/release-image.sh", "scripts/npm-release-plan.mjs", "scripts/ci/check-image.sh"]) {
    copyFileSync(resolve(file), join(root, file));
  }
  writeFileSync(join(root, "Dockerfile"), "ARG NODE_IMAGE=node:test\nFROM this-checkout\n");
  writeFileSync(join(root, "draftmesh-1.0.0.tgz"), "local tarball");
  const log = join(root, "calls");
  const stubs = {
    docker: `printf 'docker %s\\n' "$*" >> "$CALLS"
case "$1 \${2:-}" in
 'info ') exit "\${DOCKER_DOWN:-0}";;
 'build --platform')
   if [[ "$*" == *type=cacheonly* ]]; then cat >/dev/null; [[ "$3" != "linux/\${NO_EMULATION:-}" ]]; exit; fi
   arch="\${3#linux/}"; echo "$arch" > "$FIXTURE/arch"
   while [[ $# -gt 0 ]]; do
     [[ "$1" != -f ]] || printf 'dockerfile %s\\n' "$(tail -1 "$2")" >> "$CALLS"
     [[ "$1" != --build-context ]] || printf 'package %s\\n' "$(cat "\${2#build=}"/out/*.tgz)" >> "$CALLS"
     shift
   done;;
 'image inspect') echo "\${WRONG_ARCH:-$(cat "$FIXTURE/arch")}";;
 'manifest inspect')
   printf 'docker-config %s\\n' "$(cat "\${DOCKER_CONFIG:-/nonexistent}/config.json")" >> "$CALLS"
   [[ -z "\${PRIVATE:-}" ]] || exit 1
   echo '{ "architecture": "amd64" }';;
 'push '*) exit "\${PUSH_FAIL:-0}";;
esac`,
    npm: `printf 'npm %s\\n' "$*" >> "$CALLS"
if [[ "$1 $3" == 'view gitHead' ]]; then [[ -z "\${UNPUBLISHED:-}" ]] || exit 1; echo "\${GIT_HEAD-${COMMIT}}"; exit 0; fi
if [[ "$1 $3" == 'view dist-tags.latest' ]]; then echo "\${LATEST:-1.0.0}"; exit 0; fi
if [[ "$1" == pack ]]; then printf 'npm tarball' > "$4/\${2//@/-}.tgz"; exit 0; fi
exit 9`,
    git: `printf 'git %s\\n' "$*" >> "$CALLS"
case "$1" in
 rev-parse) echo ${COMMIT};;
 show) [[ -z "\${NO_COMMIT:-}" ]] || exit 128; printf 'ARG NODE_IMAGE=node:test\\nFROM the-released-commit\\n';;
esac`,
    pnpm: `printf 'pnpm %s image=%s require-docker=%s\\n' "$*" "\${DM_TEST_CONTAINER_IMAGE:-}" "\${DM_TEST_REQUIRE_DOCKER:-}" >> "$CALLS"
[[ -z "\${TEST_FAIL:-}" || "\${DM_TEST_CONTAINER_IMAGE:-}" != *"$TEST_FAIL" ]]`,
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(root, "bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  return {
    root,
    run(args: string[], input = "") {
      const result = spawnSync("bash", [join(root, "scripts/release-image.sh"), ...args], {
        encoding: "utf8",
        input,
        env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, CALLS: log, FIXTURE: root, ...over },
      });
      let calls = "";
      try {
        calls = readFileSync(log, "utf8");
      } catch {
        /* no command executed */
      }
      return { ...result, calls };
    },
  };
}

const PUSHES = /docker push|imagetools create/u;

describe("release-image.sh --rehearse", () => {
  it("builds and tests both architectures from the given tarball and this checkout's Dockerfile, and pushes nothing", () => {
    const f = fixture();
    const r = f.run(["--rehearse", join(f.root, "draftmesh-1.0.0.tgz")], "y\n");
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.match(/^package local tarball$/gmu)).toHaveLength(2);
    expect(r.calls.match(/^dockerfile FROM this-checkout$/gmu)).toHaveLength(2);
    for (const arch of ["amd64", "arm64"]) {
      expect(r.calls).toContain(`docker build --platform linux/${arch} `);
      expect(r.calls).toContain(`container.docker.test.ts image=draftmesh-rehearsal-${arch} require-docker=1\n`);
    }
    expect(r.calls).not.toMatch(PUSHES);
    expect(r.calls).not.toMatch(/^npm /mu);
    expect(r.calls).not.toContain(IMAGE);
  });
});

describe("release-image.sh <X.Y.Z>", () => {
  it("installs npm's own tarball with the Dockerfile of the commit it was built from", () => {
    const r = fixture().run(["1.0.0"], "y\n");
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContain(`git show ${COMMIT}:Dockerfile`);
    expect(r.calls.match(/^package npm tarball$/gmu)).toHaveLength(2);
    expect(r.calls.match(/^dockerfile FROM the-released-commit$/gmu)).toHaveLength(2);
    expect(r.calls).toContain(`org.opencontainers.image.revision=${COMMIT}`);
  });

  it("pushes the tested images after both passed, then names them X.Y.Z and latest, then checks without credentials", () => {
    const r = fixture().run(["1.0.0"], "y\n");
    const lines = r.calls.split("\n");
    const at = (start: string) => lines.findIndex((l) => l.startsWith(start));
    const lastTest = lines.map((l) => l.includes("container.docker.test.ts")).lastIndexOf(true);
    const create = `docker buildx imagetools create -t ${IMAGE}:1.0.0 -t ${IMAGE}:latest ${IMAGE}:1.0.0-amd64 ${IMAGE}:1.0.0-arm64`;
    expect(lastTest).toBeGreaterThan(-1);
    // Read after the long builds, so a newer npm release made meanwhile keeps `latest`.
    expect(at("npm view draftmesh dist-tags.latest")).toBeGreaterThan(lastTest);
    expect(at(`docker push ${IMAGE}:1.0.0-amd64`)).toBeGreaterThan(lastTest);
    expect(at(`docker push ${IMAGE}:1.0.0-arm64`)).toBeGreaterThan(lastTest);
    expect(at(create)).toBeGreaterThan(at(`docker push ${IMAGE}:1.0.0-arm64`));
    expect(at("docker manifest inspect")).toBeGreaterThan(at(create));
    // Its own config, naming only a host that does not exist: not the owner's, and no keychain lookup.
    expect(r.calls).toMatch(/^docker-config \{"auths":\{"none\.invalid":\{"auth":"\w+"\}\}\}$/mu);
    expect(r.stdout).toContain(`${IMAGE}:1.0.0 is published.`);
  });

  it("leaves latest alone when npm's latest is another version", () => {
    const r = fixture({ LATEST: "1.1.0" }).run(["1.0.0"], "y\n");
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContain(`imagetools create -t ${IMAGE}:1.0.0 ${IMAGE}:1.0.0-amd64`);
    expect(r.calls).not.toContain(":latest");
    expect(r.stdout).toContain("npm's latest is 1.1.0");
  });

  it.each(["", "n\n"])("pushes nothing without a yes (%j)", (input) => {
    const r = fixture().run(["1.0.0"], input);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("Nothing was pushed.");
    expect(r.calls).not.toMatch(PUSHES);
  });

  it("says how to open a package that is still private, instead of calling it published", () => {
    const r = fixture({ PRIVATE: "1" }).run(["1.0.0"], "y\n");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("nobody can pull it yet");
    expect(r.stderr).toContain("/packages/container/draftmesh_oss/settings");
    expect(r.stdout).not.toContain("is published");
  });

  it.each([
    [{ UNPUBLISHED: "1" }, "npm does not serve draftmesh@1.0.0"],
    [{ GIT_HEAD: "" }, "npm names no commit"],
    [{ NO_COMMIT: "1" }, "run git fetch"],
    [{ DOCKER_DOWN: "1" }, "Docker is not running"],
    [{ NO_EMULATION: "amd64" }, "cannot run amd64 images"],
    [{ NO_EMULATION: "arm64" }, "cannot run arm64 images"],
  ] as Array<[Record<string, string>, string]>)("refuses before building: %j", (env, message) => {
    const r = fixture(env).run(["1.0.0"], "y\n");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(message);
    expect(r.calls).not.toMatch(/build-context|docker push/u);
  });

  it.each([
    [{ TEST_FAIL: "arm64" }, "the arm64 image failed its test"],
    [{ WRONG_ARCH: "s390x" }, "is a s390x image"],
    [{ PUSH_FAIL: "1" }, "docker login ghcr.io"],
  ] as Array<[Record<string, string>, string]>)("names no release when a step fails: %j", (env, message) => {
    const r = fixture(env).run(["1.0.0"], "y\n");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(message);
    expect(r.calls).not.toContain("imagetools create");
  });

  it("refuses the proprietary versions older than the first open-source release", () => {
    const r = fixture().run(["0.3.26"], "y\n");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("older than the first open-source release");
    expect(r.calls).not.toMatch(/npm |docker build /u);
  });
});

describe("release-image.sh usage", () => {
  it.each([[], ["latest"], ["v1.0.0"], ["1.0.0", "--now"], ["--rehearse"], ["--publish"], ["01.0.0"]])("refuses %j %j before running anything", (...args) => {
    const r = fixture().run(args.flat());
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Usage: release-image.sh <X.Y.Z> | --rehearse <file.tgz>");
    expect(r.calls).toBe("");
  });
});
