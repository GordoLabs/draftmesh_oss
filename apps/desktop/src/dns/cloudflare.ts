import type { AddressRecord, DnsCall, DnsProvider } from "../shared/internal";
import { bearer, createClient, credentialsOf, isAddressType, isAt, toZones } from "./common";

const q = encodeURIComponent;

/** https://developers.cloudflare.com/api/resources/dns/subresources/records/ */
export function cloudflareDns(fetchFn: typeof fetch): DnsProvider {
  const api = (call: DnsCall) => createClient(fetchFn, {
    provider: "cloudflare",
    base: "https://api.cloudflare.com/client/v4",
    headers: bearer(credentialsOf(call, "cloudflare").token),
    denied: "In Cloudflare, give the token the permissions Zone > DNS > Edit and Zone > Zone > Read for this domain, then try again.",
    message: (body) => body?.errors?.[0]?.message,
    // 6003: not even the form of a token. 9109: a token it does not know, but also one without the permission.
    meaning: (_status, body) => {
      const { code, message } = body?.errors?.[0] ?? {};
      return code === 6003 || (code === 9109 && /invalid access token/i.test(message)) ? "refused" : null;
    },
  }, call.signal);
  const records = (zoneId: string): string => `/zones/${q(zoneId)}/dns_records`;
  const plain = (name: string, content: string, proxied: boolean) => ({ type: "A", name, content, ttl: 1, proxied });

  return {
    async zones(call) {
      const send = api(call);
      const found: { id: string; name: string }[] = [];
      for (let page = 1; page <= 100; page += 1) {
        // Only an active zone is one the internet asks Cloudflare about.
        const body = await send(`/zones?status=active&per_page=50&page=${page}`);
        found.push(...(body?.result ?? []));
        if (page >= (body?.result_info?.total_pages ?? 1)) break;
      }
      return toZones(found);
    },

    async find(call, zone, domain) {
      const body = await api(call)(`${records(zone.id)}?name=${q(domain)}&per_page=100`);
      const found: { id: string; name: string; type: string; content: string; proxied?: boolean }[] = body?.result ?? [];
      return found.flatMap((r): AddressRecord[] => (isAddressType(r.type) && isAt(r.name, domain, zone)
        ? [{ id: r.id, type: r.type, value: r.content, ...(r.proxied ? { proxied: true as const } : {}) }]
        : []));
    },

    async create(call, zone, domain, ip, proxied) {
      await api(call)(records(zone.id), "POST", plain(domain, ip, proxied));
    },
    async update(call, zone, domain, record, ip, proxied) {
      await api(call)(`${records(zone.id)}/${q(record.id)}`, "PATCH", plain(domain, ip, proxied));
    },
    async remove(call, zone, _domain, record) {
      await api(call)(`${records(zone.id)}/${q(record.id)}`, "DELETE");
    },
  };
}
