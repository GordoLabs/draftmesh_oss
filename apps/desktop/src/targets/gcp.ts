import { SignJWT, importPKCS8 } from "jose";
import type { Choice } from "../shared/contract";
import type { DeployError, StoredCredentials, TargetAdapter } from "../shared/internal";
import {
  ADDRESS_RECORDS, cloudVars, credentialsFor, fail, inZone, isFresh, mustCheckRecord, nameTaken, noSuitableRegion, recordTaken, requestJson,
  sshAt, zoneMismatch, type Reply,
} from "./common";
import { validateCloud } from "./validate";

const VENDOR = "Google Cloud";
/** Always this address: the file names one too, and a tampered file must not choose where a signed token goes. */
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_REGION = "us-central1";

const SIZES: Choice[] = [
  { value: "e2-medium", label: "Small (e2-medium)", detail: "2 shared vCPU, 4 GB memory", memoryMb: 4096 },
  { value: "e2-standard-2", label: "Medium (e2-standard-2)", detail: "2 vCPU, 8 GB memory", memoryMb: 8192 },
  { value: "n2-standard-2", label: "Steady (n2-standard-2)", detail: "2 vCPU, 8 GB memory", memoryMb: 8192 },
  { value: "e2-standard-4", label: "Large (e2-standard-4)", detail: "4 vCPU, 16 GB memory", memoryMb: 16384 },
];

interface ServiceAccount {
  type: "service_account";
  project_id: string;
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri: string;
}

const POLICY =
  "If Google Cloud refuses to create a key, your organization's policy blocks service account keys; ask its administrator to allow them for this project.";

function parseKey(json: string): ServiceAccount {
  let raw: Record<string, unknown> | null = null;
  try {
    raw = JSON.parse(json) as Record<string, unknown> | null;
  } catch {
    // Handled below, without the parser's message: it can quote the file.
  }
  const text = (field: string): string => (typeof raw?.[field] === "string" ? (raw[field] as string) : "");
  if (text("type") !== "service_account" || !text("project_id") || !text("client_email") || !text("private_key")) {
    throw fail(
      "This is not a Google Cloud service account key.",
      `In Google Cloud, open the service account, choose Keys, add a new key of type JSON, and pick the file it downloads. ${POLICY}`,
    );
  }
  return {
    type: "service_account",
    project_id: text("project_id"),
    client_email: text("client_email"),
    private_key: text("private_key"),
    ...(text("private_key_id") ? { private_key_id: text("private_key_id") } : {}),
    token_uri: TOKEN_URL,
  };
}

