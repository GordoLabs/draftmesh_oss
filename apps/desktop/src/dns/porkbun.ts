import type { DnsZone } from "../shared/contract";
import type { AddressRecord, DnsCall, DnsProvider } from "../shared/internal";
import { createClient, credentialsOf, relativeName, toZones } from "./common";

const q = encodeURIComponent;
/** The least Porkbun usually takes. */
const TTL = 600;
const PAGE = 1000;
/** Porkbun answers most errors with 400 and a code. */
const REFUSED = /^(INVALID_API_KEYS_\d+|API_KEY_REQUIRED|MISSING_SECRETAPIKEY|INVALID_USER)$/;
const DENIED = /^(API_ACCESS_DISABLED|DOMAIN_NOT_ALLOWED|INSUFFICIENT_SCOPE|IP_NOT_ALLOWED)$/;

/** https://porkbun.com/api/json/v3/documentation */
export function porkbunDns(fetchFn: typeof fetch): DnsProvider {
  const api = (call: DnsCall) => {
    const { apiKey, secretKey } = credentialsOf(call, "porkbun");
    return createClient(fetchFn, {
      provider: "porkbun",
      base: "https://api.porkbun.com/api/json/v3",
      headers: { "x-api-key": apiKey.trim(), "x-secret-api-key": secretKey.trim() },
      denied: "In Porkbun, turn on API access in the settings of this domain, and check that the key may change DNS. Then try again.",
      message: (body) => body?.message,
      meaning: (_status, body) => (REFUSED.test(body?.code) ? "refused" : DENIED.test(body?.code) ? "denied" : null),
    }, call.signal);
  };
  /** Empty for the domain itself. */
  const sub = (domain: string, zone: DnsZone): string => relativeName(domain, zone).replace("@", "");

  return {
    async zones(call) {
      const send = api(call);
      const names: string[] = [];
      for (let start = 0; start < 100 * PAGE; start += PAGE) {
        const body = await send("/domain/listAll", "POST", { start });
        const domains: { domain: string }[] = body?.domains ?? [];
        names.push(...domains.map((d) => d.domain));
        if (domains.length < PAGE) break;
      }
      return toZones(names.map((name) => ({ id: name, name })));
    },

    async find(call, zone, domain) {
      const send = api(call);
      const name = sub(domain, zone) && `/${q(sub(domain, zone))}`;
      const found: AddressRecord[] = [];
      // An ALIAS is a CNAME that may stand at the domain itself, where Porkbun's parking page has one.
      for (const [asked, type] of [["A", "A"], ["AAAA", "AAAA"], ["CNAME", "CNAME"], ["ALIAS", "CNAME"]] as const) {
        const body = await send(`/dns/retrieveByNameType/${q(zone.id)}/${asked}${name}`, "POST", {});
        found.push(...(body?.records ?? []).map((r: { id: string | number; content: string }) => ({ id: String(r.id), type, value: r.content })));
      }
      return found;
    },

    async create(call, zone, domain, ip) {
      await api(call)(`/dns/create/${q(zone.id)}`, "POST", { name: sub(domain, zone), type: "A", content: ip, ttl: TTL });
    },
    async update(call, zone, domain, record, ip) {
      await api(call)(`/dns/edit/${q(zone.id)}/${q(record.id)}`, "POST", { name: sub(domain, zone), type: "A", content: ip, ttl: TTL });
    },
    async remove(call, zone, _domain, record) {
      await api(call)(`/dns/delete/${q(zone.id)}/${q(record.id)}`, "POST", {});
    },
  };
}
