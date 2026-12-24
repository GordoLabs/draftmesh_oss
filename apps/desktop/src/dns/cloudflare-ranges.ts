import { BlockList, isIPv4 } from "node:net";
import { isPublicIpv4 } from "./public-ip";

/**
 * The IPv4 addresses Cloudflare's proxy answers at: https://www.cloudflare.com/ips-v4, as of 2026-12-23.
 * The server's Caddyfile lists them too (a test compares the two).
 */
export const CLOUDFLARE_IPV4 = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20",
  "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
];

const list = new BlockList();
for (const range of CLOUDFLARE_IPV4) {
  const [net, prefix] = range.split("/");
  list.addSubnet(net!, Number(prefix));
}

/** AWS counts each range twice (ports 80 and 443) and allows 60 rules. */
const MOST = 25;
const LARGEST = 11;

/** Within the public internet, and no larger than a company's block. */
function isRange(value: unknown): value is string {
  const match = typeof value === "string" ? /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(value) : null;
  if (!match) return false;
  const [a, b, c, d, prefix] = match.slice(1).map(Number) as [number, number, number, number, number];
  const net = `${a}.${b}.${c}.${d}`;
  const host = ((a << 24) | (b << 16) | (c << 8) | d) & (prefix >= 32 ? 0 : 0xffffffff >>> prefix);
  return isPublicIpv4(net) && prefix >= LARGEST && prefix <= 32 && host === 0;
}

/** The ranges as Cloudflare publishes them now, sorted; null when they can't be had, or look wrong. */
export async function fetchCloudflareRanges(fetchFn: typeof fetch = fetch): Promise<string[] | null> {
  try {
    const response = await fetchFn("https://api.cloudflare.com/client/v4/ips", { redirect: "error", signal: AbortSignal.timeout(15_000) });
    const ranges: unknown = response.ok ? ((await response.json()) as { result?: { ipv4_cidrs?: unknown } } | null)?.result?.ipv4_cidrs : null;
    if (!Array.isArray(ranges) || ranges.length === 0 || ranges.length > MOST || !ranges.every(isRange)) return null;
    return [...new Set(ranges)].sort();
  } catch {
    return null;
  }
}

/** The name leads to Cloudflare's proxy and nowhere else. Which server is behind it, these addresses do not say. */
export const isBehindCloudflare = (addresses: string[]): boolean =>
  addresses.length > 0 && addresses.every((address) => isIPv4(address) && list.check(address));
