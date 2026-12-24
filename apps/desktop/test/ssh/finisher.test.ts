import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { bootCommand, readBoot, readSetupLink, RERUN_INSTALL, rerunLogCommand, rerunState, setupLogCommand } from "../../src/ssh/boot-log";
import { SshError } from "../../src/ssh/client";
import { createFinisher } from "../../src/ssh/finisher";
import { DeployError, type ExecResult, type FinishUpdate, type SshTarget } from "../../src/shared/internal";

const DOMAIN = "docs.example.com";
const IP = "203.0.113.9";
const MINUTE = 60_000;
const LINK = `https://${DOMAIN}/auth/setup?token=first-link`;
const RUNNING = `DraftMesh is running at https://${DOMAIN}`;
const STARTED = "draftmesh-bootstrap: started. The one-time setup link is in: docker compose logs draftmesh";

/** Time passes only when every loop is asleep, and then jumps to the next one that wakes. */
class Clock {
  time = 0;
  private sleepers: { at: number; wake: () => void }[] = [];
  now = (): number => this.time;
  sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    const sleeper = { at: this.time + ms, wake: resolve };
    this.sleepers.push(sleeper);
    signal?.addEventListener("abort", () => {
      this.sleepers = this.sleepers.filter((s) => s !== sleeper);
      reject(signal.reason);
    }, { once: true });
  });
  async run<T>(work: Promise<T>, limit = 24 * 60 * MINUTE): Promise<T> {
    let settled = false;
    work.then(() => { settled = true; }, () => { settled = true; });
    for (;;) {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      if (settled) return work;
      const next = this.sleepers.sort((a, b) => a.at - b.at).shift();
      if (!next || next.at > limit) throw new Error(`stuck at ${this.time} ms`);
      this.time = next.at;
      next.wake();
    }
  }
}

const unreachable = (): SshError => new SshError("unreachable", { title: "The server cannot be reached", hint: "" });
const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });

function setup(world: {
  dns?: (t: number) => string[];
  boot?: (t: number) => string;
  log?: (t: number) => string;
  /** The machine takes SSH connections. */
  ssh?: (t: number) => boolean;
  site?: (t: number) => boolean;
  /** The code of the network error while the site is down. */
  siteError?: string;
  owner?: boolean;
  /** The body of a setup page that answers 200. */
  setupPage?: string;
  exec?: (command: string, target: SshTarget) => ExecResult | undefined;
}) {
  const clock = new Clock();
  const updates: FinishUpdate[] = [];
  const commands: { at: number; command: string; hostKey: string | null }[] = [];
  const requests: { at: number; url: string }[] = [];
  const pinned: string[] = [];
  const abort = new AbortController();
  const finisher = createFinisher({
    now: clock.now,
    sleep: clock.sleep,
    resolve4: async () => (world.dns ?? (() => [IP]))(clock.time),
    fetchFn: (async (input: string) => {
      const url = String(input);
      requests.push({ at: clock.time, url });
      if (!(world.site ?? (() => true))(clock.time)) throw new TypeError("fetch failed", { cause: { code: world.siteError } });
      if (url.endsWith("/auth/setup")) {
        return world.owner ? new Response(null, { status: 302, headers: { location: "/auth/login" } }) : new Response(world.setupPage ?? "page");
      }
      return new Response("{}");
    }) as unknown as typeof fetch,
    ssh: {
      async exec(target, command) {
        if (world.ssh && !world.ssh(clock.time)) throw unreachable();
        commands.push({ at: clock.time, command, hostKey: target.hostKey });
        if (target.hostKey === null) target.onHostKey?.("SHA256:first");
        const custom = world.exec?.(command, target);
        if (custom) return custom;
        if (command.includes("BOOTLOG")) return ok((world.boot ?? (() => STARTED))(clock.time));
        if (command.includes("logs")) return ok((world.log ?? (() => `${LINK}\n${RUNNING}\n`))(clock.time));
        return ok("");
      },
    },
  });
  const target: SshTarget = {
    host: IP, port: 22, user: "root", auth: { privateKey: "unused" }, hostKey: null, onHostKey: (f) => pinned.push(f),
  };
  const follow = (bootLogCommand: string | null = "BOOTLOG", rerunInstall = false) => clock.run(finisher.follow({
    domain: DOMAIN, publicIp: IP, ssh: target, bootLogCommand, rerunInstall, signal: abort.signal, onUpdate: (u) => updates.push(u),
  }));
  return { clock, updates, commands, requests, pinned, abort, finisher, target, follow };
}

