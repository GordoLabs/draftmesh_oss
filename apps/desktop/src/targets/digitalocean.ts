import { createHash } from "node:crypto";
import type { Choice } from "../shared/contract";
import { DeployError, type TargetAdapter } from "../shared/internal";
import {
  ADDRESS_RECORDS, MIN_MEMORY_MB, cloudVars, credentialsFor, fail, isFresh, mustCheckRecord, nameTaken, noSuitableRegion, recordTaken,
  requestJson, sshAt, unnamedAccount, type Reply,
} from "./common";
import { validateCloud, zoneNameError } from "./validate";

const API = "https://api.digitalocean.com/v2";
const VENDOR = "DigitalOcean";
const MAX_MEMORY_MB = 16384;
const DEFAULT_REGION = "nyc3";
const DEFAULT_SIZE = "s-2vcpu-4gb";

interface Region { slug: string; name: string; available: boolean; features: string[] }
interface Size {
  slug: string; description?: string; memory: number; vcpus: number; price_monthly: number; regions: string[]; available: boolean;
  /** Of the system disk, in GB. */
  disk: number;
}
interface Droplet { name: string; region: { slug: string }; size_slug: string; disk: number }

const usable = (s: Size): boolean =>
  s.available && /^(s|g)-/.test(s.slug) && s.memory >= MIN_MEMORY_MB && s.memory <= MAX_MEMORY_MB;
const byPrice = (a: Size, b: Size): number => a.price_monthly - b.price_monthly || a.slug.localeCompare(b.slug);

/** The MD5 fingerprint DigitalOcean names a key by. The same value every time, so the Droplet is never replaced over it. */
export function keyFingerprint(publicKey: string): string {
  const blob = Buffer.from(publicKey.trim().split(/\s+/)[1] ?? "", "base64");
  return createHash("md5").update(blob).digest("hex").match(/../g)!.join(":");
}

function errorFor({ status, body }: Reply, token: string): DeployError {
  if (status === 401) {
    return fail("DigitalOcean did not accept this access token.", "Create a new token with full access in DigitalOcean, and paste all of it here.");
  }
  if (status === 403) {
    return fail("This DigitalOcean token is not allowed to do what a deployment needs.", "Create a new token and choose full access, then connect again.");
  }
  if (status === 429) return fail("DigitalOcean is receiving too many requests from this account.", "Wait a few minutes, then try again.");
  const message = typeof body?.message === "string" ? body.message.replaceAll(token, "[hidden]").slice(0, 300) : undefined;
  return fail(`DigitalOcean answered with an error (${status}).`, "Wait a minute, then try again.", message);
}

