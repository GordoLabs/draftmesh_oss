import type { AddressRecord, DnsCall, DnsProvider } from "../shared/internal";
import { bearer, createClient, credentialsOf, isAddressType, isAt, relativeName, toZones } from "./common";

const q = encodeURIComponent;
/** The least GoDaddy takes. */
const TTL = 600;

/** Version 3, which takes personal access tokens: https://developer.godaddy.com/en/docs/references/rest/domains/v3 */
export function godaddyDns(fetchFn: typeof fetch): DnsProvider {
  const api = (call: DnsCall) => createClient(fetchFn, {
    provider: "godaddy",
    base: "https://api.godaddy.com/v3/domains",
    headers: bearer(credentialsOf(call, "godaddy").token),
    denied: "In GoDaddy, create a token with the scopes domains.domain:read and domains.dns:update, then connect again. The token must be from the account that has the domain.",
    message: (body) => body?.message,
  }, call.signal);
  const records = (zoneId: string): string => `/zones/${q(zoneId)}/dns-records`;

  return {
    async zones(call) {
      const send = api(call);
      const names: string[] = [];
      let token: string | null = null;
      for (let page = 1; page <= 100; page += 1) {
        const body = await send(`/domain-names?statuses=ACTIVE,LOCKED&pageSize=200${token ? `&pageToken=${q(token)}` : ""}`);
        names.push(...(body?.items ?? []).map((d: { domain: string }) => d.domain));
        // Only the cursor is taken from the link: our token goes to no address but ours.
        const next = (body?.links ?? []).find((l: { rel: string }) => l.rel === "next")?.href;
        token = typeof next === "string" ? new URLSearchParams(next.split("?")[1]).get("pageToken") : null;
        if (!token) break;
      }
      return toZones(names.map((name) => ({ id: name, name })));
    },

    async find(call, zone, domain) {
      const body = await api(call)(`${records(zone.id)}?name=${q(relativeName(domain, zone))}&pageSize=100`);
      const found: { recordId: string; name: string; type: string; data: string }[] = body?.items ?? [];
      return found.flatMap((r): AddressRecord[] => (isAddressType(r.type) && isAt(r.name, domain, zone) ? [{ id: r.recordId, type: r.type, value: r.data }] : []));
    },

    async create(call, zone, domain, ip) {
      await api(call)(records(zone.id), "POST", { name: relativeName(domain, zone), type: "A", data: ip, ttl: TTL });
    },
    async update(call, zone, domain, record, ip) {
      await api(call)(`${records(zone.id)}/${q(record.id)}`, "PUT", { name: relativeName(domain, zone), type: "A", data: ip, ttl: TTL });
    },
    async remove(call, zone, _domain, record) {
      await api(call)(`${records(zone.id)}/${q(record.id)}`, "DELETE");
    },
  };
}
