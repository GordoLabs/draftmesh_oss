import type { DnsProviderId } from "../shared/contract";
import type { DnsProvider } from "../shared/internal";
import { cloudflareDns } from "./cloudflare";
import { digitalOceanDns } from "./digitalocean";
import { godaddyDns } from "./godaddy";
import { hetznerDns } from "./hetzner";
import { porkbunDns } from "./porkbun";
import { route53Dns, type Route53Maker } from "./route53";

export function createDnsProviders(deps: { fetchFn?: typeof fetch; route53?: Route53Maker } = {}): Record<DnsProviderId, DnsProvider> {
  const fetchFn = deps.fetchFn ?? fetch;
  return {
    cloudflare: cloudflareDns(fetchFn),
    godaddy: godaddyDns(fetchFn),
    route53: route53Dns(deps.route53),
    digitalocean: digitalOceanDns(fetchFn),
    hetzner: hetznerDns(fetchFn),
    porkbun: porkbunDns(fetchFn),
  };
}
