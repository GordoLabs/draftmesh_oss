// The rules for touching somebody's address record, whoever the provider is.
//
// The app writes one A record. It adds one where the name has none, and points an existing single one
// here when it made it, or when the user saw where it leads now and agreed. Anything else at the name
// is the user's to sort out: a CNAME, an IPv6 address, several addresses, routing rules.
import { DNS_NAMES, type DnsHost } from "../shared/contract";
import type { AddressRecord, DnsCall, DnsProvider, ManagedDns } from "../shared/internal";
import { fail } from "../targets/common";

export type Step =
  | { kind: "none" }
  | { kind: "create" }
  /** `replaces`: somebody else's address. `proxyOnly`: the address is right, and only the proxy is not as wanted. */
  | { kind: "update"; record: AddressRecord; replaces: string | null; proxyOnly: boolean };

export const sameName = (own: ManagedDns, host: DnsHost, domain: string): boolean =>
  own.provider === host.provider && own.zone.id === host.zone.id && own.domain === domain;

/** What is needed for `domain` to lead to `ip` (null: not known yet). `own`: records this deployment made. */
export async function nextStep(
  provider: DnsProvider, call: DnsCall, host: DnsHost, domain: string, ip: string | null, own: ManagedDns[],
): Promise<Step> {
  const found = await provider.find(call, host.zone, domain);
  if (found.length === 0) return { kind: "create" };
  const [record] = found;
  if (found.length > 1 || record!.type !== "A" || record!.routed) {
    throw fail(
      `${domain} already has other address records at ${DNS_NAMES[host.provider]}.`,
      `The app does not change these: ${found.map((r) => `${r.type} ${r.value}`).join(", ")}. Delete them there, then try again. Or choose another address, or add the record yourself.`,
    );
  }
  if (record!.value === ip) {
    return (record!.proxied ?? false) === host.proxied ? { kind: "none" } : { kind: "update", record: record!, replaces: null, proxyOnly: true };
  }
  const mine = own.some((o) => o.written && sameName(o, host, domain) && o.ip === record!.value);
  return { kind: "update", record: record!, replaces: mine ? null : record!.value, proxyOnly: false };
}

/**
 * Deletes a record this deployment made, unless somebody has changed it since. False when there is one that
 * the user may have added instead: that is deleted only once they have asked for it.
 */
export async function removeOwn(provider: DnsProvider, call: DnsCall, own: ManagedDns, asked: boolean): Promise<boolean> {
  const addresses = (await provider.find(call, own.zone, own.domain)).filter((r) => r.type === "A");
  const [record] = addresses;
  if (addresses.length !== 1 || record!.value !== own.ip || record!.routed) return true;
  if (!own.written && !asked) return false;
  await provider.remove(call, own.zone, own.domain, record!);
  return true;
}