const failure = async (promise: Promise<unknown>): Promise<DeployError> => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(DeployError);
  return error as DeployError;
};

test("follows a new machine from no SSH to a site that answers", async () => {
  const w = setup({
    ssh: (t) => t >= 2 * MINUTE,
    boot: (t) => (t >= 9 * MINUTE ? `draftmesh-bootstrap: installing Docker\n${STARTED}` : "\u001b[32mdraftmesh-bootstrap: installing Docker\u001b[0m"),
    site: (t) => t >= 11 * MINUTE,
  });
  await w.follow();
  expect(w.updates.at(0)).toMatchObject({ dnsState: "waiting", installState: "active", siteState: "pending", setupUrl: null });
  expect(w.updates.at(-1)).toEqual({
    publicIp: IP, dnsState: "resolved", dnsFound: [IP], installState: "done",
    installLines: ["draftmesh-bootstrap: installing Docker", "draftmesh-bootstrap: started"], siteState: "done", setupUrl: LINK,
  });
  expect(w.updates.some((u) => u.installState === "active" && u.installLines[0] === "draftmesh-bootstrap: installing Docker")).toBe(true);
  expect(w.updates.some((u) => u.siteState === "active" && u.setupUrl === LINK)).toBe(true);
  expect(new Set(w.updates.map((u) => JSON.stringify(u))).size).toBe(w.updates.length);
  expect(w.commands.filter((c) => c.command.includes("restart caddy"))).toHaveLength(1);
  expect(w.pinned).toEqual(["SHA256:first"]);
  expect(w.commands.slice(1).every((c) => c.hostKey === "SHA256:first")).toBe(true);
});

test("waits for hours while the DNS record is wrong and the site does not answer", async () => {
  const w = setup({
    dns: (t) => (t < 5 * MINUTE ? [] : t < 300 * MINUTE ? ["198.51.100.1"] : [IP, "198.51.100.1"]),
    site: (t) => t >= 301 * MINUTE,
  });
  await w.follow();
  const states = w.updates.map((u) => u.dnsState).filter((s, i, all) => s !== all[i - 1]);
  expect(states).toEqual(["waiting", "wrong", "resolved"]);
  expect(w.updates.find((u) => u.dnsState === "wrong")?.dnsFound).toEqual(["198.51.100.1"]);
  // Nobody to ask before the name exists, and nothing to ask a certificate for before it is right.
  expect(w.requests[0]!.at).toBe(5 * MINUTE);
  expect(w.commands.find((c) => c.command.includes("restart caddy"))!.at).toBeGreaterThanOrEqual(300 * MINUTE);
});

test.each<[string, string | null]>([["a new machine", "BOOTLOG"], ["the user's own server", null]])(
  "a site that answers is a success, also when its name leads to another address than expected (%s)",
  async (_name, bootLogCommand) => {
    const w = setup({ dns: () => ["198.51.100.1"], site: (t) => t >= 3 * MINUTE });
    await w.follow(bootLogCommand);
    expect(w.updates.some((u) => u.dnsState === "wrong")).toBe(true);
    expect(w.updates.at(-1)).toMatchObject({ dnsState: "resolved", dnsFound: ["198.51.100.1"], installState: "done", siteState: "done", setupUrl: LINK });
    expect(w.clock.time).toBeLessThan(4 * MINUTE);
  },
);

test("a slow setup link does not turn the address wrong again after the site answered", async () => {
  // Each look at the log takes 5 seconds, so the address is looked up again meanwhile.
  const w = setup({ dns: () => ["198.51.100.1"], log: () => { w.clock.time += 5000; return ""; } });
  await w.follow(null);
  const first = w.updates.findIndex((u) => u.siteState === "done");
  expect(w.updates.slice(first).every((u) => u.dnsState === "resolved")).toBe(true);
});

