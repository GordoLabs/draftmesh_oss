import type { AddressRecord, DnsCall, DnsProvider } from "../shared/internal";
import { bearer, createClient, credentialsOf, isAddressType, isAt, relativeName, toZones, TTL } from "./common";

const q = encodeURIComponent;

/** For a domain in DigitalOcean while the server is elsewhere, or in another DigitalOcean account. */
export function digitalOceanDns(fetchFn: typeof fetch): DnsProvider {
  const api = (call: DnsCall) => createClient(fetchFn, {
    provider: "digitalocean",
    base: "https://api.digitalocean.com/v2",
    headers: bearer(credentialsOf(call, "digitalocean").token),
    denied: "In DigitalOcean, create a token that allows everything under domain, then connect again.",
    message: (body) => body?.message,
  }, call.signal);
  const records = (zoneId: string): string => `/domains/${q(zoneId)}/records`;

  return {
    async zones(call) {
      const send = api(call);
      const names: string[] = [];
      for (let page = 1; page <= 50; page += 1) {
        const body = await send(`/domains?per_page=200&page=${page}`);
        names.push(...(body?.domains ?? []).map((d: { name: string }) => d.name));
        if (!body?.links?.pages?.next) break;
      }
      return toZones(names.map((name) => ({ id: name, name })));
    },

    async find(call, zone, domain) {
      const body = await api(call)(`${records(zone.id)}?name=${q(domain)}&per_page=200`);
      const found: { id: number; name: string; type: string; data: string }[] = body?.domain_records ?? [];
      return found.flatMap((r): AddressRecord[] => (isAddressType(r.type) && isAt(r.name, domain, zone) ? [{ id: String(r.id), type: r.type, value: r.data }] : []));
    },

    async create(call, zone, domain, ip) {
      await api(call)(records(zone.id), "POST", { type: "A", name: relativeName(domain, zone), data: ip, ttl: TTL });
    },
    async update(call, zone, domain, record, ip) {
      await api(call)(`${records(zone.id)}/${q(record.id)}`, "PUT", { type: "A", name: relativeName(domain, zone), data: ip, ttl: TTL });
    },
    async remove(call, zone, _domain, record) {
      await api(call)(`${records(zone.id)}/${q(record.id)}`, "DELETE");
    },
  };
}