function client(fetchFn: typeof fetch, rawToken: string) {
  const token = rawToken.trim();
  const call = async (path: string, method = "GET", body?: unknown): Promise<Reply> => {
    // A character no header can carry would otherwise look like a network failure.
    if (!/^[\x21-\x7e]+$/.test(token)) throw errorFor({ status: 401, body: null }, token);
    return requestJson(fetchFn, VENDOR, API + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };
  const ok = async (path: string, method?: string, body?: unknown) => {
    const reply = await call(path, method, body);
    if (reply.status >= 300) throw errorFor(reply, token);
    return reply.body;
  };
  return {
    call,
    ok,
    error: (reply: Reply) => errorFor(reply, token),
    /** Every page. The next link is only a flag: the token goes to no address but ours. */
    async all<T>(path: string, key: string): Promise<T[]> {
      const items: T[] = [];
      for (let page = 1; page <= 50; page += 1) {
        const body = await ok(`${path}${path.includes("?") ? "&" : "?"}per_page=200&page=${page}`);
        items.push(...((body?.[key] as T[] | undefined) ?? []));
        if (!body?.links?.pages?.next) break;
      }
      return items;
    },
  };
}

export function digitalOceanTarget(fetchFn: typeof fetch): TargetAdapter {
  const api = (credentials: Parameters<TargetAdapter["verify"]>[0]) =>
    client(fetchFn, credentialsFor(credentials, "digitalocean").token);

  return {
    id: "digitalocean",

    async verify(credentials) {
      const account = (await api(credentials).ok("/account"))?.account;
      if (account?.status === "locked") {
        throw fail("This DigitalOcean account is locked.", "Sign in to DigitalOcean to see what it needs, then connect again.");
      }
      const email: string = account?.email ?? "DigitalOcean account";
      // Resources belong to the team; its members share them.
      const accountId = account?.team?.uuid ? `team:${account.team.uuid}` : account?.uuid ? `account:${account.uuid}` : null;
      if (!accountId) throw unnamedAccount(VENDOR);
      return { accountId, accountLabel: account.team?.name ? `${email} (${account.team.name})` : email };
    },

    async options(credentials, region) {
      const { all } = api(credentials);
      const notices: string[] = [];
      const [allRegions, allSizes, domains] = await Promise.all([
        all<Region>("/regions", "regions"),
        all<Size>("/sizes", "sizes"),
        all<{ name: string }>("/domains", "domains").catch(() => {
          notices.push("Could not list the domains in your DigitalOcean account, so you will need to add the DNS record yourself.");
          return [];
        }),
      ]);
      const sizes = allSizes.filter(usable).sort(byPrice);
      // The documents live on a volume, which not every region has.
      const regions = allRegions
        .filter((r) => r.available && r.features.includes("storage") && sizes.some((s) => s.regions.includes(r.slug)))
        .sort((a, b) => a.name.localeCompare(b.name));
      const picked = regions.find((r) => r.slug === region) ?? regions.find((r) => r.slug === DEFAULT_REGION) ?? regions[0];
      if (!picked) throw noSuitableRegion(VENDOR);
      const offered = sizes
        .filter((s) => s.regions.includes(picked.slug))
        .map((s): Choice => ({
          value: s.slug,
          label: s.description ? `${s.description} (${s.slug})` : s.slug,
          detail: `${s.vcpus} vCPU, ${s.memory / 1024} GB memory`,
          monthlyUsd: s.price_monthly,
          memoryMb: s.memory,
        }));
      return {
        regions: regions.map((r) => ({ value: r.slug, label: r.name, detail: r.slug })),
        zones: [],
        sizes: offered,
        dnsZones: domains.map((d) => ({ value: d.name, label: d.name })).sort((a, b) => a.label.localeCompare(b.label)),
        defaults: {
          region: picked.slug,
          zone: "",
          size: (offered.find((s) => s.value === DEFAULT_SIZE) ?? offered[0])?.value ?? "",
        },
        notices,
      };
    },

    validate: (s) => ({ ...validateCloud(s), ...zoneNameError(s.domain, s.dnsZone) }),

    async prepare({ credentials, record, keyPair }) {
      const { all, call, ok, error } = api(credentials);
      const { name, region, size, dnsZone, domain } = record.settings;
      const q = encodeURIComponent;
      if (isFresh(record)) {
        const named = (items: { name: string }[], wanted: string) => items.some((i) => i.name === wanted);
        const [droplets, volumes, firewalls] = await Promise.all([
          all<{ name: string }>(`/droplets?name=${q(name)}`, "droplets"),
          all<{ name: string }>(`/volumes?name=${q(`${name}-data`)}&region=${q(region)}`, "volumes"),
          all<{ name: string }>("/firewalls", "firewalls"),
        ]);
        if (named(droplets, name)) throw nameTaken(VENDOR, "server", name);
        if (named(volumes, `${name}-data`)) throw nameTaken(VENDOR, "disk", `${name}-data`);
        if (named(firewalls, name)) throw nameTaken(VENDOR, "firewall", name);
      }
      if (mustCheckRecord(record)) {
        // DigitalOcean would accept a second record, and people would reach either server.
        const records = await all<{ type: string }>(`/domains/${q(dnsZone)}/records?name=${q(domain)}`, "domain_records");
        if (records.some((r) => ADDRESS_RECORDS.includes(r.type))) throw recordTaken(domain);
      }
      if (record.hasResources) {
        // DigitalOcean refuses a size with a smaller disk only after the server has been turned off.
        const droplets = await all<Droplet>(`/droplets?name=${q(name)}`, "droplets");
        const current = droplets.find((d) => d.name === name && d.region?.slug === region);
        if (current && current.size_slug !== size) {
          const sizes = await all<Size>("/sizes", "sizes");
          const wanted = sizes.find((s) => s.slug === size);
          if (wanted && wanted.disk < current.disk) {
            const fitting = sizes
              .filter((s) => usable(s) && s.regions.includes(region) && s.disk >= current.disk)
              .sort(byPrice).slice(0, 5).map((s) => s.slug);
            throw fail(
              `The server cannot be changed to the size ${size}.`,
              `Its system disk has ${current.disk} GB, this size has only ${wanted.disk} GB, and DigitalOcean cannot make a disk smaller. ` +
                (fitting.length > 0 ? `Choose a size that fits, such as ${fitting.join(", ")}.` : "Keep the size the server has."),
            );
          }
        }
      }

      const fingerprint = keyFingerprint(keyPair.publicKey);
      const keyPath = `/account/keys/${fingerprint}`;
      const existing = await call(keyPath);
      if (existing.status === 404) {
        const added = await call("/account/keys", "POST", { name: `DraftMesh Deployer (${domain})`, public_key: keyPair.publicKey.trim() });
        // 422 also means "already in use": another run registered it a moment ago.
        if (added.status === 422) await ok(keyPath);
        else if (added.status >= 300) throw error(added);
      } else if (existing.status >= 300) {
        throw error(existing);
      }
      return { ssh_key_fingerprints: [fingerprint] };
    },

    vars: ({ record, keyPair }, prepared) => ({
      ...cloudVars(record),
      size: record.settings.size,
      dns_zone: record.settings.dnsZone,
      // Also without prepare(), as on a destroy: the variable is required.
      ssh_key_fingerprints: [keyFingerprint(keyPair.publicKey)],
      ...prepared,
    }),

    env: (credentials) => ({ DIGITALOCEAN_TOKEN: credentialsFor(credentials, "digitalocean").token.trim() }),
    secretsOf: (credentials) => [credentialsFor(credentials, "digitalocean").token.trim()],

    async cleanup({ credentials, keyPair }) {
      await api(credentials).call(`/account/keys/${keyFingerprint(keyPair.publicKey)}`, "DELETE").catch(() => undefined);
    },

    ssh: (record) => sshAt(record, "root"),
    resourceLabels: {
      digitalocean_droplet: "Server",
      digitalocean_volume: "Documents disk",
      digitalocean_reserved_ip: "Fixed address",
      digitalocean_reserved_ip_assignment: "Fixed address connection",
      digitalocean_firewall: "Firewall",
      digitalocean_record: "DNS record",
    },
    pricingUrl: "https://www.digitalocean.com/pricing",
    bootLogCommand: "sudo -n tail -n 40 /var/log/cloud-init-output.log",
  };
}
