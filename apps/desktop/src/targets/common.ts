// What the adapters share: errors, one JSON request, and the variables every configuration takes.
import { productOf } from "../products";
import type { TargetId } from "../shared/contract";
import { DeployError, type DeploymentRecord, type StoredCredentials } from "../shared/internal";

/** Building the image on the server needs this much. */
export const MIN_MEMORY_MB = 4096;

export const fail = (title: string, hint: string, detail?: string): DeployError =>
  new DeployError(detail ? { title, hint, detail } : { title, hint });

export const unreachable = (vendor: string): DeployError =>
  fail(`Could not reach ${vendor}.`, "Check this computer's internet connection, then try again.");

export function credentialsFor<T extends TargetId>(credentials: StoredCredentials, target: T): Extract<StoredCredentials, { target: T }> {
  if (credentials.target !== target) throw new Error(`Expected ${target} credentials`);
  return credentials as Extract<StoredCredentials, { target: T }>;
}

export interface Reply {
  status: number;
  // The providers' JSON; each caller reads the few fields it needs.
  body: any;
}

export async function requestJson(fetchFn: typeof fetch, vendor: string, url: string, init: RequestInit = {}): Promise<Reply> {
  let status: number;
  let text: string;
  try {
    const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(30_000) });
    status = res.status;
    text = await res.text();
  } catch {
    // The original error is dropped on purpose: it can quote a request header.
    throw unreachable(vendor);
  }
  try {
    return { status, body: JSON.parse(text) };
  } catch {
    return { status, body: null };
  }
}

/** The variables every cloud configuration declares under the same name. */
export function cloudVars(record: DeploymentRecord): Record<string, unknown> {
  const { settings } = record;
  return {
    domain: settings.domain,
    name: settings.name,
    region: settings.region,
    data_disk_gb: settings.diskGb,
    ssh_allowed_cidrs: record.sshCidr ? [record.sshCidr] : [],
    // Left out while everyone may connect: an older copy of the configuration does not know the variable.
    ...(record.webLimit.length > 0
      // The app checks the server at its own address, from wherever it may also sign in.
      ? { web_allowed_cidrs: [...new Set([...record.webLimit, record.sshCidr, record.webSelf])].filter((c) => c !== "") }
      : {}),
    ...imageVars(record),
  };
}

export function imageVars(record: DeploymentRecord): Record<string, unknown> {
  const { image } = record.settings;
  if (image.kind === "custom") return { image: image.image };
  const { id, install } = productOf(record);
  return {
    build_from_git: `${record.repository}.git#${record.releaseCommit}`,
    // Left out otherwise: an older copy of the configuration does not know these variables.
    ...(install.compose !== undefined
      ? { product: { id, service: install.service, port: install.port, compose: install.compose, prepare: install.prepare ?? "", secrets: install.generate } }
      : install.stage ? { build_target: install.stage, ...(install.image ? { image: install.image } : {}) } : {}),
  };
}

/** Nothing of this deployment exists yet, so anything carrying its names is someone else's. */
export const isFresh = (record: DeploymentRecord): boolean => !record.applied && !record.hasResources;

export function nameTaken(vendor: string, kind: string, name: string): DeployError {
  return fail(
    `Your ${vendor} account already has a ${kind} named "${name}".`,
    `Choose another name in the settings, such as ${name.slice(0, 38)}-2. The existing one has not been touched.`,
  );
}

/**
 * An address record found in the chosen zone was not made by this deployment, so it must go first:
 * also one that already points here, because Terraform cannot take over a record made by hand.
 */
export function mustCheckRecord(record: DeploymentRecord): boolean {
  const { domain, dnsZone } = record.settings;
  if (!dnsZone) return false;
  if (isFresh(record)) return true;
  const { deployedDns, attemptedDns } = record;
  // A first apply stopped part-way, before attemptedDns was kept: the record may be the one it made.
  if (!record.everApplied && attemptedDns === null) return false;
  return ![deployedDns, ...(attemptedDns ?? [])].some((own) => own?.domain === domain && own.dnsZone === dnsZone);
}

export function recordTaken(domain: string): DeployError {
  return fail(
    `There is already a DNS record for ${domain}.`,
    'Delete that record where you manage the domain, then try again. Or turn off "Create the address record for me" in the settings, or choose another address for this server.',
  );
}

/** The provider said yes but not who we are, so accounts could not be told apart later. */
export const unnamedAccount = (vendor: string): DeployError =>
  fail(`${vendor} did not say which account this is.`, "Wait a minute, then try again.");

export function zoneMismatch(domain: string, zone: string): DeployError {
  return fail(
    `The DNS zone ${zone} cannot hold ${domain}.`,
    `Choose the zone that matches the end of ${domain}, or choose to add the DNS record yourself.`,
  );
}

export const inZone = (domain: string, zone: string): boolean => domain === zone || domain.endsWith(`.${zone}`);

/** The record types that would clash with, or steer people away from, the A record Terraform makes. */
export const ADDRESS_RECORDS: readonly string[] = ["A", "AAAA", "CNAME"];

export const noSuitableRegion = (vendor: string): DeployError =>
  fail(`${vendor} offers no suitable region to this account.`, "Check that the account is active and has a payment method, then try again.");

export function sshAt(record: DeploymentRecord, user: string): { host: string; port: number; user: string } {
  if (!record.outputs) throw fail("This server has no address yet.", "Deploy it first, then try again.");
  return { host: record.outputs.publicIp, port: 22, user };
}
