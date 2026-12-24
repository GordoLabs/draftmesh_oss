import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { DnsHost } from "../../src/shared/contract";
import type { AddressRecord, DnsProvider, ManagedDns } from "../../src/shared/internal";
import { CLOUDFLARE_IPV4, fetchCloudflareRanges, isBehindCloudflare } from "../../src/dns/cloudflare-ranges";
import { detectDns } from "../../src/dns/detect";
import { nextStep, removeOwn } from "../../src/dns/record";
import { failure } from "../targets/helpers";

const HOST: DnsHost = { provider: "cloudflare", zone: { id: "z1", name: "example.com" }, proxied: false };
const DOMAIN = "docs.example.com";
const IP = "203.0.113.5";
const call = { credentials: { provider: "cloudflare", token: "unused" } } as const;
const a = (value: string, over: Partial<AddressRecord> = {}): AddressRecord => ({ id: "r1", type: "A", value, ...over });
const own = (ip: string, over: Partial<ManagedDns> = {}): ManagedDns => ({ ...HOST, domain: DOMAIN, ip, written: true, ...over });
const holding = (...records: AddressRecord[]) =>
  ({ zones: vi.fn(), find: vi.fn(async () => records), create: vi.fn(), update: vi.fn(), remove: vi.fn() }) satisfies DnsProvider;

describe("what to do with the record", () => {
  const step = (records: AddressRecord[], mine: ManagedDns[] = [], ip: string | null = IP) => nextStep(holding(...records), call, HOST, DOMAIN, ip, mine);

  it("adds one where there is none, and leaves a right one alone", async () => {
    expect(await step([])).toEqual({ kind: "create" });
    expect(await step([a(IP)])).toEqual({ kind: "none" });
  });

  it("says what it replaces, unless the app made it", async () => {
    expect(await step([a("198.51.100.4")])).toMatchObject({ kind: "update", replaces: "198.51.100.4" });
    expect(await step([a("198.51.100.4")], [own("198.51.100.4")])).toMatchObject({ kind: "update", replaces: null });
    expect(await step([a("198.51.100.4")], [own("198.51.100.9")])).toMatchObject({ replaces: "198.51.100.4" });
    expect(await step([a("198.51.100.4")], [own("198.51.100.4", { domain: "wiki.example.com" })])).toMatchObject({ replaces: "198.51.100.4" });
    expect(await step([a("198.51.100.4")], [], null)).toMatchObject({ replaces: "198.51.100.4" });
  });

  it("turns the proxy on or off as chosen, and leaves a right one alone", async () => {
    const chosen = (proxied: boolean, record: AddressRecord) => nextStep(holding(record), call, { ...HOST, proxied }, DOMAIN, IP, []);
    expect(await chosen(true, a(IP, { proxied: true }))).toEqual({ kind: "none" });
    expect(await chosen(false, a(IP, { proxied: true }))).toMatchObject({ kind: "update", replaces: null, proxyOnly: true });
    expect(await chosen(true, a(IP))).toMatchObject({ kind: "update", replaces: null, proxyOnly: true });
    expect(await chosen(true, a("198.51.100.4", { proxied: true }))).toMatchObject({ replaces: "198.51.100.4", proxyOnly: false });
  });

  it.each<[string, AddressRecord[]]>([
    ["a CNAME", [a("site.example.net", { type: "CNAME" })]],
    ["an IPv6 address", [a("2001:db8::1", { type: "AAAA" })]],
    ["an IPv6 address beside a right one", [a(IP), a("2001:db8::1", { type: "AAAA" })]],
    ["several addresses", [a(IP), a("198.51.100.4")]],
    ["routing rules", [a(IP, { routed: true })]],
  ])("does not touch %s", async (_what, records) => {
    const error = await failure(step(records), []);
    expect(error.user.hint).toContain(records[0]!.value);
  });
});

