// The adapters and deploy/terraform must agree: Terraform refuses nothing louder than a warning for a
// variable it does not know, so a rename there would silently drop a setting here.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TARGET_IDS, type SettingsInput, type TargetId } from "../../src/shared/contract";
import type { StoredCredentials } from "../../src/shared/internal";
import { RELEASE_REPOSITORY } from "../../src/shared/release";
import { createTargets } from "../../src/targets/index";
import { COMMIT, context, fakeFetch, settings } from "./helpers";

const terraform = (target: TargetId, file: string) =>
  readFileSync(fileURLToPath(new URL(`../../../../deploy/terraform/${target}/${file}`, import.meta.url)), "utf8");

const credentials: Record<TargetId, StoredCredentials> = {
  digitalocean: { target: "digitalocean", token: "t" },
  aws: { target: "aws", kind: "profile", profile: "p" },
  gcp: {
    target: "gcp",
    serviceAccountJson: JSON.stringify({
      type: "service_account", project_id: "my-project-id", client_email: "d@example.com",
      private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
    }),
  },
  server: { target: "server" },
};

const targets = createTargets({ fetchFn: fakeFetch({}) });
const varsOf = (target: TargetId, over: Partial<SettingsInput> = {}, sshCidr = "", prepared = {}) =>
  targets[target].vars(context(target, credentials[target], { settings: settings(over), sshCidr }), prepared);