async function accessToken(fetchFn: typeof fetch, key: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  let assertion: string;
  try {
    assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/cloud-platform" })
      .setProtectedHeader({ alg: "RS256", typ: "JWT", ...(key.private_key_id ? { kid: key.private_key_id } : {}) })
      .setIssuer(key.client_email)
      .setAudience(TOKEN_URL)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(await importPKCS8(key.private_key, "RS256"));
  } catch {
    throw fail("The service account key file is damaged.", "Create a new JSON key for the service account in Google Cloud, and pick that file.");
  }
  const { status, body } = await requestJson(fetchFn, VENDOR, TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (status === 200 && typeof body?.access_token === "string") return body.access_token;
  if (status >= 500 || status === 429) throw fail(`Google Cloud answered with an error (${status}).`, "Wait a minute, then try again.");
  if (/short-lived|iat and exp/i.test(String(body?.error_description ?? ""))) {
    throw fail("Google Cloud refused the sign-in because this computer's clock is wrong.", "Set the date and time to update automatically, then try again.");
  }
  throw fail(
    "Google Cloud did not accept this service account key.",
    "The key or its service account may have been deleted or turned off, or your organization's policy may block service account keys. Create a new JSON key and connect again, or ask your Google Cloud administrator.",
  );
}

function errorFor({ status, body }: Reply, api: "compute" | "dns"): DeployError {
  const error = (body?.error ?? {}) as { details?: { reason?: string }[]; errors?: { reason?: string }[] };
  const reasons = [...(error.details ?? []), ...(error.errors ?? [])].map((e) => e.reason);
  if (reasons.includes("SERVICE_DISABLED") || reasons.includes("accessNotConfigured")) {
    return api === "compute"
      ? fail(
          "The Compute Engine API is turned off in this Google Cloud project.",
          "Use the button that opens the Compute Engine API page, choose Enable there, wait a minute, then try again.",
        )
      : fail("The Cloud DNS API is turned off in this Google Cloud project.", "Turn it on in the Google Cloud console, or choose to add the DNS record yourself.");
  }
  if (reasons.includes("BILLING_DISABLED")) {
    return fail("This Google Cloud project has no billing account.", "Link a billing account to the project in the Google Cloud console, then try again.");
  }
  if (status === 401) return fail("Google Cloud did not accept this service account key.", "Create a new JSON key for the service account, and connect again.");
  if (status === 403) {
    return fail(
      "This service account is not allowed to do what a deployment needs.",
      "In Google Cloud, give the service account the Compute Admin role, and DNS Administrator if the app should create the DNS record. Wait a minute, then try again.",
    );
  }
  if (status === 404) return fail("Google Cloud could not find something this deployment needs.", "Check the project, region and zone, then try again.");
  return fail(`Google Cloud answered with an error (${status}).`, "Wait a minute, then try again.");
}

async function connect(fetchFn: typeof fetch, credentials: StoredCredentials) {
  const key = parseKey(credentialsFor(credentials, "gcp").serviceAccountJson);
  const token = await accessToken(fetchFn, key);
  const project = encodeURIComponent(key.project_id);
  const bases = {
    compute: `https://compute.googleapis.com/compute/v1/projects/${project}`,
    dns: `https://dns.googleapis.com/dns/v1/projects/${project}`,
  };
  /** null on 404. Path segments are encoded here. */
  const find = async (api: "compute" | "dns", segments: string[], query: Record<string, string> = {}) => {
    const path = segments.map((s) => `/${encodeURIComponent(s)}`).join("");
    const search = new URLSearchParams(query).toString();
    const reply = await requestJson(fetchFn, VENDOR, `${bases[api]}${path}${search ? `?${search}` : ""}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (reply.status === 404) return null;
    if (reply.status >= 300) throw errorFor(reply, api);
    return reply.body;
  };
  const get: typeof find = async (api, segments, query) => {
    const body = await find(api, segments, query);
    if (body === null) throw errorFor({ status: 404, body: null }, api);
    return body;
  };
  return {
    projectId: key.project_id,
    find,
    get,
    async all<T>(api: "compute" | "dns", segments: string[], field: string, query: Record<string, string> = {}): Promise<T[]> {
      const items: T[] = [];
      let pageToken = "";
      for (let page = 0; page < 50; page += 1) {
        const body = await get(api, segments, pageToken ? { ...query, pageToken } : query);
        items.push(...((body?.[field] as T[] | undefined) ?? []));
        pageToken = body?.nextPageToken ?? "";
        if (!pageToken) break;
      }
      return items;
    },
  };
}

interface ManagedZone { name: string; dnsName: string; visibility?: string }
const bareName = (zone: ManagedZone): string => zone.dnsName.replace(/\.$/, "");

export function gcpTarget(fetchFn: typeof fetch): TargetAdapter {
  return {
    id: "gcp",

    async verify(credentials) {
      const { get, projectId } = await connect(fetchFn, credentials);
      await get("compute", []);
      return { accountId: projectId, accountLabel: `Project ${projectId}` };
    },

    async options(credentials, region) {
      const { all } = await connect(fetchFn, credentials);
      const notices: string[] = [];
      const [allZones, managed] = await Promise.all([
        all<{ name: string; status: string }>("compute", ["zones"], "items"),
        all<ManagedZone>("dns", ["managedZones"], "managedZones").catch((): ManagedZone[] => {
          notices.push(
            "Could not list the zones in Cloud DNS (it may be turned off, or not allowed for this service account), so you will need to add the DNS record yourself.",
          );
          return [];
        }),
      ]);
      // "us-central1-a" is an ordinary zone; "us-central1-ai1a" is a special one without these machines.
      const names = allZones.filter((z) => z.status === "UP" && /-[a-z]$/.test(z.name)).map((z) => z.name).sort();
      const regions = [...new Set(names.map((z) => z.slice(0, -2)))];
      const picked = regions.find((r) => r === region) ?? regions.find((r) => r === DEFAULT_REGION) ?? regions[0];
      if (!picked) throw noSuitableRegion(VENDOR);
      const zones = names.filter((z) => z.slice(0, -2) === picked);
      return {
        regions: regions.map((r) => ({ value: r, label: r })),
        zones: zones.map((z) => ({ value: z, label: z })),
        sizes: SIZES,
        dnsZones: managed
          .filter((z) => z.visibility !== "private")
          .map((z) => ({ value: z.name, label: bareName(z), detail: z.name }))
          .sort((a, b) => a.label.localeCompare(b.label)),
        defaults: { region: picked, zone: zones[0]!, size: SIZES[0]!.value },
        notices,
      };
    },

    // The zone value is Cloud DNS's own name for it, so prepare() checks that it holds the domain.
    validate: (s) => ({
      ...validateCloud(s),
      ...(s.region && /^[a-z]$/.test(s.zone.startsWith(`${s.region}-`) ? s.zone.slice(s.region.length + 1) : "")
        ? {}
        : { zone: "Choose a zone in the chosen region." }),
    }),

    async prepare({ credentials, record }) {
      const { find, all } = await connect(fetchFn, credentials);
      const { name, region, zone, size, dnsZone, domain } = record.settings;

      const network = await find("compute", ["global", "networks", "default"]);
      if (network === null || network?.autoCreateSubnetworks === false) {
        throw fail(
          network === null ? 'This Google Cloud project has no network named "default".' : 'The "default" network in this Google Cloud project has no automatic subnets.',
          "The server needs a network named default with automatic subnets. Create one under VPC networks in the Google Cloud console, or use another project.",
        );
      }
      if ((await find("compute", ["zones", zone, "machineTypes", size])) === null) {
        throw fail(`Google Cloud does not offer the size ${size} in ${zone}.`, "Choose another size or another zone in the settings.");
      }

      if (isFresh(record)) {
        const wanted: [string, string, string[]][] = [
          ["server", name, ["zones", zone, "instances"]],
          ["disk", `${name}-data`, ["zones", zone, "disks"]],
          ["fixed address", name, ["regions", region, "addresses"]],
          ["firewall rule", `${name}-web`, ["global", "firewalls"]],
          ["firewall rule", `${name}-ssh`, ["global", "firewalls"]],
          ["firewall rule", `${name}-deny-ssh`, ["global", "firewalls"]],
          ["firewall rule", `${name}-deny-web`, ["global", "firewalls"]],
        ];
        const found = await Promise.all(wanted.map(([, resource, path]) => find("compute", [...path, resource])));
        const taken = wanted.find((_, i) => found[i] !== null);
        if (taken) throw nameTaken(VENDOR, taken[0], taken[1]);
      }

      if (dnsZone) {
        const chosen = (await find("dns", ["managedZones", dnsZone])) as ManagedZone | null;
        if (!chosen) {
          throw fail("The chosen DNS zone no longer exists in this Google Cloud project.", "Choose another zone in the settings, or choose to add the DNS record yourself.");
        }
        const managed = bareName(chosen);
        if (!inZone(domain, managed)) throw zoneMismatch(domain, managed);
        if (mustCheckRecord(record)) {
          const records = await all<{ type: string }>("dns", ["managedZones", dnsZone, "rrsets"], "rrsets", { name: `${domain}.` });
          if (records.some((r) => ADDRESS_RECORDS.includes(r.type))) throw recordTaken(domain);
        }
      }
      return {};
    },

    vars: ({ credentials, record, keyPair }, prepared) => ({
      ...cloudVars(record),
      project: parseKey(credentialsFor(credentials, "gcp").serviceAccountJson).project_id,
      zone: record.settings.zone,
      machine_type: record.settings.size,
      ssh_public_key: keyPair.publicKey.trim(),
      dns_managed_zone: record.settings.dnsZone,
      // The default network lets everyone reach port 22; the app promises that nobody else can.
      close_other_ssh: true,
      ...prepared,
    }),

    env: (credentials) => ({ GOOGLE_CREDENTIALS: JSON.stringify(parseKey(credentialsFor(credentials, "gcp").serviceAccountJson)) }),

    secretsOf(credentials) {
      const json = credentialsFor(credentials, "gcp").serviceAccountJson;
      const key = parseKey(json);
      return [
        json,
        JSON.stringify(key),
        key.private_key,
        JSON.stringify(key.private_key).slice(1, -1),
        // Output is read line by line, so each line of the key counts on its own.
        ...key.private_key.split("\n").filter((line) => line.length >= 16 && !line.startsWith("-----")),
      ];
    },

    async cleanup() {},
    ssh: (record) => sshAt(record, "draftmesh"),
    resourceLabels: {
      google_compute_instance: "Server",
      google_compute_disk: "Documents disk",
      google_compute_address: "Fixed address",
      google_compute_firewall: "Firewall",
      google_dns_record_set: "DNS record",
    },
    pricingUrl: "https://cloud.google.com/compute/all-pricing",
    bootLogCommand: "sudo -n journalctl -u google-startup-scripts.service -n 40 --no-pager -o cat",
  };
}
