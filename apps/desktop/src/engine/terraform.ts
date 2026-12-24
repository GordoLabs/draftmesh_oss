import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { unzipSync } from "fflate";
import {
  DeployError, NothingFoundError,
  type PlannedChange, type Terraform, type TerraformEvent, type TerraformRun,
} from "../shared/internal";
import { makeRedactor, terraformError, type Diagnostic } from "./diagnostics";
import { rescueState } from "./rescue-state";

const VERSION = "1.17.3";
const SHA256: Record<string, string> = {
  darwin_amd64: "f5dc415ff9368b0856f3c97c90191bf4715f9f9cfcbd6e9c9926515cd1f9f2c4",
  darwin_arm64: "1ec818694f4905a016f34daf131ea6e8a058d1c8fb031eca3b63a19d1f22d184",
  linux_amd64: "c020da3e2b9e6ab1484119034bfe4233aa2b1669fc10e2455edded020ccd0510",
  linux_arm64: "f776c79bfd8ab9c2ddef36a2a2c27b8b44f9cd0ab56f7e6ce1e39e5884a985db",
  windows_amd64: "21755094fca331f6e29c07f8cb43fbf2827416ed35798eea32fcf6dade10b1b9",
};
const STALL_MS = 60_000;

const DATA_DISKS = new Set(["aws_ebs_volume.data", "google_compute_disk.data", "digitalocean_volume.data"]);

/** The only parent variables Terraform sees; the user's own TF_*, AWS_* and the like must not leak in. */
const PASSED_ENV = new Set([
  "PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR",
]);

// Relative, so a moved deployment folder still finds its state (the working folder is templates/<root>).
const BACKEND = `terraform {
  backend "local" {
    path = "../../state/terraform.tfstate"
  }
}
`;

const SETTINGS = "settings.tfvars.json";
const PLAN = "plan.bin";
const EVENT_ACTIONS = new Set(["create", "update", "delete", "read"]);
const LOG_LINES = 40;
/** In state/, once a destroy has removed something: what is missing after that is no surprise. */
const REMOVED = "destroy-removed-something";

interface ResourceChange {
  address: string;
  type: string;
  mode?: string;
  change: { actions: string[] };
}

/** Links between two resources are left out: some providers keep them without looking them up. */
const isOwnResource = ({ type, mode }: { type: string; mode?: string }): boolean =>
  mode !== "data" && !/_(association|attachment|assignment)$/.test(type);

type OnEvent = (e: TerraformEvent) => void;

interface LogMessage {
  "@message"?: string;
  type?: string;
  diagnostic?: { severity?: string; summary?: string; detail?: string; address?: string };
  hook?: { resource?: { addr?: string }; action?: string; elapsed_seconds?: number; output?: string };
  change?: { resource?: { addr?: string }; action?: string };
}

/** win32/arm64 runs the amd64 build: the AWS and Google providers have no arm64 one for Windows. */
export function terraformPlatform(platform: NodeJS.Platform, arch: string): string | null {
  const os = platform === "win32" ? "windows" : platform;
  const name = `${os}_${os === "windows" || arch === "x64" ? "amd64" : arch}`;
  return name in SHA256 ? name : null;
}

function toEvent(m: LogMessage): TerraformEvent | null {
  const message = m["@message"] ?? "";
  const target = m.hook ?? m.change;
  const action = target?.action && EVENT_ACTIONS.has(target.action) ? (target.action as TerraformEvent["action"]) : undefined;
  const about = {
    message,
    ...(target?.resource?.addr ? { address: target.resource.addr } : {}),
    ...(action ? { action } : {}),
    ...(m.hook?.elapsed_seconds !== undefined ? { elapsedSeconds: m.hook.elapsed_seconds } : {}),
  };
  switch (m.type) {
    case "init_output":
      return { kind: "init", message };
    case "refresh_start":
      return { ...about, kind: "start", action: "read" };
    case "refresh_complete":
      return { ...about, kind: "done", action: "read" };
    case "apply_start":
      return { ...about, kind: "start" };
    case "planned_change":
    case "apply_progress":
      return { ...about, kind: "progress" };
    case "provision_progress":
      return { ...about, kind: "progress", message: m.hook?.output ?? message };
    case "apply_complete":
    case "change_summary":
      return { ...about, kind: "done" };
    case "apply_errored":
    case "provision_errored":
      return { ...about, kind: "error" };
    case "diagnostic":
      return m.diagnostic?.severity === "error" ? { kind: "error", message: m.diagnostic.summary ?? message } : null;
    default:
      return null;
  }
}

