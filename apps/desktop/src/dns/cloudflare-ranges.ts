import { BlockList, isIPv4 } from "node:net";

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

/** The name leads to Cloudflare's proxy and nowhere else. Which server is behind it, these addresses do not say. */
export const isBehindCloudflare = (addresses: string[]): boolean =>
  addresses.length > 0 && addresses.every((address) => isIPv4(address) && list.check(address));
