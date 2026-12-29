// deploy/terraform: the Terraform templates end in the same team server docker-compose.yml runs,
// so the stack the bootstrap module ships must not drift from it. Docker-free and Terraform-free:
// the files are parsed as text/YAML (`terraform validate` is run by hand, see the README).
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { REPO_ROOT, hostedIdentifierFindings, readRepoFile } from "../helpers/doc-claims.js";

interface Service {
  image?: string;
  ports?: unknown[];
  volumes?: string[];
  env_file?: string[];
  environment?: Record<string, string>;
}
interface Compose {
  services: Record<string, Service>;
  volumes?: Record<string, unknown>;
}

const TF = "deploy/terraform";
const FILES = `${TF}/modules/bootstrap/files`;
/** The runnable configurations: every folder beside the shared module. */
const ROOTS = readdirSync(join(REPO_ROOT, TF), { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name !== "modules")
  .map((e) => e.name);

const rootCompose = parse(readRepoFile("docker-compose.yml")) as Compose;
const compose = parse(readRepoFile(`${FILES}/docker-compose.yml`)) as Compose;
const bootstrap = readRepoFile(`${FILES}/bootstrap.sh`);
const moduleMain = readRepoFile(`${TF}/modules/bootstrap/main.tf`);

/** Every file under deploy/terraform, repo-relative. */
function terraformFiles(dir = TF): string[] {
  return readdirSync(join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    if (e.name.startsWith(".terraform") || e.name === "terraform.tfvars" || e.name.includes(".tfstate")) return [];
    return e.isDirectory() ? terraformFiles(`${dir}/${e.name}`) : [`${dir}/${e.name}`];
  });
}

describe("deploy/terraform bootstrap stack", () => {
  it("runs the same two services as docker-compose.yml, with the same Caddy image and Caddyfile", () => {
    expect(Object.keys(compose.services).sort()).toEqual(Object.keys(rootCompose.services).sort());
    expect(compose.services.caddy!.image).toBe(rootCompose.services.caddy!.image);
    expect(compose.services.caddy!.ports).toEqual(rootCompose.services.caddy!.ports);
    expect(readRepoFile(`${FILES}/Caddyfile`)).toBe(readRepoFile("Caddyfile"));
  });

  it("draftmesh: no ports, the https public origin, the trusted proxy, set after the env file", () => {
    const dm = compose.services.draftmesh!;
    expect(dm.ports).toBeUndefined();
    expect(dm.environment!.DRAFTMESH_PUBLIC_ORIGIN).toMatch(/^https:\/\/\$\{DRAFTMESH_DOMAIN[^}]*\}$/);
    expect(dm.environment!.DRAFTMESH_TRUSTED_PROXY).toBe(rootCompose.services.draftmesh!.environment!.DRAFTMESH_TRUSTED_PROXY);
    expect(dm.env_file).toEqual(["draftmesh.env"]);
  });

  it("keeps every container's state under DRAFTMESH_DATA_DIR, so it sits on the data disk", () => {
    const state = Object.values(compose.services)
      .flatMap((s) => s.volumes ?? [])
      .filter((v) => !v.startsWith("./"));
    expect(state.length).toBe(3);
    for (const v of state) expect(v).toMatch(/^\$\{DRAFTMESH_DATA_DIR:\?\}\//);
    expect(compose.volumes).toBeUndefined();
  });

  it("the module refuses the settings the deployment owns, and writes the env files owner-only", () => {
    const variables = readRepoFile(`${TF}/modules/bootstrap/variables.tf`);
    for (const key of Object.keys(compose.services.draftmesh!.environment!)) expect(variables).toContain(`"${key}"`);
    expect(moduleMain).toMatch(/name = "\.env", mode = "0600"/);
    expect(moduleMain).toMatch(/name = "draftmesh\.env", mode = "0600"/);
  });

  it("bootstrap.sh formats the data disk only when the probe finds it empty", () => {
    expect(bootstrap.match(/mkfs/g)).toHaveLength(1);
    expect(bootstrap).toMatch(/blkid -p "\$DM_DATA_DEVICE"[^\n]*\|\| probe=\$\?/);
    expect(bootstrap).toMatch(/^\s*2\) [^\n]*\n\s*mkfs\.ext4 /m);
  });
});

describe("another product than DraftMesh", () => {
  const install = readRepoFile(`${FILES}/install-product.sh`);

  it("shares the disk and Docker steps, which main.tf cuts out of bootstrap.sh", () => {
    const shared = bootstrap.split("\n# 3. ")[0]!;
    expect(shared).toContain("mkfs.ext4");
    expect(shared).toContain("get.docker.com");
    expect(shared).not.toContain("docker compose up");
    expect(moduleMain).toContain('split("\\n# 3. ", file(');
    expect(moduleMain).toContain('"reverse_proxy draftmesh:4400"');
    expect(readRepoFile(`${FILES}/Caddyfile`).match(/reverse_proxy draftmesh:4400/g)).toHaveLength(1);
  });

  it("keeps the repository's token away from the product's own script", () => {
    const [download, rest] = install.split('if [ -n "${DEPLOYER_PREPARE:-}" ]');
    expect(download).toMatch(/\n\(\n[\s\S]*GIT_CONFIG_VALUE_0[\s\S]*\n\) \|\| die/);
    expect(rest).not.toMatch(/GIT_CONFIG|git-token/);
  });

  it("keeps the secrets it generates on the data disk, for root only, and never replaces one", () => {
    expect(install).toContain('secrets="$DRAFTMESH_DATA_DIR/secrets.env"');
    expect(install).toContain('chmod 600 "$secrets"');
    expect(install).toMatch(/grep -q "\^\$name=" "\$secrets" \|\| echo/);
  });

  it.each(ROOTS)("%s passes the product on, and installs DraftMesh without one", (root) => {
    expect(readRepoFile(`${TF}/${root}/main.tf`)).toMatch(/^  product +=\s*var\.product$/m);
    expect(readRepoFile(`${TF}/${root}/variables.tf`)).toMatch(/^variable "product" \{[\s\S]*?^  default = null\n\}/m);
  });
});

describe("deploy/terraform configurations", () => {
  it("covers three clouds and a server you already have", () => {
    expect(ROOTS).toHaveLength(4);
    expect(ROOTS).toEqual(expect.arrayContaining(["aws", "gcp", "server"]));
  });

  it.each(ROOTS)("%s uses the shared bootstrap module and ships an example tfvars", (root) => {
    expect(readRepoFile(`${TF}/${root}/main.tf`)).toContain('source = "../modules/bootstrap"');
    expect(existsSync(join(REPO_ROOT, TF, root, "terraform.tfvars.example"))).toBe(true);
    expect(readRepoFile(`${TF}/README.md`)).toContain(`[\`${root}/\`](${root})`);
  });

  it("gcp: closing SSH to others is opt-in and documented", () => {
    const variables = readRepoFile(`${TF}/gcp/variables.tf`);
    expect(variables).toMatch(/^variable "close_other_ssh" \{\n[^}]*default\s*= false\n\}/m);
    expect(readRepoFile(`${TF}/README.md`)).toContain("`close_other_ssh = true`");
  });

  it("names no hosted hostname or address", () => {
    for (const file of terraformFiles()) expect(hostedIdentifierFindings(file, readRepoFile(file))).toEqual([]);
  });
});
