import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRedactor, terraformError } from "../../src/engine/diagnostics";
import { createTerraform, terraformPlatform } from "../../src/engine/terraform";
import { DeployError, NothingFoundError, type TerraformEvent, type TerraformRun } from "../../src/shared/internal";

const unix = process.platform !== "win32";
const SECRET = ["s3cr3t", "value", "for", "tests"].join("-");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dm-terraform-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

interface Step {
  lines?: (object | string)[];
  code?: number;
  stderr?: string;
  /** Wait for an interrupt, then exit with `code`. */
  hang?: boolean;
  /** Files to write, relative to the working folder. */
  files?: Record<string, string>;
}

/** Stands in for Terraform: plays back `steps` by subcommand and records how it was called. */
function fake(steps: Record<string, Step>): string {
  const path = join(dir, "fake-terraform.mjs");
  writeFileSync(path, `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const steps = ${JSON.stringify(steps)};
const args = process.argv.slice(2);
const step = steps[args[0]] ?? {};
appendFileSync(${JSON.stringify(join(dir, "calls.jsonl"))}, JSON.stringify({ args, cwd: process.cwd(), env: process.env, backend: existsSync("backend_override.tf") }) + "\\n");
for (const [name, text] of Object.entries(step.files ?? {})) writeFileSync(name, text);
const bytes = Buffer.from((step.lines ?? []).map((l) => (typeof l === "string" ? l : JSON.stringify(l)) + "\\n").join(""));
// Cut mid-line and mid-character.
for (let i = 0; i < bytes.length; i += 37) {
  process.stdout.write(bytes.subarray(i, i + 37));
  if (i < 400) await new Promise((r) => setTimeout(r, 1));
}
if (step.stderr) process.stderr.write(step.stderr);
if (step.hang) {
  process.on("SIGINT", () => { appendFileSync(${JSON.stringify(join(dir, "interrupted"))}, "x"); process.exit(step.code ?? 1); });
  process.stdout.write(JSON.stringify({ type: "apply_start", "@message": "hanging" }) + "\\n");
  setInterval(() => {}, 1000);
} else process.exitCode = step.code ?? 0;
`, { mode: 0o755 });
  return path;
}

interface Call { args: string[]; cwd: string; env: Record<string, string>; backend: boolean }
const calls = (): Call[] =>
  readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Call);

function setup(steps: Record<string, Step>, extra: Partial<TerraformRun> = {}) {
  const folder = join(dir, "deployment");
  mkdirSync(join(folder, "templates", "aws"), { recursive: true });
  const run: TerraformRun = { root: "aws", folder, vars: { domain: "docs.example.com" }, env: {}, redact: [SECRET], ...extra };
  const events: TerraformEvent[] = [];
  const terraform = createTerraform({ toolsDir: join(dir, "tools"), binary: fake(steps) });
  /** The commands that had run each time a destroy said that it is about to change something. */
  const changing: string[][] = [];
  const beforeChange = async (): Promise<void> => void changing.push(calls().map((c) => c.args[0]!));
  return { terraform, run, folder, events, changing, beforeChange, onEvent: (e: TerraformEvent) => void events.push(e) };
}

const shown = (...changes: [string, string[]][]): Step => ({
  lines: [{ resource_changes: changes.map(([address, actions]) => ({ address, type: address.split(".")[0], change: { actions } })) }],
});

async function failure(promise: Promise<unknown>): Promise<DeployError> {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(DeployError);
  return error as DeployError;
}

