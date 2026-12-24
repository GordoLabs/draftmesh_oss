import { setTimeout as delay } from "node:timers/promises";
import type { AddressRecord, DnsCall, DnsProvider } from "../shared/internal";
import { fail } from "../targets/common";
import { bearer, createClient, credentialsOf, isAddressType, isAt, relativeName, toZones, TTL } from "./common";

const q = encodeURIComponent;

/** The zones of the Cloud API: https://docs.hetzner.cloud/reference/cloud. The older dns.hetzner.com is gone. */
export function hetznerDns(fetchFn: typeof fetch, pollMs = 1000): DnsProvider {
  const api = (call: DnsCall) => createClient(fetchFn, {
    provider: "hetzner",
    base: "https://api.hetzner.cloud/v1",
    headers: bearer(credentialsOf(call, "hetzner").token),
    denied: "In the Hetzner Console, create a token with the permission Read & Write in the project that has the domain, then connect again.",
    message: (body) => body?.error?.message,
  }, call.signal);
  const sets = (zoneId: string): string => `/zones/${q(zoneId)}/rrsets`;
  /** A change is an action that can fail after it was accepted. One that takes longer than this is left to finish. */
  const change = async (call: DnsCall, path: string, method: string, body?: unknown): Promise<void> => {
    const send = api(call);
    let action = (await send(path, method, body))?.action;
    for (let tries = 0; action?.status === "running" && tries < 15; tries += 1) {
      await delay(pollMs, undefined, call.signal ? { signal: call.signal } : {});
      action = (await send(`/zones/actions/${q(String(action.id))}`))?.action;
    }
    if (action?.status !== "error") return;
    throw fail("Hetzner could not change the address record.", "Wait a minute, then try again.", String(action.error?.message ?? ""));
  };

  return {
    async zones(call) {
      const send = api(call);
      const found: { id: string; name: string }[] = [];
      for (let page: number | null = 1; page !== null && page <= 100;) {
        // The records of a secondary zone come from another server.
        const body: any = await send(`/zones?mode=primary&per_page=50&page=${page}`);
        found.push(...(body?.zones ?? []).map((z: { id: number; name: string }) => ({ id: String(z.id), name: z.name })));
        page = body?.meta?.pagination?.next_page ?? null;
      }
      return toZones(found);
    },

    async find(call, zone, domain) {
      const body = await api(call)(`${sets(zone.id)}?name=${q(relativeName(domain, zone))}&per_page=50`);
      const found: { id: string; name: string; type: string; records: { value: string }[] }[] = body?.rrsets ?? [];
      return found.flatMap(({ id, name, type, records }): AddressRecord[] => (isAddressType(type) && isAt(name, domain, zone) ? records.map(({ value }) => ({ id, type, value })) : []));
    },

    async create(call, zone, domain, ip) {
      await change(call, sets(zone.id), "POST", { name: relativeName(domain, zone), type: "A", ttl: TTL, records: [{ value: ip }] });
    },
    async update(call, zone, domain, _record, ip) {
      await change(call, `${sets(zone.id)}/${q(relativeName(domain, zone))}/A/actions/set_records`, "POST", { records: [{ value: ip }] });
    },
    async remove(call, zone, domain) {
      await change(call, `${sets(zone.id)}/${q(relativeName(domain, zone))}/A`, "DELETE");
    },
  };
}
