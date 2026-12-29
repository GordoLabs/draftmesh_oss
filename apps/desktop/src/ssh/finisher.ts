import { randomUUID } from "node:crypto";
import { lookup, Resolver } from "node:dns/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isBehindCloudflare } from "../dns/cloudflare-ranges";
import { isPublicIpv4 } from "../dns/public-ip";
import { sentence, type Product } from "../products";
import { DeployError, type ExecResult, type Finisher, type FinishUpdate, type ProxyLead, type Site, type Ssh, type SshTarget } from "../shared/internal";
import {
  bootCommand, certificateCommand, holdsCertificate, readBoot, readSetupLink, rerunInstall as rerunInstallCommand, rerunLogCommand, rerunState,
  restartCaddy, restartCommand, restartedAt, setupLogCommand,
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
/** How long resolvers may go on giving out an address from before the proxy: Cloudflare's own setting. */
const OLD_ANSWERS = 5 * MINUTE;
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

const later = (promise: Promise<unknown>): Promise<never> => promise.then(() => new Promise<never>(() => undefined));

/** What one health check found, besides its answer. Never shared: the app follows several deployments with one finisher. */
interface Seen {
  /** This computer could not look up the name in the last request. */
  nameUnknown: boolean;
  /** The site works, but not at the address this computer has for its name. */
  unseenHere: boolean;
  /** A cloud server answered at its own address, with a certificate for the name. */
  directly: boolean;
}
const unseen = (): Seen => ({ nameUnknown: false, unseenHere: false, directly: false });

export function createFinisher({
  ssh,
  fetchFn = fetch,
  fetchAt = requestAt,
  resolve4 = publicResolve4,
  sleep = async (ms, signal) => { await delay(ms, undefined, { signal }); },
  // Monotonic, so that a clock change does not end a wait.
  now = () => performance.now(),
}: FinisherDeps): Finisher {
  async function get(url: string, signal?: AbortSignal, address?: string, seen: Seen = unseen()): Promise<Response | null> {
    seen.nameUnknown = false;
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT);
    const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      if (address !== undefined) return await fetchAt(url, address, either);
      return await fetchFn(url, { redirect: "manual", cache: "no-store", signal: either });
    } catch (error) {
      signal?.throwIfAborted();
      const { code } = ((error as Error).cause ?? {}) as { code?: string };
      seen.nameUnknown = code === "ENOTFOUND" || code === "EAI_AGAIN";
      return null;
    }
  }

  /**
   * A cloud server must answer at its own address: this computer may still remember the name's old one,
   * where another installation answers, or the name leads to a proxy with another server behind it. Its
   * certificate must fit the name, and it gets one only when the name leads to it. It must answer here too, or the user could not open it yet.
   */
  async function healthy({ product, domain, publicIp, exactAddress }: Site, signal?: AbortSignal, seen: Seen = unseen()): Promise<boolean> {
    const works = async (address?: string): Promise<boolean> => {
      const response = await get(`https://${domain}${product.health}`, signal, address, seen);
      await response?.body?.cancel().catch(() => undefined);
      return response?.status === 200;
    };
    if (exactAddress && !(await works(publicIp))) return false;
    seen.directly = exactAddress;
    const here = await works();
    seen.unseenHere = !here && (exactAddress || seen.nameUnknown);
    return here;
  }

  /** The setup page sends everyone to sign-in once there is an owner; the log still has the old link. */
  async function ownerExists({ path, signIn }: NonNullable<Product["ownerLink"]>, { domain, publicIp, exactAddress }: Site, signal?: AbortSignal): Promise<boolean> {
    const response = await get(`https://${domain}${path}`, signal, exactAddress ? publicIp : undefined);
    // Single sign-on answers with a page instead (apps/server/src/auth/providers/external.ts).
    if (response?.status === 200) return (await response.text().catch(() => "")).includes("<h1>Already set up</h1>");
    await response?.body?.cancel().catch(() => undefined);
    return response?.status === 302 && (response.headers.get("location") ?? "").endsWith(signIn);
  }

  /**
   * Whether the site's name leads to this server, so that what answers there is not another host: an
   * older server at the same address, or a site that answers for every name.
   */
  async function leadsHere({ product, domain, publicIp, exactAddress }: Site, exec: (command: string) => Promise<ExecResult>): Promise<boolean> {
    const found: string[] = await resolve4(domain).catch(() => []);
    if (found.includes(publicIp)) return true;
    return (!exactAddress || isBehindCloudflare(found)) && holdsCertificate((await exec(certificateCommand(product, domain))).stdout);
  }

  async function proxyLead(domain: string): Promise<{ lead: ProxyLead; address?: string }> {
    const found: string[] = await resolve4(domain).catch(() => []);
    if (found.length === 0) return { lead: "unknown" };
    return isBehindCloudflare(found) ? { lead: "proxy", address: found[0]! } : { lead: "elsewhere" };
  }

  /** One look. Asks Cloudflare itself: this computer may remember the server's own address, or be let in there. */
  async function opensNow({ domain, product }: Pick<Site, "domain" | "product">, signal?: AbortSignal): Promise<boolean> {
    const { address } = await proxyLead(domain);
    if (address === undefined) return false;
    // A new query each time, so that no cache answers for the server.
    const response = await get(`https://${domain}${product.health}${product.health.includes("?") ? "&" : "?"}check=${randomUUID()}`, signal, address);
    await response?.body?.cancel().catch(() => undefined);
    return response?.status === 200;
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
    async follow({ product, domain, publicIp, exactAddress, limited, ssh: target, bootLogCommand, rerunInstall, signal, onUpdate }) {
      signal.throwIfAborted();
      const here: Site = { product, domain, publicIp, exactAddress };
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

      /** Since when the name leads here, or may do so through Cloudflare's proxy (`proxied`). */
      let dnsAt: number | null = null;
      let proxied = false;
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
          const wasProxied = proxied;
          proxied = !resolved && isBehindCloudflare(found);
          if (resolved || (proxied && !wasProxied)) dnsAt = now();
          // One lookup that failed says nothing new; an answer that leads elsewhere does.
          else if (!proxied && found.length > 0) dnsAt = null;
          else if (!proxied && wasProxied) proxied = true;
          update({ dnsState: resolved ? "resolved" : proxied ? "proxied" : found.length > 0 ? "wrong" : "waiting", dnsFound: found });
          if (found.length > 0) named.happened();
          if (proxied) resolvedHere.happened();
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
        const bootLog = bootCommand(product, bootLogCommand ?? ":");
        /** null until the server said that the new run has started. */
        let command = rerunInstall ? null : bootLog;
        let lastContact = now();
        let firstContact: number | null = null;
        for (;;) {
          const result = await attempt(command ?? rerunInstallCommand(product));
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
              command = run === "started" ? rerunLogCommand(product) : bootLog;
              continue;
            }
            firstContact ??= lastContact;
            const boot = readBoot(product, result.stdout);
            update({ installLines: boot.lines });
            if (boot.verdict === "done") {
              installAt = now();
              installing = false;
              asked.happened();
              update({ installState: "done" });
              return;
            }
            if (boot.imageMissing) {
              fail(`The server could not download the ${product.name} image`, "Check the image name in the settings and that anyone may download it, then try again.");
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
        const { ownerLink } = product;
        if (!ownerLink) return "known";
        const result = await attempt(setupLogCommand(product, ownerLink));
        if ("error" in result) return "no ssh";
        const { link, started } = readSetupLink(ownerLink, result.stdout, domain);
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

      /** Since when the server has not let this computer in to look at its certificate. */
      let lookLost: { at: number; error: unknown } | null = null;
      const holdsOwnCertificate = async (): Promise<boolean> => {
        const certificate = await attempt(certificateCommand(product, domain));
        lookLost = "error" in certificate ? { at: lookLost?.at ?? now(), error: certificate.error } : null;
        return !("error" in certificate) && holdsCertificate(certificate.stdout);
      };
      /** The site answers, and it is this server that does: any other host at the name may answer too. */
      const answers = async (seen: Seen): Promise<boolean> => {
        if (dnsAt !== null && (exactAddress || !proxied)) {
          // While the server installs, an answer comes from another host or an older installation.
          return !installing && (await healthy(here, live, seen));
        }
        // On a cloud, the name left Cloudflare's proxy for another host.
        if (exactAddress) return false;
        if (installAt === null || !(await healthy(here, live, seen))) return false;
        return holdsOwnCertificate();
      };

      const followSite = async (): Promise<void> => {
        // The user's own server may have another address in public than the one known here.
        await (exactAddress ? resolvedHere : named).wait;
        // The first answer about the installation, unless there is none to wait for.
        if (!installed) await asked.wait;
        let restarted = false;
        /** Since when it is sure that the server is the one behind the proxy, which its certificate shows. */
        let behindAt: number | null = null;
        let restartedBehind = Number.NEGATIVE_INFINITY;
        const cannotReach = (error: unknown): DeployError => new DeployError({
          title: "The server cannot be reached",
          hint: "The site does not answer, and this computer cannot sign in to the server. Some office networks block remote access: try another network, then try again.",
          detail: error instanceof DeployError ? error.user.title : String(error),
        }, { cause: error });
        for (;;) {
          const seen = unseen();
          if (await answers(seen)) break;
          if (dnsAt === null) {
            // No time limit, as in followDns.
            behindAt = null;
            await pause(30 * SECOND);
            continue;
          }
          if (proxied && behindAt === null) {
            const certified = installAt !== null || !exactAddress ? await holdsOwnCertificate() : false;
            // A cloud server's certificate may be from an earlier life of its disk.
            if (exactAddress ? seen.directly : certified) behindAt = now();
            else {
              // Only a server that can be asked can say that it is still waiting for the name.
              const lost = installAt === null ? sshLost && { at: sshLost.at + SITE_LIMIT, error: sshLost.error }
                : lookLost && { at: lookLost.at + SSH_PATIENCE + SITE_LIMIT, error: lookLost.error };
              if (lost && now() >= Math.max(lost.at, dnsAt + SITE_LIMIT)) {
                update(installAt === null ? { installState: "failed" } : { siteState: "failed" });
                throw exactAddress ? cannotReach(lost.error) : new DeployError({
                  title: "The app cannot tell whether this is your server",
                  hint: "The address goes through Cloudflare, so the app has to sign in to the server to check. It cannot do that from this computer. Some office networks block remote access: try another network, then try again.",
                  detail: lost.error instanceof DeployError ? lost.error.user.title : String(lost.error),
                }, { cause: lost.error });
              }
              // The proxy may still lead to another server, until the user changes the record. No time limit, as in followDns.
              if (installAt !== null) {
                update({ siteState: "active" });
                if (now() - restartedBehind >= 30 * MINUTE) {
                  restartedBehind = now();
                  await attempt(restartCaddy(product), 2 * MINUTE);
                }
              }
              await pause(10 * SECOND);
              continue;
            }
          }
          const since = proxied ? behindAt! : dnsAt;
          if (installAt !== null) {
            update({ siteState: "active" });
            if (!restarted) {
              // Caddy waits longer after each failed certificate request; a restart asks again now.
              restarted = true;
              await attempt(restartCaddy(product), 2 * MINUTE);
            } else if (now() - Math.max(since, installAt) >= SITE_LIMIT) {
              update({ siteState: "failed" });
              if (proxied && !seen.nameUnknown) {
                throw new DeployError({
                  title: "Cloudflare does not open the new site",
                  hint: `The server works, but https://${domain} does not. In Cloudflare, open SSL/TLS for the domain and set the encryption mode to Full (strict). Also check that the record for ${domain} has the value ${publicIp}. Then try again.`,
                });
              }
              if (seen.unseenHere) {
                throw new DeployError({
                  title: "This computer does not see the new web address yet",
                  hint: `The record for ${domain} is right, but your network still remembers what was there before. Wait an hour or use another network, then try again.`,
                });
              }
              throw new DeployError({
                title: "The site did not get its certificate in time",
                hint: `The server runs, but https://${domain} does not answer. Check that ${limited ? "the record goes through Cloudflare's proxy" : "ports 80 and 443 are open to everyone"} and that the domain has no other A or AAAA records, then try again.`,
              });
            }
          } else if (sshLost !== null && now() - Math.max(since, sshLost.at) >= SITE_LIMIT) {
            update({ installState: "failed" });
            throw cannotReach(sshLost.error);
          }
          await pause(5 * SECOND);
        }
        siteUp = true;
        // Without remote access, only the site can say that the installation is done.
        update({ dnsState: "resolved", installState: "done", siteState: "done" });
        // The first answer can come a moment before the link is printed.
        for (let tries = 0; tries < 3 && (await readLink()) === "not yet"; tries++) await pause(3 * SECOND);
        if (product.ownerLink && state.setupUrl !== null && (await ownerExists(product.ownerLink, here, live))) update({ setupUrl: null });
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
      const { domain, product } = site;
      const { ownerLink } = product;
      if (!ownerLink) return null;
      const exec = pinned(target);
      if (!restart) {
        const { link } = readSetupLink(ownerLink, (await exec(setupLogCommand(product, ownerLink))).stdout, domain);
        return link !== null && (await leadsHere(site, exec)) && (await ownerExists(ownerLink, site)) ? null : link;
      }
      const restarted = await exec(restartCommand(product), 2 * MINUTE);
      const since = restartedAt(restarted.stdout);
      if (restarted.code !== 0 || since === null) {
        throw new DeployError({
          title: `${sentence(product.name)} could not be restarted`,
          hint: "Check that the installation finished, then try again.",
          detail: (restarted.stderr || restarted.stdout).trim().slice(-2000),
        });
      }
      const from = now();
      for (;;) {
        const { link, started } = readSetupLink(ownerLink, (await exec(setupLogCommand(product, ownerLink, since))).stdout, domain);
        if (link !== null || started) return link;
        if (now() - from >= RESTART_LIMIT) break;
        await sleep(3 * SECOND);
      }
      if ((await leadsHere(site, exec)) && (await healthy(site))) return null;
      throw new DeployError({ title: `${sentence(product.name)} did not start again`, hint: "Wait a minute, then try again." });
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

    proxyLead: async (domain) => (await proxyLead(domain)).lead,

    async opensThroughProxy(site, signal) {
      const from = now();
      for (;;) {
        if (await opensNow(site, signal)) return true;
        if (now() - from >= MINUTE) return false;
        await sleep(5 * SECOND, signal);
      }
    },

    async settledBehindProxy(site, signal) {
      const from = now();
      let since: number | null = null;
      for (;;) {
        signal.throwIfAborted();
        const { lead } = await proxyLead(site.domain);
        if (lead === "elsewhere") since = null;
        else if (lead === "proxy") since ??= now();
        if (since !== null && now() - since >= OLD_ANSWERS && (await opensNow(site, signal))) return;
        await sleep(now() - from < 30 * MINUTE ? 30 * SECOND : 5 * MINUTE, signal);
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