describe.each(TARGET_IDS)("%s", (target) => {
  const source = terraform(target, "variables.tf");
  // A variable block closes with "}" at the start of a line.
  const declared = new Map(Array.from(source.matchAll(/^variable "([^"]+)" \{\n([\s\S]*?)^\}/gm), (m) => [m[1]!, m[2]!]));
  const required = [...declared].filter(([, body]) => !/^\s*default\s*=/m.test(body)).map(([name]) => name);

  it("sets only declared variables, and every required one", () => {
    for (const over of [{}, { dnsZone: "example.com" }, { image: { kind: "custom", image: "registry.example.com/d:1" } as const }]) {
      const names = Object.keys(varsOf(target, over, "203.0.113.7/32"));
      expect([...declared.keys()]).toEqual(expect.arrayContaining(names));
      expect(names).toEqual(expect.arrayContaining(required));
    }
    expect([...declared.keys()]).toContain("extra_env");
  });

  it("builds the pinned commit, or runs the named image", () => {
    expect(varsOf(target)).toMatchObject({ build_from_git: `${RELEASE_REPOSITORY}.git#${COMMIT}` });
    expect(varsOf(target)).not.toHaveProperty("build_target");
    const custom = varsOf(target, { image: { kind: "custom", image: "registry.example.com/d:1" } });
    expect(custom).toMatchObject({ image: "registry.example.com/d:1" });
    expect(custom).not.toHaveProperty("build_from_git");
  });

  it("builds the Deployer from its own stage, in the repository of the record", () => {
    const over = { product: "deployer", repository: "https://github.example.com/team/draftmesh" } as const;
    const vars = targets[target].vars(context(target, credentials[target], over), {});
    expect(vars).toMatchObject({ build_from_git: `https://github.example.com/team/draftmesh.git#${COMMIT}`, build_target: "deployer" });
    expect([...declared.keys()]).toEqual(expect.arrayContaining(Object.keys(vars)));
    // Passed in the environment, where a name Terraform does not know is not even a warning.
    expect(declared.get("git_token")).toMatch(/^\s*sensitive\s*= true$/m);
    expect(terraform(target, "main.tf")).toMatch(/^\s*git_token\s*= var\.git_token$/m);
    expect(terraform(target, "main.tf")).toMatch(/^\s*build_target\s*= var\.build_target$/m);
  });

  it("names every kind of resource it creates", () => {
    const types = Array.from(terraform(target, "main.tf").matchAll(/^resource "([^"]+)"/gm), (m) => m[1]!);
    expect(types.length).toBeGreaterThan(0);
    expect(Object.keys(targets[target].resourceLabels).sort()).toEqual([...new Set(types)].sort());
  });

  it.skipIf(target === "server")("opening SSH changes the allowed addresses and nothing else", () => {
    const closed = varsOf(target);
    expect(closed.ssh_allowed_cidrs).toEqual([]);
    expect(varsOf(target, {}, "203.0.113.7/32")).toEqual({ ...closed, ssh_allowed_cidrs: ["203.0.113.7/32"] });
  });

  it.skipIf(target === "server")("limits the site through a declared variable, and says nothing while everyone may connect", () => {
    expect(varsOf(target)).not.toHaveProperty("web_allowed_cidrs");
    const limited = (over: object) => targets[target].vars(context(target, credentials[target], { settings: settings(), webLimit: ["104.16.0.0/13"], ...over }), {});
    expect(limited({})).toEqual({ ...varsOf(target), web_allowed_cidrs: ["104.16.0.0/13"] });
    // The app checks the server at its own address, also when it may not sign in.
    expect(limited({ sshCidr: "203.0.113.7/32" }).web_allowed_cidrs).toEqual(["104.16.0.0/13", "203.0.113.7/32"]);
    expect(limited({ webSelf: "203.0.113.8/32" }).web_allowed_cidrs).toEqual(["104.16.0.0/13", "203.0.113.8/32"]);

    expect(declared.get("web_allowed_cidrs")).toMatch(/default\s*= \["0\.0\.0\.0\/0"/);
    const main = terraform(target, "main.tf");
    expect(main.match(/= var\.web_allowed_cidrs$/gm)!.length).toBeGreaterThan(0);
    // What is open to everyone still: the way out, and HTTP/3 only while the site is.
    expect(main).toMatch(/web_open = contains\(var\.web_allowed_cidrs, "0\.0\.0\.0\/0"\)/);
  });

  it("signs in to the right place, and refuses while there is none", () => {
    const { ssh } = targets[target];
    const ctx = context(target, credentials[target], { outputs: { publicIp: "203.0.113.5", url: "https://docs.example.com" } });
    const user = { digitalocean: "root", aws: "ubuntu", gcp: "draftmesh", server: "admin" }[target];
    expect(ssh(ctx.record)).toEqual(target === "server" ? { host: "203.0.113.9", port: 2222, user } : { host: "203.0.113.5", port: 22, user });
    expect(() => ssh({ ...ctx.record, outputs: null, server: null })).toThrow();
  });
});

it("gcp: refuses SSH from everywhere but the allowed address, whatever the network's own rules say", () => {
  const block = (file: string, head: string): string => {
    const text = terraform("gcp", file);
    const start = text.indexOf(`${head} {\n`);
    expect(start).toBeGreaterThanOrEqual(0);
    return text.slice(start, text.indexOf("\n}", start));
  };
  for (const cidr of ["", "203.0.113.7/32"]) expect(varsOf("gcp", {}, cidr).close_other_ssh).toBe(true);
  // Off by default: someone who runs the configuration by hand may rely on the network's rules.
  expect(block("variables.tf", 'variable "close_other_ssh"')).toMatch(/^\s*default\s*=\s*false$/m);

  const deny = block("main.tf", 'resource "google_compute_firewall" "deny_ssh"');
  expect(deny).toMatch(/count = var\.close_other_ssh \? 1 : 0/);
  expect(deny).toMatch(/deny \{\s*protocol = "tcp"\s*ports\s*= \["22"\]/);
  expect(deny).toContain('source_ranges = ["0.0.0.0/0"]');
  expect(deny).toContain("target_tags   = [var.name]");
  const denied = Number(/priority\s*= (\d+)/.exec(deny)![1]);
  const allow = /priority\s*= var\.close_other_ssh \? (\d+) : (\d+)/.exec(block("main.tf", 'resource "google_compute_firewall" "ssh"'))!;
  // The lower number wins; 65534 is default-allow-ssh, and 1000 is what a rule without a priority gets.
  expect(Number(allow[1])).toBeLessThan(denied);
  expect(denied).toBeLessThan(65534);
  expect(allow[2]).toBe("1000");
});

it("gcp: refuses everyone else at the web ports while the site is limited", () => {
  const main = terraform("gcp", "main.tf");
  const deny = main.slice(main.indexOf('"deny_web" {'), main.indexOf("\n}", main.indexOf('"deny_web" {')));
  expect(deny).toMatch(/count = local\.web_open \? 0 : 1/);
  expect(deny).toMatch(/priority\s*= 1000/);
  expect(deny).toMatch(/protocol = "tcp"\s*ports\s*= \["80", "443"\]/);
  expect(deny).toMatch(/protocol = "udp"\s*ports\s*= \["443"\]/);
  // The same with and without the limit: Google changes the two rules in no fixed order, and a deny wins a tie.
  expect(main.slice(main.indexOf('"web" {'), main.indexOf('"deny_web" {'))).toMatch(/^  priority = 900$/m);
});

it("aws: keeps the text whose change would replace the firewall of a running server", () => {
  expect(terraform("aws", "main.tf")).toContain('description = "${local.what}: HTTP and HTTPS from anywhere, SSH from the allowed ranges"');
  expect(terraform("aws", "main.tf")).toContain('what = var.product == null ? "DraftMesh" : var.product.id');
});

it("a new size can be applied to a running server", () => {
  expect(terraform("gcp", "main.tf")).toMatch(/^\s*allow_stopping_for_update = true$/m);
  expect(terraform("digitalocean", "main.tf")).toMatch(/^\s*resize_disk = false$/m);
});

it("says nothing about SSH in the names of things", () => {
  for (const target of TARGET_IDS) expect(Object.values(targets[target].resourceLabels).join()).not.toMatch(/ssh/i);
});

it("server: takes the connection from the record and asks no provider anything", async () => {
  const { server } = targets;
  const ctx = context("server", { target: "server" });
  expect(await server.prepare(ctx)).toEqual({});
  expect(server.vars(ctx, {})).toMatchObject({ host: "203.0.113.9", ssh_port: 2222, ssh_user: "admin", ssh_private_key_path: "/tmp/deployment/id_ed25519" });
  expect(server.env({ target: "server" })).toEqual({});
  expect(await server.verify({ target: "server" })).toEqual({ accountId: "server", accountLabel: "Your own server" });
  expect(await server.options({ target: "server" }, undefined)).toMatchObject({ regions: [], zones: [], sizes: [], dnsZones: [] });
  await expect(server.verify({ target: "digitalocean", token: "t" })).rejects.toThrow();
});
