import { lookup, Resolver } from "node:dns/promises";
import { BlockList, isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { DeployError, type ExecResult, type Finisher, type FinishUpdate, type Site, type Ssh, type SshTarget } from "../shared/internal";
import {
  bootCommand, certificateCommand, holdsCertificate, readBoot, readSetupLink, RERUN_INSTALL, rerunLogCommand, rerunState, RESTART,
  RESTART_CADDY, restartedAt, setupLogCommand,
} from "./boot-log";
import { SshError } from "./client";
import { requestAt } from "./request-at";
import { sh } from "./shell";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const SSH_PATIENCE = 10 * MINUTE;
const INSTALL_LIMIT = 30 * MINUTE;
const SITE_LIMIT = 15 * MINUTE;
const LINK_LIMIT = 2 * MINUTE;
const RESTART_LIMIT = 90 * SECOND;
const FETCH_TIMEOUT = 15 * SECOND;

export interface FinisherDeps {
  ssh: Ssh;
  fetchFn?: typeof fetch;
  /** Asks one address, whatever this computer believes the name leads to. */
  fetchAt?: typeof requestAt;
  resolve4?: (host: string) => Promise<string[]>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

/** Public resolvers see a new record before the local one forgets that there was none. */
async function publicResolve4(host: string): Promise<string[]> {
  const answers = await Promise.all(["1.1.1.1", "8.8.8.8"].map(async (server) => {
    const resolver = new Resolver({ timeout: 4000, tries: 2 });
    resolver.setServers([server]);
    try {
      return await resolver.resolve4(host);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      return code === "ENOTFOUND" || code === "ENODATA" ? [] : null;
    }
  }));
  const reached = answers.filter((answer) => answer !== null);
  if (reached.length > 0) return reached.flat();
  return (await lookup(host, { family: 4, all: true })).map((entry) => entry.address);
}

const notPublic = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) notPublic.addSubnet(net, prefix);

const isPublicIpv4 = (address: string): boolean => isIPv4(address) && !notPublic.check(address);

const later = (promise: Promise<unknown>): Promise<never> => promise.then(() => new Promise<never>(() => undefined));

export function createFinisher({
  ssh,
  fetchFn = fetch,
  fetchAt = requestAt,
  resolve4 = publicResolve4,
  sleep = async (ms, signal) => { await delay(ms, undefined, { signal }); },
  // Monotonic, so that a clock change does not end a wait.
  now = () => performance.now(),
}: FinisherDeps): Finisher {
  /** This computer could not look up the name in its last request. */
  let nameUnknown = false;
  /** In the last health check the site worked, but not at the address this computer has for its name. */
  let unseenHere = false;

  async function get(url: string, signal?: AbortSignal, address?: string): Promise<Response | null> {
    nameUnknown = false;
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT);
    const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      if (address !== undefined) return await fetchAt(url, address, either);
      return await fetchFn(url, { redirect: "manual", cache: "no-store", signal: either });
    } catch (error) {
      signal?.throwIfAborted();
      const { code } = ((error as Error).cause ?? {}) as { code?: string };
      nameUnknown = code === "ENOTFOUND" || code === "EAI_AGAIN";
      return null;
    }
  }

  /**
   * A cloud server must answer at its own address: this computer may still remember the name's old one,
   * where another DraftMesh answers. It must answer here too, or the user could not open it yet.
   */
  async function healthy({ domain, publicIp, exactAddress }: Site, signal?: AbortSignal): Promise<boolean> {
    const works = async (address?: string): Promise<boolean> => {
      const response = await get(`https://${domain}/v1/health`, signal, address);
      await response?.body?.cancel().catch(() => undefined);
      return response?.status === 200;
    };
    unseenHere = false;
    if (exactAddress && !(await works(publicIp))) return false;
    const here = await works();
    unseenHere = !here && (exactAddress || nameUnknown);
    return here;
  }

  /** The setup page sends everyone to sign-in once there is an owner; the log still has the old link. */
  async function ownerExists({ domain, publicIp, exactAddress }: Site, signal?: AbortSignal): Promise<boolean> {
    const response = await get(`https://${domain}/auth/setup`, signal, exactAddress ? publicIp : undefined);
    // Single sign-on answers with a page instead (apps/server/src/auth/providers/external.ts).
    if (response?.status === 200) return (await response.text().catch(() => "")).includes("<h1>Already set up</h1>");
    await response?.body?.cancel().catch(() => undefined);
    return response?.status === 302 && (response.headers.get("location") ?? "").endsWith("/auth/login");
  }

  /**
   * Whether the site's name leads to this server, so that what answers there is not another host: an
   * older server at the same address, or a site that answers for every name.
   */
  async function leadsHere({ domain, publicIp, exactAddress }: Site, exec: (command: string) => Promise<ExecResult>): Promise<boolean> {
    const found: string[] = await resolve4(domain).catch(() => []);
    if (found.includes(publicIp)) return true;
    return !exactAddress && holdsCertificate((await exec(certificateCommand(domain))).stdout);
  }

  /** Trusts the first host key when none is known, and refuses any other from then on. */
  function pinned(target: SshTarget, signal?: AbortSignal): (command: string, timeoutMs?: number) => Promise<ExecResult> {
    let first: string | null = null;
    const onHostKey = (fingerprint: string): void => {
      first = fingerprint;
      target.onHostKey?.(fingerprint);
    };
    return (command, timeoutMs = MINUTE) => ssh.exec({ ...target, hostKey: target.hostKey ?? first, onHostKey }, command, { timeoutMs, signal });
  }

  return {
    async follow({ domain, publicIp, exactAddress, ssh: target, bootLogCommand, rerunInstall, signal, onUpdate }) {
      signal.throwIfAborted();
      const here: Site = { domain, publicIp, exactAddress };
      const stop = new AbortController();
      const live = AbortSignal.any([signal, stop.signal]);
      const installed = bootLogCommand === null && !rerunInstall;
      const state: FinishUpdate = {
        publicIp,
        dnsState: "waiting",
        dnsFound: [],
        installState: installed ? "done" : "active",
        installLines: [],
        siteState: "pending",
        setupUrl: null,
      };
      let sent = "";
      const update = (patch: Partial<FinishUpdate>): void => {
        live.throwIfAborted();
        Object.assign(state, patch);
        const json = JSON.stringify(state);
        if (json === sent) return;
        sent = json;
        onUpdate(JSON.parse(json) as FinishUpdate);
      };
      const pause = async (ms: number): Promise<void> => {
        await sleep(ms, live);
        live.throwIfAborted();
      };

      const exec = pinned(target, live);
      /** `error` when SSH does not work right now. A changed host key is never waited out. */
      const attempt = async (command: string, timeoutMs?: number): Promise<ExecResult | { error: unknown }> => {
        try {
          return await exec(command, timeoutMs);
        } catch (error) {
          live.throwIfAborted();
          if (error instanceof SshError && error.kind === "hostKey") throw error;
          return { error };
        }
      };

      let dnsAt: number | null = null;
      let installAt = installed ? now() : null;
      let sshLost: { at: number; error: unknown } | null = null;
      /** The server itself said that it is still installing, and contact with it is not lost for good. */
      let installing = false;
      /** The site answered, so the name leads to it whatever address it has. */
      let siteUp = false;
      const event = () => {
        let happened = (): void => undefined;
        return { wait: new Promise<void>((resolve) => { happened = resolve; }), happened: () => happened() };
      };
      const [named, resolvedHere, asked] = [event(), event(), event()];
      update({});

      // No time limit: the user may be creating the record by hand.
      const followDns = async (): Promise<void> => {
        for (;;) {
          const found = [...new Set(await resolve4(domain).catch(() => []))].sort();
          const resolved = siteUp || found.includes(publicIp);
          if (resolved) dnsAt = now();
          update({ dnsState: resolved ? "resolved" : found.length > 0 ? "wrong" : "waiting", dnsFound: found });
          if (found.length > 0) named.happened();
          if (resolved) return resolvedHere.happened();
          await pause(10 * SECOND);
        }
      };

      const followInstall = async (): Promise<void> => {
        if (installed) return;
        const fail = (title: string, hint: string, detail = state.installLines.join("\n")): never => {
          update({ installState: "failed" });
          throw new DeployError({ title, hint, detail });
        };
        const bootLog = bootCommand(bootLogCommand ?? ":");
        /** null until the server said that the new run has started. */
        let command = rerunInstall ? null : bootLog;
        let lastContact = now();
        let firstContact: number | null = null;
        for (;;) {
          const result = await attempt(command ?? RERUN_INSTALL);
          if ("error" in result) {
            // The site may still come up: many office networks block SSH, not https.
            if (sshLost === null && now() - lastContact >= SSH_PATIENCE) {
              sshLost = { at: now(), error: result.error };
              update({ installLines: [...state.installLines, "Remote access to the server does not work from this computer. Waiting for the site to answer instead."].slice(-8) });
            }
            // One failed look, such as while the server restarts a service, says nothing new.
            if (sshLost !== null) installing = false;
          } else {
            sshLost = null;
            installing = true;
            lastContact = now();
            if (command === null) {
              const run = rerunState(result.stdout);
              if (run === "missing") {
                fail(
                  "The installation cannot be repeated on this server",
                  "The server never received its installation files. Delete this deployment, then start again. If it held documents, save a copy of them first: deleting removes them too.",
                );
              }
              if (run === null) {
                fail("The installation could not be started again", "Wait a minute, then try again.", (result.stderr || result.stdout).trim().slice(-2000));
              }
              command = run === "started" ? rerunLogCommand : bootLog;
              continue;
            }
            firstContact ??= lastContact;
            const boot = readBoot(result.stdout);
            update({ installLines: boot.lines });
            if (boot.verdict === "done") {
              installAt = now();
              installing = false;
              asked.happened();
              update({ installState: "done" });
              return;
            }
            if (boot.imageMissing) {
              fail("The server could not download the DraftMesh image", "Check the image name in the settings and that anyone may download it, then try again.");
            }
            if (boot.verdict === "failed") {
              fail("The installation on the server failed", "This is often a temporary download problem. Try again. If it fails the same way, the details show the last messages from the server.");
            }
            if (lastContact - firstContact >= INSTALL_LIMIT) {
              fail("The installation did not finish within 30 minutes", "The server may be too small or its internet connection too slow. Try again, or choose a bigger server size.");
            }
          }
          asked.happened();
          await pause(10 * SECOND);
        }
      };

      const readLink = async (): Promise<"known" | "not yet" | "no ssh"> => {
        const result = await attempt(setupLogCommand());
        if ("error" in result) return "no ssh";
        const { link, started } = readSetupLink(result.stdout, domain);
        update({ setupUrl: link });
        return link !== null || started ? "known" : "not yet";
      };
      // Other sign-in methods never print a link, so nothing waits for this.
      const followLink = async (): Promise<void> => {
        const from = now();
        while ((await readLink()) !== "known" && now() - from < LINK_LIMIT) await pause(5 * SECOND);
      };

      const dns = followDns();
      const install = followInstall();
      const link = install.then(followLink);

      /** The site answers, and it is this server that does: any other host at the name may answer too. */
      const answers = async (): Promise<boolean> => {
        if (dnsAt !== null) {
          // While the server installs, an answer comes from another host or an older installation.
          return !installing && (await healthy(here, live));
        }
        // Only the user's own server gets here: on a cloud, followSite has waited for the right address.
        if (installAt === null || !(await healthy(here, live))) return false;
        const certificate = await attempt(certificateCommand(domain));
        return !("error" in certificate) && holdsCertificate(certificate.stdout);
      };

      const followSite = async (): Promise<void> => {
        // The user's own server may have another address in public than the one known here.
        await (exactAddress ? resolvedHere : named).wait;
        // The first answer about the installation, unless there is none to wait for.
        if (!installed) await asked.wait;
        let restarted = false;
        while (!(await answers())) {
          if (dnsAt === null) {
            // No time limit, as in followDns.
            await pause(30 * SECOND);
            continue;
          }
          if (installAt !== null) {
            update({ siteState: "active" });
            if (!restarted) {
              // Caddy waits longer after each failed certificate request; a restart asks again now.
              restarted = true;
              await attempt(RESTART_CADDY, 2 * MINUTE);
            } else if (now() - Math.max(dnsAt, installAt) >= SITE_LIMIT) {
              update({ siteState: "failed" });
              if (unseenHere) {
                throw new DeployError({
                  title: "This computer does not see the new web address yet",
                  hint: `The record for ${domain} is right, but your network still remembers what was there before. Wait an hour or use another network, then try again.`,
                });
              }
              throw new DeployError({
                title: "The site did not get its certificate in time",
                hint: `The server runs, but https://${domain} does not answer. Check that ports 80 and 443 are open to everyone and that the domain has no other A or AAAA records, then try again.`,
              });
            }
          } else if (sshLost !== null && now() - Math.max(dnsAt, sshLost.at) >= SITE_LIMIT) {
            update({ installState: "failed" });
            throw new DeployError({
              title: "The server cannot be reached",
              hint: "The site does not answer, and this computer cannot sign in to the server. Some office networks block remote access: try another network, then try again.",
              detail: sshLost.error instanceof DeployError ? sshLost.error.user.title : String(sshLost.error),
            }, { cause: sshLost.error });
          }
          await pause(5 * SECOND);
        }
        siteUp = true;
        // Without remote access, only the site can say that the installation is done.
        update({ dnsState: "resolved", installState: "done", siteState: "done" });
        // The first answer can come a moment before the link is printed.
        for (let tries = 0; tries < 3 && (await readLink()) === "not yet"; tries++) await pause(3 * SECOND);
        if (state.setupUrl !== null && (await ownerExists(here, live))) update({ setupUrl: null });
      };
      const site = followSite();

      // The loops stop by themselves at their next step; update() refuses to report after the end.
      const aborted = new Promise<never>((_resolve, reject) => {
        live.addEventListener("abort", () => reject(live.reason), { once: true });
      });
      try {
        await Promise.race([site, later(dns), later(install), later(link), aborted]);
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      } finally {
        stop.abort();
      }
    },

    async setupLink(target, site, restart) {
      const { domain } = site;
      const exec = pinned(target);
      if (!restart) {
        const { link } = readSetupLink((await exec(setupLogCommand())).stdout, domain);
        return link !== null && (await leadsHere(site, exec)) && (await ownerExists(site)) ? null : link;
      }
      const restarted = await exec(RESTART, 2 * MINUTE);
      const since = restartedAt(restarted.stdout);
      if (restarted.code !== 0 || since === null) {
        throw new DeployError({
          title: "DraftMesh could not be restarted",
          hint: "Check that the installation finished, then try again.",
          detail: (restarted.stderr || restarted.stdout).trim().slice(-2000),
        });
      }
      const from = now();
      for (;;) {
        const { link, started } = readSetupLink((await exec(setupLogCommand(since))).stdout, domain);
        if (link !== null || started) return link;
        if (now() - from >= RESTART_LIMIT) break;
        await sleep(3 * SECOND);
      }
      if ((await leadsHere(site, exec)) && (await healthy(site))) return null;
      throw new DeployError({ title: "DraftMesh did not start again", hint: "Wait a minute, then try again." });
    },

    async serverIpv4(target) {
      try {
        // Without a proxy, whose address would come back instead.
        const { code, stdout } = await pinned(target)(
          sh(`curl -4 -fsS --noproxy "*" --max-time 10 https://checkip.amazonaws.com`), 20 * SECOND,
        );
        // A login script may have printed something first.
        const address = stdout.trim().split("\n").at(-1)!.trim();
        return code === 0 && isPublicIpv4(address) ? address : null;
      } catch {
        return null;
      }
    },

    async publicIpv4() {
      for (const url of ["https://checkip.amazonaws.com", "https://api.ipify.org"]) {
        const response = await get(url);
        const address = response?.status === 200 ? (await response.text().catch(() => "")).trim() : "";
        if (isPublicIpv4(address)) return address;
      }
      throw new DeployError({
        title: "This computer's internet address could not be found",
        hint: "Check your internet connection, and turn off a VPN or proxy if you use one, then try again.",
      });
    },
  };
}