test.each([
  ["a message of the script", "draftmesh-bootstrap: installing Docker\ndraftmesh-bootstrap: Docker is installed but not running", "installation on the server failed"],
  ["a script that just ended", "E: Unable to locate package\n@@draftmesh-deployer-state\nrunning=\nstatus: error", "installation on the server failed"],
  ["an image it cannot get", "draftmesh-bootstrap: could not pull ghcr.io/example/nope:1", "could not download the DraftMesh image"],
])("reports an install that failed with %s", async (_name, boot, title) => {
  const w = setup({ boot: () => boot, site: () => false });
  const error = await failure(w.follow());
  expect(error.user.title).toContain(title);
  expect(error.user.detail).toContain(boot.split("\n")[0]);
  expect(w.updates.at(-1)?.installState).toBe("failed");
});

test("an install that never ends stops after 30 minutes", async () => {
  const w = setup({ boot: () => "still building", site: () => false });
  expect((await failure(w.follow())).user.title).toContain("30 minutes");
  expect(w.clock.time).toBe(30 * MINUTE);
});

test("ignores a setup link to another site", async () => {
  const w = setup({ log: () => `https://evil.example.com/auth/setup?token=x\n${RUNNING}` });
  await w.follow();
  expect(w.updates.every((u) => u.setupUrl === null)).toBe(true);
});

test("remote access closed but the site up is a success", async () => {
  const w = setup({ ssh: () => false, site: (t) => t >= 20 * MINUTE });
  await w.follow();
  expect(w.updates.at(-1)).toMatchObject({ installState: "done", siteState: "done", setupUrl: null });
  expect(w.updates.some((u) => u.installLines.at(-1)?.includes("Remote access to the server does not work"))).toBe(true);
});

test("remote access closed and no site is an error in the end", async () => {
  const w = setup({ ssh: () => false, site: () => false });
  expect((await failure(w.follow())).user.title).toBe("The server cannot be reached");
  expect(w.clock.time).toBe(25 * MINUTE);
});

test("a changed host key is not waited out", async () => {
  const w = setup({ site: () => false, exec: () => { throw new SshError("hostKey", { title: "The server's identity has changed", hint: "" }); } });
  expect((await failure(w.follow())).user.title).toContain("identity");
  expect(w.clock.time).toBe(0);
});

test("a certificate that never comes is an error 15 minutes after the install", async () => {
  const w = setup({ site: () => false });
  const error = await failure(w.follow(null));
  expect(error.user.title).toContain("certificate");
  expect(w.clock.time).toBe(15 * MINUTE);
  expect(w.updates.at(-1)?.siteState).toBe("failed");
});

test("a name only this computer cannot look up is not blamed on the certificate", async () => {
  const w = setup({ site: () => false, siteError: "ENOTFOUND" });
  expect((await failure(w.follow(null))).user.title).toContain("does not see the new web address");
});

test("a finished server is left alone: no restart, and no stale link once there is an owner", async () => {
  const w = setup({ owner: true });
  await w.follow(null);
  expect(w.updates.at(-1)).toMatchObject({ installState: "done", siteState: "done", setupUrl: null });
  expect(w.commands.some((c) => c.command.includes("restart"))).toBe(false);
});