describe.skipIf(!unix)("running terraform", () => {
  it("plans: init, plan and show, and maps the changes", async () => {
    const t = setup({
      init: { lines: [{ type: "init_output", "@message": "Initializing provider plugins..." }] },
      plan: {
        lines: [
          "not json",
          { type: "planned_change", "@message": "aws_instance.this: Plan to replace", change: { resource: { addr: "aws_instance.this" }, action: "replace" } },
          { type: "change_summary", "@message": "Plan: 1 to add" },
        ],
      },
      show: shown(
        ["aws_instance.this", ["delete", "create"]], ["aws_eip.this", ["create"]], ["aws_ebs_volume.data", ["update"]],
        ["aws_vpc.this", ["no-op"]], ["data.aws_ami.ubuntu", ["read"]], ["aws_key_pair.this", ["delete"]],
      ),
    });
    writeFileSync(join(t.folder, "templates", "aws", ".terraform.lock.hcl"), "");
    expect(await t.terraform.plan(t.run, t.onEvent)).toEqual([
      { address: "aws_instance.this", type: "aws_instance", action: "replace" },
      { address: "aws_eip.this", type: "aws_eip", action: "create" },
      { address: "aws_ebs_volume.data", type: "aws_ebs_volume", action: "update" },
      { address: "aws_key_pair.this", type: "aws_key_pair", action: "delete" },
    ]);
    expect(t.events).toEqual([
      { kind: "init", message: "Initializing provider plugins..." },
      { kind: "progress", address: "aws_instance.this", message: "aws_instance.this: Plan to replace" },
      { kind: "done", message: "Plan: 1 to add" },
    ]);
    const [init, plan] = calls();
    expect(init?.args).toContain("-lockfile=readonly");
    expect(init?.backend).toBe(true);
    expect(init?.cwd.endsWith(join("templates", "aws"))).toBe(true);
    expect(plan?.args).toContain(`-out=${join(t.folder, "plan.bin")}`);
    expect(JSON.parse(readFileSync(join(t.folder, "settings.tfvars.json"), "utf8"))).toEqual({ domain: "docs.example.com" });
    for (const file of ["plan.bin", "settings.tfvars.json"]) expect(statSync(join(t.folder, file)).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["aws_ebs_volume.data", ["delete"]], ["google_compute_disk.data", ["delete", "create"]],
    ["digitalocean_volume.data", ["create", "delete"]], ["aws_ebs_volume.data", ["forget"]],
  ] as [string, string[]][])("refuses a plan that removes %s (%j)", async (address, actions) => {
    const t = setup({ show: shown(["aws_eip.this", ["create"]], [address, actions]) });
    const error = await failure(t.terraform.plan(t.run, t.onEvent));
    expect(error.user.title).toMatch(/disk that holds your documents/);
    expect(existsSync(join(t.folder, "plan.bin"))).toBe(false);
    await failure(t.terraform.apply(t.run, t.onEvent));
    expect(calls().some((c) => c.args[0] === "apply")).toBe(false);
  });

  it("drops an earlier plan when planning fails", async () => {
    const t = setup({ plan: { code: 1 } });
    writeFileSync(join(t.folder, "plan.bin"), "older");
    await failure(t.terraform.plan(t.run, t.onEvent));
    expect(existsSync(join(t.folder, "plan.bin"))).toBe(false);
  });

  it("applies the saved plan, streams events across chunk boundaries, then deletes the plan", async () => {
    const hook = { resource: { addr: "terraform_data.deploy" }, action: "create" };
    const t = setup({
      apply: {
        lines: [
          { type: "apply_start", "@message": "creating", hook },
          { type: "provision_progress", "@message": "log", hook: { ...hook, output: `Pulling caf\u00e9 \u{1F433} ${SECRET}` } },
          { type: "apply_progress", "@message": "still", hook: { ...hook, elapsed_seconds: 10 } },
          { type: "apply_complete", "@message": "made", hook: { ...hook, elapsed_seconds: 12 } },
          { type: "diagnostic", "@message": "careful", diagnostic: { severity: "warning", summary: "careful" } },
        ],
      },
    });
    writeFileSync(join(t.folder, "plan.bin"), "plan");
    await t.terraform.apply(t.run, t.onEvent);
    const address = "terraform_data.deploy";
    expect(t.events).toEqual([
      { kind: "start", address, action: "create", message: "creating" },
      { kind: "progress", address, action: "create", message: "Pulling caf\u00e9 \u{1F433} [hidden]" },
      { kind: "progress", address, action: "create", elapsedSeconds: 10, message: "still" },
      { kind: "done", address, action: "create", elapsedSeconds: 12, message: "made" },
    ]);
    expect(existsSync(join(t.folder, "plan.bin"))).toBe(false);
    expect(calls()[0]?.args.some((a) => a.startsWith("-var"))).toBe(false);
  });

  it("reports a failed apply with redacted details, deletes the plan and keeps the newest state", async () => {
    const t = setup({
      apply: {
        code: 1,
        files: { "errored.tfstate": "newest" },
        lines: [
          { type: "apply_errored", "@message": `failed ${SECRET}`, hook: { resource: { addr: "aws_instance.this" }, action: "create" } },
          {
            type: "diagnostic", "@message": "Error",
            diagnostic: { severity: "error", summary: "creating EC2 Instance", detail: `VcpuLimitExceeded: token ${SECRET} abc`, address: "aws_instance.this" },
          },
        ],
        stderr: `trace ${SECRET}\n`,
      },
    }, { redact: [SECRET, "abc", ""] });
    mkdirSync(join(t.folder, "state"));
    writeFileSync(join(t.folder, "state", "terraform.tfstate"), "older");
    writeFileSync(join(t.folder, "plan.bin"), "plan");
    const { user } = await failure(t.terraform.apply(t.run, t.onEvent));
    expect(user.title).toMatch(/reached one of its limits/);
    expect(user.detail).toContain("creating EC2 Instance (aws_instance.this)");
    expect(user.detail).toContain("token [hidden] abc");
    expect(JSON.stringify([user, t.events])).not.toContain(SECRET);
    expect(t.events.map((e) => e.kind)).toEqual(["error", "error"]);
    expect(existsSync(join(t.folder, "plan.bin"))).toBe(false);
    expect(readFileSync(join(t.folder, "state", "terraform.tfstate"), "utf8")).toBe("newest");
    const kept = readdirSync(join(t.folder, "state")).find((f) => f.includes(".before-")) ?? "";
    expect(readFileSync(join(t.folder, "state", kept), "utf8")).toBe("older");
  });

  it("does not plan while the newest state cannot be put in place", async () => {
    const t = setup({});
    mkdirSync(join(t.folder, "state", "terraform.tfstate", "in-the-way"), { recursive: true });
    writeFileSync(join(t.folder, "templates", "aws", "errored.tfstate"), "newest");
    expect((await failure(t.terraform.plan(t.run, t.onEvent))).user.title).toMatch(/could not be saved/);
    expect(existsSync(join(dir, "calls.jsonl"))).toBe(false);
    expect(readFileSync(join(t.folder, "templates", "aws", "errored.tfstate"), "utf8")).toBe("newest");
  });

  it("keeps the user's own cloud and Terraform variables away from the child", async () => {
    for (const name of ["AWS_PROFILE", "TF_VAR_domain", "TF_CLI_ARGS", "GOOGLE_PROJECT", "DIGITALOCEAN_TOKEN"]) vi.stubEnv(name, "leak");
    vi.stubEnv("https_proxy", "http://proxy.example.com");
    const t = setup({ output: { lines: [{ url: { value: "https://docs.example.com" }, count: { value: 2 } }] } }, { env: { TF_VAR_extra_env: "{}" } });
    expect(await t.terraform.outputs(t.run)).toEqual({ url: "https://docs.example.com", count: "2" });
    for (const { env } of calls()) {
      expect(Object.values(env)).not.toContain("leak");
      expect(env).toMatchObject({ CHECKPOINT_DISABLE: "1", TF_IN_AUTOMATION: "1", TF_VAR_extra_env: "{}", https_proxy: "http://proxy.example.com" });
      expect(existsSync(env.TF_PLUGIN_CACHE_DIR ?? "")).toBe(true);
      expect(readFileSync(env.TF_CLI_CONFIG_FILE ?? "", "utf8")).toBe("");
    }
  });

  const state = (...resources: [string, string, number][]) => JSON.stringify({
    resources: resources.map(([type, mode, n]) => ({ type, mode, instances: Array(n).fill({}) })),
  });
  const holding = (t: ReturnType<typeof setup>, text: string): string => {
    const path = join(t.folder, "state", "terraform.tfstate");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
    return path;
  };

  it("destroys what a destroy plan names, without a prompt", async () => {
    const t = setup({
      show: shown(["a.b", ["delete"]]),
      apply: { lines: [{ type: "apply_start", "@message": "x", hook: { resource: { addr: "a.b" }, action: "delete" } }] },
    });
    holding(t, state(["a", "managed", 1]));
    await t.terraform.destroy(t.run, t.onEvent, t.beforeChange);
    expect(t.events).toEqual([{ kind: "start", address: "a.b", action: "delete", message: "x" }]);
    expect(calls().map((c) => c.args[0])).toEqual(["init", "plan", "show", "apply"]);
    expect(t.changing).toEqual([["init", "plan", "show"]]);
    expect(calls()[1]?.args).toEqual(expect.arrayContaining(["-destroy", `-out=${join(t.folder, "plan.bin")}`]));
    expect(existsSync(join(t.folder, "plan.bin"))).toBe(false);
  });

  it.each([
    ["nothing is left to destroy", []],
    ["only links between resources are", [["aws_eip_association.this", ["delete"]]]],
  ] as [string, [string, string[]][]][])("refuses to destroy when the account holds none of the resources: %s", async (_what, changes) => {
    const t = setup({ show: shown(...changes) });
    const held = state(["aws_instance", "managed", 1], ["aws_eip_association", "managed", 1]);
    const path = holding(t, held);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await failure(t.terraform.destroy(t.run, t.onEvent, t.beforeChange));
      expect(error).toBeInstanceOf(NothingFoundError);
      expect(error.user.title).toMatch(/Nothing of this deployment was found/);
    }
    expect(t.changing).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(held);
    expect(calls().some((c) => c.args[0] === "apply")).toBe(false);
  });

  it.each([
    ["no state", null], ["an empty state", state()], ["nothing but data in the state", state(["aws_ami", "data", 1], ["aws_eip", "managed", 0])],
  ])("destroys nothing without complaint when there is %s", async (_what, text) => {
    const t = setup({ show: shown() });
    if (text !== null) holding(t, text);
    await t.terraform.destroy(t.run, t.onEvent, t.beforeChange);
  });

  it.each(["init", "plan", "show"])("does not speak of a change when %s fails", async (command) => {
    const t = setup({ show: shown(["a.b", ["delete"]]), [command]: { code: 1 } });
    holding(t, state(["a", "managed", 1]));
    expect(await failure(t.terraform.destroy(t.run, t.onEvent, t.beforeChange))).not.toBeInstanceOf(NothingFoundError);
    expect(t.changing).toEqual([]);
  });

  it("deletes nothing when the change could not be put on record", async () => {
    const t = setup({ show: shown(["a.b", ["delete"]]) });
    holding(t, state(["a", "managed", 1]));
    await expect(t.terraform.destroy(t.run, t.onEvent, async () => { throw new Error("disk full"); })).rejects.toThrow("disk full");
    expect(calls().some((c) => c.args[0] === "apply")).toBe(false);
  });

  it("accepts that the rest is gone after a destroy that removed something and then failed", async () => {
    const t = setup({
      show: shown(["aws_instance.this", ["delete"]]),
      apply: { code: 1, lines: [{ type: "apply_complete", "@message": "gone", hook: { resource: { addr: "aws_instance.this" }, action: "delete" } }] },
    });
    holding(t, state(["aws_instance", "managed", 1], ["aws_vpc", "managed", 1]));
    expect((await failure(t.terraform.destroy(t.run, t.onEvent, t.beforeChange))).user.title).toMatch(/Not everything/);
    fake({ show: shown() });
    await t.terraform.destroy(t.run, t.onEvent, t.beforeChange);
  });

  it("interrupts once on abort and reports it as stopped", async () => {
    const stop = new AbortController();
    const t = setup({ apply: { hang: true, code: 1 } }, { signal: stop.signal });
    writeFileSync(join(t.folder, "plan.bin"), "plan");
    const { user } = await failure(t.terraform.apply(t.run, () => stop.abort()));
    expect(user.title).toMatch(/Stopped/);
    expect(readFileSync(join(dir, "interrupted"), "utf8")).toBe("x");
    await failure(t.terraform.plan(t.run, t.onEvent));
    expect(calls()).toHaveLength(1);
  });

  it("never runs two inits at once", async () => {
    const t = setup({ init: { hang: true, code: 1 } });
    const stop = new AbortController();
    const first = failure(t.terraform.outputs({ ...t.run, signal: stop.signal }));
    await vi.waitFor(() => expect(calls()).toHaveLength(1));
    const later = new AbortController();
    const second = failure(t.terraform.outputs({ ...t.run, signal: later.signal }));
    await new Promise((r) => setTimeout(r, 150));
    expect(calls()).toHaveLength(1);
    later.abort();
    stop.abort();
    await Promise.all([first, second]);
    expect(calls()).toHaveLength(1);
  });
});

