// deploy/terraform/env.sh against a stub `terraform`: each environment gets its own settings file,
// state and working folder, and a `deploy` that would delete the data disk is refused.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPO_ROOT, hostedIdentifierFindings, readRepoFile } from "../helpers/doc-claims.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function fixture(environments: string[], shownPlan = "") {
  const root = mkdtempSync(join(tmpdir(), "dm-env-sh-"));
  roots.push(root);
  mkdirSync(join(root, "deploy/terraform/aws"), { recursive: true });
  mkdirSync(join(root, "deploy/environments/aws"), { recursive: true });
  mkdirSync(join(root, "bin"));
  cpSync(join(REPO_ROOT, "deploy/terraform/env.sh"), join(root, "deploy/terraform/env.sh"));
  for (const e of environments) for (const ext of ["tfvars", "s3.tfbackend"]) writeFileSync(join(root, `deploy/environments/aws/${e}.${ext}`), ext === "tfvars" ? "" : `bucket = "b"\nkey = "${e}.tfstate" # own\n`);
  writeFileSync(join(root, "shown"), shownPlan);
  writeFileSync(join(root, "bin/terraform"), `#!/bin/sh\necho "$TF_DATA_DIR $*" >> "${root}/calls"\n[ "$1" != show ] || cat "${root}/shown" || exit 1\n`);
  chmodSync(join(root, "bin/terraform"), 0o755);
  return {
    root,
    run(...args: string[]) {
      const r = spawnSync("sh", [join(root, "deploy/terraform/env.sh"), ...args], { encoding: "utf8", env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` } });
      const calls = existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n") : [];
      return { ...r, calls };
    },
  };
}

describe("deploy/terraform/env.sh", () => {
  it("gives each environment its own state, working folder and settings", () => {
    const f = fixture(["staging", "production"]);
    f.run("aws", "staging", "plan");
    const { calls, status } = f.run("aws", "production", "plan", "-lock=false");
    expect(status).toBe(0);
    expect(calls).toHaveLength(4);
    for (const [i, env] of [[0, "staging"], [2, "production"]] as const) {
      expect(calls[i]).toMatch(new RegExp(`^\\.terraform/env-${env} init .*-backend-config=\\S+/environments/aws/${env}\\.s3\\.tfbackend$`));
      expect(calls[i + 1]).toMatch(new RegExp(`^\\.terraform/env-${env} plan -var-file=\\S+/environments/aws/${env}\\.tfvars`));
    }
    expect(calls[3]).toMatch(/ -lock=false$/);
    expect(readFileSync(join(f.root, "deploy/terraform/aws/backend_override.tf"), "utf8")).toContain('backend "s3" {}');
  });

  it("deploy plans with the settings, then the extra arguments, and applies that plan", () => {
    const { calls, status } = fixture(["staging"], "  # aws_volume_attachment.data must be replaced\n  # aws_instance.this must be replaced\n").run("aws", "staging", "deploy", "-var", "image=x:1");
    expect(status).toBe(0);
    const plan = calls.find((c) => c.includes(" plan "))!;
    const out = /-out=(\S+)/.exec(plan)![1]!;
    expect(plan.indexOf("-var image=x:1")).toBeGreaterThan(plan.indexOf("-var-file="));
    expect(calls.at(-1)).toBe(`.terraform/env-staging apply -input=false ${out}`);
  });

  it.each([
    "  # aws_ebs_volume.data must be replaced",
    "  # digitalocean_volume.data will be destroyed",
    "  # google_compute_disk.data is tainted, so must be replaced",
    "  # aws_ebs_volume.data will be replaced, as requested",
  ])("deploy refuses a plan that deletes the data disk: %s", (line) => {
    const { calls, status, stderr } = fixture(["staging"], `${line}\n`).run("aws", "staging", "deploy");
    expect(status).toBe(1);
    expect(stderr).toContain("deletes the data disk");
    expect(calls.some((c) => c.includes(" apply "))).toBe(false);
  });

  it("deploy applies nothing when the plan cannot be read back", () => {
    const f = fixture(["staging"]);
    rmSync(join(f.root, "shown"));
    const r = f.run("aws", "staging", "deploy");
    expect(r.status).toBe(1);
    expect(r.calls.some((c) => c.includes(" apply "))).toBe(false);
  });

  it("refuses two environments with one state, and settings Terraform would load for all of them", () => {
    const f = fixture(["staging", "production"]);
    writeFileSync(join(f.root, "deploy/environments/aws/production.s3.tfbackend"), 'key="staging.tfstate"\nbucket="b"\n');
    expect(f.run("aws", "production", "plan").stderr).toContain("names the same bucket and key");
    // The same names at another provider are another state.
    const h = fixture(["staging", "production"]);
    writeFileSync(join(h.root, "deploy/environments/aws/production.s3.tfbackend"), 'key="staging.tfstate"\nbucket="b"\nendpoints = { s3 = "https://nyc3.example.com" }\n');
    expect(h.run("aws", "production", "plan").status).toBe(0);
    const g = fixture(["staging"]);
    writeFileSync(join(g.root, "deploy/terraform/aws/terraform.tfvars"), "");
    expect(g.run("aws", "staging", "plan").stderr).toContain("move deploy/terraform/aws/terraform.tfvars away");
    expect([...f.run("aws", "production", "plan").calls, ...g.run("aws", "staging", "plan").calls]).toEqual([]);
  });

  it.each([
    [["aws", "production", "plan"], "no deploy/environments/aws/production.tfvars"],
    [["aws", "../staging", "plan"], "an environment name is"],
    [["aws", "", "deploy"], "an environment name is"],
    [["azure", "staging", "plan"], "deploy/terraform/env.sh <aws"],
    [["aws", "staging"], "deploy/terraform/env.sh <aws"],
  ])("refuses %j before running terraform", (args, message) => {
    const r = fixture(["staging"]).run(...args);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(message);
    expect(r.calls).toEqual([]);
  });
});

describe("deploy/environments examples", () => {
  it.each(["aws", "digitalocean"])("%s: sets only variables the configuration has, under its own name and state key", (cloud) => {
    const dir = `deploy/environments/${cloud}`;
    const settings = readRepoFile(`${dir}/staging.tfvars.example`);
    const variables = readRepoFile(`deploy/terraform/${cloud}/variables.tf`);
    const keys = [...settings.matchAll(/^(?:# )?([a-z_0-9]+)\s*=/gm)].map((m) => m[1]);
    expect(keys).toEqual(expect.arrayContaining(["name", "domain", "image"]));
    for (const k of keys) expect(variables, k).toContain(`variable "${k}"`);
    expect(settings).not.toMatch(/^extra_env/m);
    const backend = readRepoFile(`${dir}/staging.s3.tfbackend.example`);
    expect(backend).toMatch(/^key\s+= "draftmesh\/staging\.tfstate"$/m);
    for (const text of [settings, backend]) expect(hostedIdentifierFindings(dir, text)).toEqual([]);
  });
});
