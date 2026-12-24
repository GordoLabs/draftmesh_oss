import type { DnsProviderId } from "../shared/contract";

const SERVERS: [DnsProviderId, RegExp][] = [
  ["cloudflare", /\.ns\.cloudflare\.com$/],
  ["godaddy", /\.domaincontrol\.com$/],
  ["route53", /\.awsdns-\d+\.(com|net|org|co\.uk)$/],
  ["digitalocean", /^ns\d\.digitalocean\.com$/],
  ["hetzner", /\.ns\.hetzner\.(com|de)$/],
  ["porkbun", /\.ns\.porkbun\.com$/],
];

/** Who answers for a domain, by its name servers: those of the name itself, or of the nearest parent that has some. */
export async function detectDns(resolveNs: (name: string) => Promise<string[]>, domain: string): Promise<DnsProviderId | "other" | null> {
  const labels = domain.split(".");
  if (domain.length > 253 || !labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return null;
  for (let i = 0; i < labels.length - 1; i += 1) {
    const servers = (await resolveNs(labels.slice(i).join(".")).catch(() => [])).map((s) => s.toLowerCase().replace(/\.$/, ""));
    if (servers.length > 0) return SERVERS.find(([, pattern]) => servers.some((s) => pattern.test(s)))?.[0] ?? "other";
  }
  return null;
}