describe("getting terraform", () => {
  const options = { platform: "linux", arch: "x64" } as const;

  it("picks the build for each computer", () => {
    expect(terraformPlatform("darwin", "arm64")).toBe("darwin_arm64");
    expect(terraformPlatform("linux", "x64")).toBe("linux_amd64");
    expect(terraformPlatform("win32", "arm64")).toBe("windows_amd64");
    expect(terraformPlatform("linux", "ia32")).toBeNull();
    expect(terraformPlatform("freebsd", "x64")).toBeNull();
  });

  it("refuses a download with another checksum, once for all callers, and can try again", async () => {
    const zip = zipSync({ terraform: new TextEncoder().encode("not terraform") });
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(zip as BodyInit, { headers: { "content-length": String(zip.length) } }));
    const terraform = createTerraform({ toolsDir: dir, fetchFn, ...options });
    const seen: number[] = [];
    const both = await Promise.all([failure(terraform.ensure((f) => seen.push(f))), failure(terraform.ensure(() => {}))]);
    expect(both[0].user.title).toMatch(/not the one this app expects/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe("https://releases.hashicorp.com/terraform/1.17.3/terraform_1.17.3_linux_amd64.zip");
    expect(seen).toEqual([0.95]);
    expect(readdirSync(dir)).toEqual([]);
    await failure(terraform.ensure(() => {}));
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("reports a failed download, and downloads nothing when it is there", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response("", { status: 503 }));
    const terraform = createTerraform({ toolsDir: dir, fetchFn, ...options });
    expect((await failure(terraform.ensure(() => {}))).user.title).toMatch(/could not be downloaded/);
    mkdirSync(join(dir, "terraform_1.17.3_linux_amd64"));
    writeFileSync(join(dir, "terraform_1.17.3_linux_amd64", "terraform"), "");
    const done = vi.fn();
    await terraform.ensure(done);
    expect(done).toHaveBeenCalledWith(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("installs a download whose checksum matches", async () => {
    const zip = zipSync({ "LICENSE.txt": new Uint8Array(3), terraform: new TextEncoder().encode("program") });
    const real = createHash("sha256").update(zip).digest("hex");
    vi.resetModules();
    vi.doMock("node:crypto", async (load) => {
      const actual = await load<typeof import("node:crypto")>();
      // The pinned checksum cannot be met by a fixture, so the digest of this one zip is swapped.
      const pinned = "c020da3e2b9e6ab1484119034bfe4233aa2b1669fc10e2455edded020ccd0510";
      return {
        ...actual,
        createHash: () => ({ update: (b: Buffer) => ({ digest: () => (actual.createHash("sha256").update(b).digest("hex") === real ? pinned : "") }) }),
      };
    });
    try {
      const { createTerraform: create } = await import("../../src/engine/terraform");
      await create({ toolsDir: dir, fetchFn: async () => new Response(zip as BodyInit), ...options }).ensure(() => {});
    } finally {
      vi.doUnmock("node:crypto");
      vi.resetModules();
    }
    const installed = join(dir, "terraform_1.17.3_linux_amd64");
    expect(readdirSync(installed)).toEqual(["terraform"]);
    expect(readFileSync(join(installed, "terraform"), "utf8")).toBe("program");
    if (unix) expect(statSync(join(installed, "terraform")).mode & 0o111).toBe(0o111);
  });
});

describe("explaining failures", () => {
  const plain = (text: string) => text;
  it.each([
    ["Error acquiring the state lock", /still running/],
    ["dial tcp: lookup api.example.com: no such host", /could not reach the internet/],
    ["timeout - last error: dial tcp 203.0.113.7:22: connection refused", /sign in to the server/],
    ["InvalidClientTokenId: The security token included in the request is invalid", /did not accept/],
    ["POST https://api.example.com/v2/droplets: 401 (request \"x\") Unable to\nauthenticate you", /did not accept/],
    ["googleapi: Error 403: Required 'compute.disks.create' permission for 'projects/x'", /not allowed/],
    ["googleapi: Error 403: Quota 'CPUS' exceeded. Limit: 8.0 in region us-central1", /limits/],
    ["422 creating this/these droplet(s) will exceed your droplet limit", /limits/],
    ["InvalidKeyPair.Duplicate: The keypair already exists", /already exists/],
    ["remote-exec provisioner error", /did not finish/],
    ["Something else entirely", /^Fallback$/],
  ])("%s", (detail, title) => {
    expect(terraformError("Fallback", [{ summary: "Error", detail }], [], plain).title).toMatch(title);
  });

  it("redacts before it shortens, so a cut never leaves part of a secret", () => {
    const secret = `${"k".repeat(30)}"\n${"m".repeat(30)}`;
    const redact = makeRedactor([secret]);
    const { detail = "" } = terraformError("x", [{ summary: "", detail: "a".repeat(5985) + secret }], ["b".repeat(1980), secret], redact);
    expect(detail).not.toMatch(/kk|mm/);
    expect(detail.length).toBeLessThan(8100);
    expect(redact(JSON.stringify({ secret }))).not.toMatch(/kk|mm/);
    expect(redact("only mm" + "m".repeat(28))).toBe("only [hidden]");
  });
});