describe("deleting the record", () => {
  it("deletes only what is still as the app left it", async () => {
    const cases: [AddressRecord[], number][] = [
      [[a(IP)], 1], [[], 0], [[a("198.51.100.4")], 0], [[a(IP), a("198.51.100.4")], 0], [[a(IP, { routed: true })], 0],
      [[a("x.example.net", { type: "CNAME" })], 0],
    ];
    for (const [records, times] of cases) {
      const provider = holding(...records);
      expect(await removeOwn(provider, call, own(IP), false)).toBe(true);
      expect(provider.remove).toHaveBeenCalledTimes(times);
    }
  });

  it("asks first when the record may be the user's", async () => {
    const provider = holding(a(IP));
    expect(await removeOwn(provider, call, own(IP, { written: false }), false)).toBe(false);
    expect(provider.remove).not.toHaveBeenCalled();
    expect(await removeOwn(provider, call, own(IP, { written: false }), true)).toBe(true);
    expect(provider.remove).toHaveBeenCalledTimes(1);
  });
});

describe("Cloudflare's addresses", () => {
  it("are the same in the app and in the server's Caddyfile", async () => {
    const caddyfile = await readFile(new URL("../../../../Caddyfile", import.meta.url), "utf8");
    const trusted = /trusted_proxies static ((?:.*\\\n)*.*)/.exec(caddyfile)![1]!.split(/[\s\\]+/).filter(Boolean);
    expect(trusted.filter((range) => !range.includes(":"))).toEqual(CLOUDFLARE_IPV4);
    expect(trusted.filter((range) => range.includes(":"))).toHaveLength(7);
  });

  it("come from Cloudflare, sorted, or not at all when they look wrong", async () => {
    const answer = (ipv4_cidrs: unknown, status = 200) =>
      fetchCloudflareRanges(async () => new Response(JSON.stringify({ result: { ipv4_cidrs } }), { status }));
    expect(await answer(CLOUDFLARE_IPV4)).toEqual([...CLOUDFLARE_IPV4].sort());
    const wrong = [
      [], null, "104.16.0.0/13", [1], ["0.0.0.0/0"], ["104.0.0.0/8"], ["10.0.0.0/12"], ["104.16.0.1/13"], ["104.16.0.0"], ["104.16.0.0/33"], ["2400:cb00::/32"],
      ["999.16.0.0/13"], [...CLOUDFLARE_IPV4, "0.0.0.0/1"], Array.from({ length: 26 }, (_, i) => `104.16.${i}.0/24`),
    ];
    for (const ranges of wrong) expect(await answer(ranges), JSON.stringify(ranges)).toBeNull();
    expect(await answer(CLOUDFLARE_IPV4, 500)).toBeNull();
    expect(await fetchCloudflareRanges(async () => { throw new TypeError("offline"); })).toBeNull();
    expect(await fetchCloudflareRanges(async () => new Response("<html>"))).toBeNull();
  });

  it("count only when there is nothing else at the name", () => {
    expect(isBehindCloudflare(["104.21.5.9", "172.67.1.2"])).toBe(true);
    for (const other of [[], [IP], ["104.21.5.9", IP], ["104.32.0.1"]]) expect(isBehindCloudflare(other)).toBe(false);
  });
});

describe("whose name servers a domain uses", () => {
  const servers: Record<string, string[]> = {
    "example.com": ["amy.ns.cloudflare.com"], "team.example.com": ["ns-1.awsdns-01.co.uk."], "example.net": ["NS11.domaincontrol.com"],
    "example.org": ["ns1.fake.ns.cloudflare.com.example.org"],
  };
  const resolve = vi.fn(async (name: string) => servers[name] ?? Promise.reject(new Error("ENODATA")));

  it("asks the nearest parent that has some", async () => {
    expect(await detectDns(resolve, "docs.example.com")).toBe("cloudflare");
    expect(await detectDns(resolve, "docs.team.example.com")).toBe("route53");
    expect(await detectDns(resolve, "example.net")).toBe("godaddy");
    expect(await detectDns(resolve, "docs.example.org")).toBe("other");
    expect(await detectDns(resolve, "docs.nowhere.test")).toBeNull();
  });

  it("asks nothing about what is not a name", async () => {
    resolve.mockClear();
    for (const bad of ["", "com", "a b.example.com", "docs..example.com", `${"a".repeat(64)}.example.com`]) expect(await detectDns(resolve, bad)).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });
});