test("knows single sign-on's page for a server that has an owner, and no other page", async () => {
  // The words the server uses; the page puts its title in an h1.
  const source = (file: string) => readFile(new URL(`../../../server/src/auth/providers/${file}`, import.meta.url), "utf8");
  expect(await source("external.ts")).toMatch(/if \(!\(await core\.setupRequired\(\)\)\) \{\s*page\(req, res, 200, "Already set up"/);
  expect(await source("builtin-pages.ts")).toContain("`<h1>${escapeHtml(input.title)}</h1>");

  const owned = setup({ setupPage: "<main><h1>Already set up</h1><p>This DraftMesh already has an owner.</p></main>" });
  await owned.follow(null);
  expect(owned.updates.at(-1)).toMatchObject({ siteState: "done", setupUrl: null });
  expect(await owned.finisher.setupLink(owned.target, DOMAIN, false)).toBeNull();

  const free = setup({ setupPage: "<main><h1>Set up DraftMesh</h1><p>Already set up elsewhere?</p></main>" });
  await free.follow(null);
  expect(free.updates.at(-1)?.setupUrl).toBe(LINK);
});

test("sign-in without a setup link does not hold anything up", async () => {
  const w = setup({ log: () => RUNNING });
  await w.follow();
  expect(w.updates.at(-1)).toMatchObject({ siteState: "done", setupUrl: null });
  expect(w.clock.time).toBe(0);
});

/** A server whose first boot failed: its log, cloud-init and all, says so for good. */
const FAILED_BOOT = "E: Unable to locate package\n@@draftmesh-deployer-state\nrunning=\nstatus: error";
const answering = (rerun: string | undefined, log: (at: number) => string) => {
  const world = { polls: 0 };
  const exec = (command: string): ExecResult | undefined => {
    if (command === RERUN_INSTALL) return rerun === undefined ? { code: 1, stdout: "", stderr: "sudo: a password is required" } : ok(`welcome\n${rerun}\n`);
    if (command === rerunLogCommand) return ok(log(world.polls++));
    return undefined;
  };
  return { world, exec };
};

test("runs the installation again and follows that run, not the failed first boot", async () => {
  const { exec } = answering("rerun=started", (n) => (n < 3 ? "draftmesh-bootstrap: installing Docker" : STARTED));
  for (const bootLogCommand of ["BOOTLOG", null]) {
    const w = setup({ exec, boot: () => FAILED_BOOT, site: (t) => t >= 2 * MINUTE });
    await w.follow(bootLogCommand, true);
    expect(w.updates[0]!.installState).toBe("active");
    expect(w.updates.at(-1)).toMatchObject({ installState: "done", siteState: "done" });
    expect(w.updates.every((u) => u.installState !== "failed")).toBe(true);
    expect(w.commands.filter((c) => c.command === RERUN_INSTALL)).toHaveLength(1);
    expect(w.commands.some((c) => c.command.includes("BOOTLOG"))).toBe(false);
  }
});

test("a second run that fails is an error with its own messages", async () => {
  const { exec } = answering("rerun=started", () => "draftmesh-bootstrap: could not pull a/b:1\nexit status 1");
  const w = setup({ exec, site: () => false });
  const error = await failure(w.follow("BOOTLOG", true));
  expect(error.user.title).toContain("could not download the DraftMesh image");
  expect(error.user.detail).toContain("could not pull a/b:1");
});

test("a first boot that is still going is followed, not started twice", async () => {
  const { exec } = answering("rerun=booting", () => { throw new Error("no such log"); });
  const w = setup({ exec, site: (t) => t >= MINUTE });
  await w.follow("BOOTLOG", true);
  expect(w.commands.some((c) => c.command.includes("BOOTLOG"))).toBe(true);
  expect(w.updates.at(-1)).toMatchObject({ installState: "done", siteState: "done" });
});

test("waits for the server before it starts the installation again", async () => {
  const { exec } = answering("rerun=started", () => STARTED);
  const w = setup({ exec, ssh: (t) => t >= 5 * MINUTE, site: (t) => t >= 6 * MINUTE });
  await w.follow("BOOTLOG", true);
  expect(w.commands[0]).toMatchObject({ command: RERUN_INSTALL, at: 5 * MINUTE });
});

test("says so when there is nothing to run again, or it will not start", async () => {
  const missing = setup({ exec: answering("rerun=missing", () => "").exec, site: () => false });
  const { user } = await failure(missing.follow("BOOTLOG", true));
  expect(user.hint).toContain("Delete this deployment, then start again");
  expect(missing.updates.at(-1)?.installState).toBe("failed");
  const refused = setup({ exec: answering(undefined, () => "").exec, site: () => false });
  expect((await failure(refused.follow("BOOTLOG", true))).user).toMatchObject({ detail: "sudo: a password is required" });
});

test("no message says SSH, and none names a command", async () => {
  for (const file of ["finisher", "client", "onboarding"]) {
    const source = await readFile(new URL(`../../src/ssh/${file}.ts`, import.meta.url), "utf8");
    const texts = [...source.matchAll(/(?:title|hint): (?:"((?:[^"\\]|\\.)*)"|`([^`]*)`)/g)].map((m) => m[1] ?? m[2]!);
    expect(texts.length).toBeGreaterThan(3);
    for (const text of texts) expect(text).not.toMatch(/ssh\b(?!_)|terminal|sudo|terraform/i);
  }
});

test("an abort stops everything and reports nothing more", async () => {
  const w = setup({ dns: () => [], boot: () => "working", site: () => false });
  const following = w.clock.run(w.finisher.follow({
    domain: DOMAIN, publicIp: IP, ssh: w.target, bootLogCommand: "BOOTLOG", rerunInstall: false, signal: w.abort.signal,
    onUpdate: (u) => { w.updates.push(u); if (u.installLines.length > 0) w.abort.abort(); },
  }));
  await expect(following).rejects.toMatchObject({ name: "AbortError" });
  const count = w.updates.length;
  const commands = w.commands.length;
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  expect(w.updates).toHaveLength(count);
  expect(w.commands).toHaveLength(commands);
});

test("setupLink reads the last link, or null once there is an owner", async () => {
  const w = setup({ log: () => `https://${DOMAIN}/auth/setup?token=old\n${RUNNING}\n${LINK}\n${RUNNING}` });
  expect(await w.finisher.setupLink(w.target, DOMAIN, false)).toBe(LINK);
  const owned = setup({ owner: true });
  expect(await owned.finisher.setupLink(owned.target, DOMAIN, false)).toBeNull();
});

test("setupLink with a restart takes only what was printed after it", async () => {
  const since = "2026-01-02T03:04:05.000000006Z";
  const restart = (command: string) => (command.includes("restart draftmesh") ? ok(`since=${since}\n`) : undefined);
  const fresh = setup({ exec: restart, log: (t) => (t < 6000 ? "" : LINK) });
  expect(await fresh.clock.run(fresh.finisher.setupLink(fresh.target, DOMAIN, true))).toBe(LINK);
  expect(fresh.commands.filter((c) => c.command.includes("logs")).every((c) => c.command.includes(`--since ${since}`))).toBe(true);

  const owned = setup({ exec: restart, log: () => RUNNING });
  expect(await owned.clock.run(owned.finisher.setupLink(owned.target, DOMAIN, true))).toBeNull();

  const dead = setup({ exec: restart, log: () => "", site: () => false });
  expect((await failure(dead.clock.run(dead.finisher.setupLink(dead.target, DOMAIN, true)))).user.title).toContain("did not start again");
  expect(dead.clock.time).toBe(90_000);

  const refused = setup({ exec: () => ({ code: 1, stdout: "", stderr: "no such service" }) });
  expect((await failure(refused.finisher.setupLink(refused.target, DOMAIN, true))).user.detail).toBe("no such service");
});

test("publicIpv4 falls back to the second service and refuses private addresses", async () => {
  const from = (answers: Record<string, string>) => createFinisher({
    ssh: { exec: async () => ok("") },
    fetchFn: (async (url: string) => new Response(answers[new URL(url).hostname] ?? "", { status: 200 })) as unknown as typeof fetch,
  }).publicIpv4();
  expect(await from({ "checkip.amazonaws.com": `${IP}\n` })).toBe(IP);
  expect(await from({ "checkip.amazonaws.com": "<html>", "api.ipify.org": IP })).toBe(IP);
  await failure(from({ "checkip.amazonaws.com": "192.168.1.4", "api.ipify.org": "10.0.0.1" }));
});

test("serverIpv4 asks the server, and takes only a public address", async () => {
  const from = async (reply: ExecResult | Error) => {
    const commands: string[] = [];
    const address = await createFinisher({
      ssh: { exec: async (_target, command) => { commands.push(command); if (reply instanceof Error) throw reply; return reply; } },
    }).serverIpv4(setup({}).target);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/curl -4 .*--max-time 10 https:\/\/checkip\.amazonaws\.com/);
    return address;
  };
  expect(await from(ok(`${IP}\n`))).toBe(IP);
  expect(await from(ok(`Welcome to the server\n${IP}\r\n`))).toBe(IP);
  for (const reply of [ok(""), ok("192.168.1.10\n"), ok("2001:db8::1\n"), ok("<html>"), { code: 7, stdout: IP, stderr: "" }, unreachable()]) {
    expect(await from(reply)).toBeNull();
  }
});

test("tells every fatal message of the real bootstrap script from its progress messages", async () => {
  const script = await readFile(new URL("../../../../deploy/terraform/modules/bootstrap/files/bootstrap.sh", import.meta.url), "utf8");
  const messages = (word: string): string[] =>
    [...script.matchAll(new RegExp(`(?:^|[ |;&)])${word} "((?!\\$\\*)[^"]+)"`, "gm"))].map((m) => m[1]!);
  expect(messages("die").length).toBeGreaterThan(6);
  expect(messages("log").length).toBeGreaterThan(4);
  for (const text of messages("die")) expect([text, readBoot(`draftmesh-bootstrap: ${text}`).verdict]).toEqual([text, "failed"]);
  for (const text of messages("log")) {
    expect([text, readBoot(`draftmesh-bootstrap: ${text}`).verdict]).toEqual([text, text.startsWith("started") ? "done" : "running"]);
  }
});

test("reads Google's journal, where the last boot counts", () => {
  const line = (text: string): string => `startup-script: draftmesh-bootstrap: ${text}`;
  const failed = 'Script "startup-script" failed with error: exit status 1';
  expect(readBoot(failed).verdict).toBe("failed");
  expect(readBoot("startup-script exit status 0").verdict).toBe("running");
  expect(readBoot([failed, line("installing Docker")].join("\n")).verdict).toBe("running");
  expect(readBoot([line("started. The link"), line("could not pull a/b:1"), failed].join("\n")).verdict).toBe("failed");
  const done = readBoot([failed, line("started. The one-time setup link is in: docker compose logs"), "startup-script exit status 0"].join("\n"));
  expect(done.verdict).toBe("done");
  expect(done.lines[1]).toBe("draftmesh-bootstrap: started");
});

test("an exit status takes its reason from the script's last message, and a run in progress is not a failure", () => {
  expect(readBoot("draftmesh-bootstrap: could not pull a/b:1\nexit status 1")).toMatchObject({ verdict: "failed", imageMissing: true });
  expect(readBoot("draftmesh-bootstrap: installing Docker\nboom\nexit status 100")).toMatchObject({ verdict: "failed", imageMissing: false });
  const old = "draftmesh-bootstrap: could not pull a/b:1\nexit status 1\n@@draftmesh-deployer-state\ninstalling=yes\nrunning=\nstatus: error";
  expect(readBoot(old)).toMatchObject({ verdict: "running", imageMissing: false });
});

test("running containers win over an unrelated cloud-init error, and lines are cleaned", () => {
  const state = (running: string): string => `\n@@draftmesh-deployer-state\nrunning=${running}\nstatus: error\n`;
  expect(readBoot(`x${state("caddy draftmesh")}`).verdict).toBe("done");
  expect(readBoot(`x${state("draftmesh")}`).verdict).toBe("failed");
  expect(readBoot(`10%\r50%\r\u001b[1m100%\u001b[0m\u0007\r\n\n${"y".repeat(400)}`).lines).toEqual(["100%", `${"y".repeat(300)}...`]);
  expect(readBoot(Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")).lines).toHaveLength(8);
});

test("a later start without a link makes the old one void", () => {
  expect(readSetupLink([LINK, RUNNING, RUNNING].join("\n"), DOMAIN)).toEqual({ link: null, started: true });
  expect(readSetupLink([LINK, RUNNING].join("\n"), DOMAIN)).toEqual({ link: LINK, started: true });
  expect(readSetupLink(LINK.replace("https", "http"), DOMAIN).link).toBeNull();
  expect(readSetupLink(`GET ${LINK} 200`, DOMAIN).link).toBeNull();
});

test("the generated commands work in a real shell", async () => {
  const bin = await mkdtemp(join(tmpdir(), "dm-bin-"));
  try {
    await writeFile(join(bin, "sudo"), `#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n`);
    await writeFile(join(bin, "docker"), `#!/bin/sh\ncase "$*" in\n*" ps "*) printf 'caddy\\ndraftmesh\\n';;\n*" logs "*) printf 'noise\\n${LINK}\\n'; echo "${RUNNING}" >&2;;\nesac\n`);
    await writeFile(join(bin, "cloud-init"), `#!/bin/sh\necho "status: done"\n`);
    for (const name of ["sudo", "docker", "cloud-init"]) await chmod(join(bin, name), 0o755);
    const run = (command: string) => new Promise<string>((resolve) =>
      execFile("/bin/sh", ["-c", command], { env: { PATH: `${bin}:${process.env.PATH}` } }, (_error, stdout) => resolve(stdout)));
    expect(readSetupLink(await run(setupLogCommand()), DOMAIN)).toEqual({ link: LINK, started: true });
    expect(await run(setupLogCommand())).not.toContain("noise");
    const boot = await run(bootCommand("echo hello; echo oops >&2"));
    expect(boot).toContain("status: done");
    expect(readBoot(boot)).toEqual({ verdict: "done", lines: ["hello", "oops"], imageMissing: false });
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
});

test("the installation is run again in a real shell: detached, once, with a log of its own", async () => {
  const root = await mkdtemp(join(tmpdir(), "dm-rerun-"));
  const bin = join(root, "bin");
  const dir = join(root, "draftmesh");
  const script = join(dir, "bootstrap.sh");
  const log = join(dir, "install-again.log");
  const local = (command: string) => command.replaceAll("/opt/draftmesh", dir);
  const run = (command: string) => new Promise<string>((resolve, reject) =>
    // Waits until nothing holds the output open, as a remote session does.
    execFile("/bin/sh", ["-c", local(command)], { env: { PATH: `${bin}:${process.env.PATH}` }, timeout: 10_000 },
      (error, stdout) => (error?.killed ? reject(error) : resolve(stdout))));
  const until = async (text: string): Promise<string> => {
    for (let i = 0; i < 200; i++) {
      const seen = await run(rerunLogCommand);
      if (seen.includes(text)) return seen;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`never saw ${text}`);
  };
  try {
    await mkdir(bin);
    await mkdir(dir);
    await writeFile(join(bin, "sudo"), `#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n`);
    await writeFile(join(bin, "setsid"), `#!/bin/sh\nexec "$@"\n`);
    for (const name of ["sudo", "setsid"]) await chmod(join(bin, name), 0o755);

    expect(rerunState(await run(RERUN_INSTALL))).toBe("missing");

    await writeFile(script, `echo "draftmesh-bootstrap: installing Docker"\necho run >> ${root}/runs\nwhile [ ! -f ${root}/go ]; do sleep 0.05; done\necho oops >&2\nexit 3\n`);
    await utimes(script, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    await writeFile(log, "draftmesh-bootstrap: Docker is installed but not running\n", { mode: 0o644 });

    expect(rerunState(await run(RERUN_INSTALL))).toBe("started");
    const going = await until("installing Docker");
    expect(readBoot(going).verdict).toBe("running");
    expect(going).not.toContain("not running");
    expect((await stat(log)).mode & 0o777).toBe(0o600);
    expect(await run(bootCommand(":"))).toContain("installing=yes");

    // Again while it runs: the same run, followed in the same log.
    expect(rerunState(await run(RERUN_INSTALL))).toBe("started");
    // Without that log being newer than the script, the run is the first boot's.
    await utimes(script, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    expect(rerunState(await run(RERUN_INSTALL))).toBe("booting");
    expect(await readFile(join(root, "runs"), "utf8")).toBe("run\n");

    await writeFile(join(root, "go"), "");
    const ended = await until("exit status");
    expect(ended).toContain("oops");
    expect(readBoot(ended).verdict).toBe("failed");
  } finally {
    await writeFile(join(root, "go"), "").catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