function plannedAction(actions: string[]): PlannedChange["action"] | null {
  const removes = actions.includes("delete") || actions.includes("forget");
  if (actions.includes("create")) return removes ? "replace" : "create";
  if (removes) return "delete";
  return actions.includes("update") ? "update" : null;
}

function stopped(): DeployError {
  return new DeployError({
    title: "Stopped before it finished.",
    hint: "Anything already made is kept and remembered. You can try again, or remove the deployment.",
  });
}

export function createTerraform(opts: {
  toolsDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchFn?: typeof fetch;
  /** Used instead of the download, for tests. */
  binary?: string;
}): Terraform {
  const platform = opts.platform ?? process.platform;
  const build = terraformPlatform(platform, opts.arch ?? process.arch);
  const exe = platform === "win32" ? "terraform.exe" : "terraform";
  const binary = opts.binary ?? join(opts.toolsDir, `terraform_${VERSION}_${build}`, exe);
  const cacheDir = join(opts.toolsDir, "plugin-cache");
  const cliConfig = join(opts.toolsDir, "terraform.tfrc");

  // --- Getting Terraform ---

  let installing: Promise<void> | null = null;
  const watchers = new Set<(fraction: number) => void>();

  async function download(url: string): Promise<Buffer> {
    const stall = new AbortController();
    let timer = setTimeout(() => stall.abort(), STALL_MS);
    try {
      const response = await (opts.fetchFn ?? fetch)(url, { signal: stall.signal });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const total = Number(response.headers.get("content-length")) || 0;
      const chunks: Uint8Array[] = [];
      let received = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(), STALL_MS);
        chunks.push(value);
        received += value.length;
        // The rest is checking and unpacking.
        if (total) for (const watch of watchers) watch(Math.min(0.95, received / total));
      }
      return Buffer.concat(chunks);
    } catch (cause) {
      throw new DeployError({
        title: "The deployment tool could not be downloaded.",
        hint: "Check your internet connection, and any VPN or firewall, then try again.",
        detail: cause instanceof Error ? cause.message : String(cause),
      }, { cause });
    } finally {
      clearTimeout(timer);
    }
  }

  async function install(): Promise<void> {
    if (!build) {
      throw new DeployError({
        title: "This kind of computer is not supported.",
        hint: "Use the app on a Mac, or on a 64-bit Windows or Linux computer.",
      });
    }
    const zip = await download(`https://releases.hashicorp.com/terraform/${VERSION}/terraform_${VERSION}_${build}.zip`);
    if (createHash("sha256").update(zip).digest("hex") !== SHA256[build]) {
      throw new DeployError({
        title: "The downloaded deployment tool is not the one this app expects.",
        hint: "Nothing was installed. Try again. If it happens again, something on your network is changing downloads: try another network.",
      });
    }
    const program = unzipSync(zip, { filter: (file) => file.name === exe })[exe];
    if (!program) throw new Error("The Terraform archive holds no program");
    await mkdir(join(binary, ".."), { recursive: true, mode: 0o700 });
    const temp = `${binary}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(temp, program, { mode: 0o755 });
      await chmod(temp, 0o755);
      await rename(temp, binary);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  async function ensure(onProgress: (fraction: number) => void): Promise<void> {
    if (!opts.binary && !existsSync(binary)) {
      watchers.add(onProgress);
      installing ??= install().finally(() => {
        installing = null;
      });
      try {
        await installing;
      } finally {
        watchers.delete(onProgress);
      }
    }
    onProgress(1);
  }

  // --- Running it ---

  function childEnv(run: TerraformRun): Record<string, string> {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (!existsSync(cliConfig)) writeFileSync(cliConfig, "", { mode: 0o600 });
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value !== undefined && PASSED_ENV.has(name.toUpperCase())) env[name] = value;
    }
    return {
      ...env,
      CHECKPOINT_DISABLE: "1",
      TF_IN_AUTOMATION: "1",
      TF_PLUGIN_CACHE_DIR: cacheDir,
      TF_CLI_CONFIG_FILE: cliConfig,
      ...run.env,
    };
  }

  /**
   * Runs one command. With onEvent, stdout is Terraform's JSON log; without, it is returned whole.
   * `changesCloud`: a kill would lose track of what was made, so win32, which has no gentle signal,
   * lets it finish.
   */
  async function exec(
    run: TerraformRun, args: string[], failure: string, o: { onEvent?: OnEvent; changesCloud?: boolean } = {},
  ): Promise<string> {
    if (run.signal?.aborted) throw stopped();
    const redact = makeRedactor(run.redact);
    const diagnostics: Diagnostic[] = [];
    const log: string[] = [];
    const keep = (line: string): void => {
      if (!line.trim()) return;
      log.push(line);
      if (log.length > LOG_LINES) log.shift();
    };
    const onLine = (line: string): void => {
      let message: LogMessage | null = null;
      try {
        message = JSON.parse(line) as LogMessage | null;
      } catch {
        // Not every line is JSON.
      }
      if (typeof message !== "object" || message === null) return keep(line);
      if (message.type === "diagnostic" && message.diagnostic?.severity === "error") {
        const { summary = "", detail = "", address } = message.diagnostic;
        diagnostics.push({ summary, detail, ...(address ? { address } : {}) });
      }
      if (message.type === "provision_progress") keep(message.hook?.output ?? "");
      const event = toEvent(message);
      if (event) o.onEvent?.({ ...event, message: redact(event.message) });
    };

    const chunks: Buffer[] = [];
    const lines = (each: (line: string) => void): { push(b: Buffer): void; end(): void } => {
      const decoder = new StringDecoder("utf8");
      let rest = "";
      const take = (text: string): void => {
        const parts = (rest + text).split("\n");
        rest = parts.pop() ?? "";
        for (const part of parts) each(part.replace(/\r$/, ""));
      };
      return {
        push: (b) => take(decoder.write(b)),
        end: () => {
          take(decoder.end());
          if (rest) each(rest);
          rest = "";
        },
      };
    };
    const out = lines(onLine);
    const err = lines(keep);

    const code = await new Promise<number | null>((resolve, reject) => {
      const child: ChildProcess = spawn(binary, args, {
        cwd: join(run.folder, "templates", run.root),
        env: childEnv(run),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      // Once only: a second interrupt makes Terraform quit without waiting for the cloud.
      const interrupt = (): void => {
        if (platform !== "win32") child.kill("SIGINT");
        else if (!o.changesCloud) child.kill();
      };
      run.signal?.addEventListener("abort", interrupt, { once: true });
      child.stdout?.on("data", (b: Buffer) => (o.onEvent ? out.push(b) : chunks.push(b)));
      child.stderr?.on("data", (b: Buffer) => err.push(b));
      child.on("error", (cause) => {
        run.signal?.removeEventListener("abort", interrupt);
        reject(new DeployError({
          title: "The deployment tool could not start.",
          hint: "Security software may be blocking it. Allow this app, then try again.",
          detail: redact(cause.message),
        }));
      });
      child.on("close", (exit) => {
        run.signal?.removeEventListener("abort", interrupt);
        out.end();
        err.end();
        resolve(exit);
      });
    });

    if (code !== 0) {
      if (run.signal?.aborted) throw stopped();
      throw new DeployError(terraformError(failure, diagnostics, log, redact));
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  /** Best effort: the command's own result matters more, and init() repeats the rescue strictly. */
  function settleState(run: TerraformRun): void {
    const state = join(run.folder, "state", "terraform.tfstate");
    try {
      rescueState(run.folder);
      for (const path of [state, `${state}.backup`]) if (existsSync(path)) chmodSync(path, 0o600);
    } catch {
      // Left for the next init().
    }
  }

  // Terraform's plugin cache does not allow two inits at once.
  let lastInit: Promise<unknown> = Promise.resolve();

  async function init(run: TerraformRun, onEvent: OnEvent): Promise<void> {
    await ensure(() => {});
    const dir = join(run.folder, "templates", run.root);
    mkdirSync(join(run.folder, "state"), { recursive: true, mode: 0o700 });
    rescueState(run.folder);
    writeFileSync(join(dir, "backend_override.tf"), BACKEND, { mode: 0o600 });
    const args = ["init", "-input=false", "-no-color", "-json", "-reconfigure"];
    if (existsSync(join(dir, ".terraform.lock.hcl"))) args.push("-lockfile=readonly");
    const mine = lastInit.then(() => exec(run, args, "The deployment could not be prepared.", { onEvent }));
    lastInit = mine.catch(() => {});
    await mine;
  }

  function writePrivate(path: string, data: string): void {
    // The mode only applies to a new file, and Terraform keeps the mode of one that is there.
    rmSync(path, { force: true });
    writeFileSync(path, data, { mode: 0o600 });
  }

  const planFile = (folder: string): string => join(folder, PLAN);
  const discard = (folder: string): Promise<void> => rm(planFile(folder), { force: true });
  const varFile = (run: TerraformRun): string => `-var-file=${join(run.folder, SETTINGS)}`;

  async function readPlan(run: TerraformRun): Promise<ResourceChange[]> {
    const text = await exec(run, ["show", "-json", "-no-color", planFile(run.folder)], "The plan could not be read.");
    return (JSON.parse(text) as { resource_changes?: ResourceChange[] }).resource_changes ?? [];
  }

  /** The saved state names resources of this deployment. */
  function holdsResources(folder: string): boolean {
    const path = join(folder, "state", "terraform.tfstate");
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (!text.trim()) return false;
    const { resources = [] } = JSON.parse(text) as { resources?: { type: string; mode?: string; instances?: unknown[] }[] };
    return resources.some((r) => isOwnResource(r) && (r.instances?.length ?? 0) > 0);
  }

  return {
    ensure,
    discard,

    async plan(run, onEvent) {
      const file = planFile(run.folder);
      await discard(run.folder);
      try {
        await init(run, onEvent);
        writePrivate(join(run.folder, SETTINGS), JSON.stringify(run.vars, null, 2));
        writePrivate(file, "");
        await exec(run, ["plan", "-input=false", "-no-color", "-json", varFile(run), `-out=${file}`],
          "The plan could not be worked out.", { onEvent });
        const changes: PlannedChange[] = [];
        for (const { address, type, change } of await readPlan(run)) {
          const action = plannedAction(change.actions);
          if (DATA_DISKS.has(address) && !change.actions.every((a) => ["no-op", "read", "create", "update"].includes(a))) {
            throw new DeployError({
              title: "This change would delete the disk that holds your documents, so it was stopped.",
              hint: "Nothing was changed. Put the name, region, zone and disk size back as they were, and plan again. To move to another region, set up a new deployment.",
            });
          }
          if (action) changes.push({ address, type, action });
        }
        return changes;
      } catch (error) {
        await discard(run.folder);
        throw error;
      }
    },

    async apply(run, onEvent) {
      const file = planFile(run.folder);
      if (!existsSync(file)) {
        throw new DeployError({ title: "There is no reviewed plan to carry out.", hint: "Go back and review the changes again." });
      }
      try {
        await exec(run, ["apply", "-input=false", "-no-color", "-json", file],
          "The deployment did not finish.", { onEvent, changesCloud: true });
      } finally {
        settleState(run);
        await discard(run.folder);
      }
    },

    /**
     * In two steps, because a refresh drops what the provider does not find, and a plain destroy then
     * ends well with nothing destroyed and an empty state. Planning leaves the state as it is.
     */
    async destroy(run, onEvent, beforeChange) {
      const file = planFile(run.folder);
      const marker = join(run.folder, "state", REMOVED);
      const failure = "Not everything could be removed.";
      let removed = false;
      await discard(run.folder);
      try {
        await init(run, onEvent);
        writePrivate(join(run.folder, SETTINGS), JSON.stringify(run.vars, null, 2));
        writePrivate(file, "");
        await exec(run, ["plan", "-destroy", "-input=false", "-no-color", "-json", varFile(run), `-out=${file}`], failure, { onEvent });
        const finds = (await readPlan(run)).some((r) => isOwnResource(r) && r.change.actions.includes("delete"));
        if (!finds && !existsSync(marker) && holdsResources(run.folder)) {
          throw new NothingFoundError({
            title: "Nothing of this deployment was found in the connected account.",
            hint: "Nothing was deleted. If you already deleted the server in your provider's console, remove the deployment from the list. Otherwise it may still exist and cost money: check the console first.",
          });
        }
        if (run.signal?.aborted) throw stopped();
        await beforeChange();
        await exec(run, ["apply", "-input=false", "-no-color", "-json", file], failure, {
          onEvent(event) {
            removed ||= event.kind === "done" && event.action === "delete";
            onEvent(event);
          },
          changesCloud: true,
        });
      } finally {
        settleState(run);
        if (removed) {
          try {
            writePrivate(marker, "");
          } catch {
            // The next destroy is only more careful without it.
          }
        }
        await discard(run.folder);
      }
    },

    async outputs(run) {
      await init(run, () => {});
      const found = JSON.parse(await exec(run, ["output", "-json", "-no-color"], "The deployment's details could not be read.")) as
        Record<string, { value: unknown }>;
      return Object.fromEntries(Object.entries(found).map(([name, { value }]) =>
        [name, typeof value === "string" ? value : JSON.stringify(value)]));
    },
  };
}
