import { describe, expect, it, vi } from "vitest";
import type { DnsCredentials, DnsProviderId } from "../../src/shared/contract";
import type { DnsCall } from "../../src/shared/internal";
import { hetznerDns } from "../../src/dns/hetzner";
import { createDnsProviders } from "../../src/dns";
import { failure, fakeFetch, type Route } from "../targets/helpers";

const SECRET = ["not", "a", "real", "token"].join("-");
const DOMAIN = "docs.example.com";
const IP = "203.0.113.5";
const call = (credentials: DnsCredentials): DnsCall => ({ credentials });

type Routes = Record<string, Route | ((url: URL) => Route)>;
interface Case {
  id: Exclude<DnsProviderId, "route53">;
  credentials: DnsCredentials;
  zone: { id: string; name: string };
  /** One page of domains, with the zone in it. */
  zones: Routes;
  /** An A record for the domain, and one for a name nobody asked about. */
  find: Routes;
  created: [route: string, body: unknown];
  updated: [route: string, body: unknown];
  removed: string;
  refused: Route;
  denied: Route;
}

const CASES: Case[] = [
  {
    id: "cloudflare", credentials: { provider: "cloudflare", token: SECRET }, zone: { id: "z1", name: "example.com" },
    zones: { "GET /client/v4/zones": { body: { result: [{ id: "z1", name: "example.com" }], result_info: { total_pages: 1 } } } },
    find: {
      "GET /client/v4/zones/z1/dns_records": { body: { result: [
        { id: "r1", name: DOMAIN, type: "A", content: "198.51.100.4", proxied: false }, { id: "r2", name: "example.com", type: "A", content: "198.51.100.9" },
        { id: "r3", name: DOMAIN, type: "TXT", content: "x" },
      ] } },
    },
    created: ["POST /client/v4/zones/z1/dns_records", { type: "A", name: DOMAIN, content: IP, ttl: 1, proxied: false }],
    updated: ["PATCH /client/v4/zones/z1/dns_records/r1", { type: "A", name: DOMAIN, content: IP, ttl: 1, proxied: false }],
    removed: "DELETE /client/v4/zones/z1/dns_records/r1",
    refused: { status: 403, body: { errors: [{ code: 9109, message: "Invalid access token" }] } },
    denied: { status: 403, body: { errors: [{ code: 10000, message: "Authentication error" }] } },
  },
  {
    id: "godaddy", credentials: { provider: "godaddy", token: SECRET }, zone: { id: "example.com", name: "example.com" },
    zones: { "GET /v3/domains/domain-names": { body: { items: [{ domain: "example.com" }], links: [] } } },
    find: {
      "GET /v3/domains/zones/example.com/dns-records": { body: { items: [
        { recordId: "r1", name: "docs", type: "A", data: "198.51.100.4" }, { recordId: "r2", name: "@", type: "A", data: "198.51.100.9" },
      ] } },
    },
    created: ["POST /v3/domains/zones/example.com/dns-records", { name: "docs", type: "A", data: IP, ttl: 600 }],
    updated: ["PUT /v3/domains/zones/example.com/dns-records/r1", { name: "docs", type: "A", data: IP, ttl: 600 }],
    removed: "DELETE /v3/domains/zones/example.com/dns-records/r1",
    refused: { status: 401 }, denied: { status: 403 },
  },
  {
    id: "digitalocean", credentials: { provider: "digitalocean", token: SECRET }, zone: { id: "example.com", name: "example.com" },
    zones: { "GET /v2/domains": { body: { domains: [{ name: "example.com" }] } } },
    find: {
      "GET /v2/domains/example.com/records": { body: { domain_records: [
        { id: 1, name: "docs", type: "A", data: "198.51.100.4" }, { id: 2, name: "@", type: "A", data: "198.51.100.9" },
      ] } },
    },
    created: ["POST /v2/domains/example.com/records", { type: "A", name: "docs", data: IP, ttl: 300 }],
    updated: ["PUT /v2/domains/example.com/records/1", { type: "A", name: "docs", data: IP, ttl: 300 }],
    removed: "DELETE /v2/domains/example.com/records/1",
    refused: { status: 401 }, denied: { status: 403 },
  },
  {
    id: "hetzner", credentials: { provider: "hetzner", token: SECRET }, zone: { id: "7", name: "example.com" },
    zones: { "GET /v1/zones": { body: { zones: [{ id: 7, name: "example.com" }], meta: { pagination: { next_page: null } } } } },
    find: {
      "GET /v1/zones/7/rrsets": { body: { rrsets: [
        { id: "docs/A", name: "docs", type: "A", records: [{ value: "198.51.100.4" }] }, { id: "@/A", name: "@", type: "A", records: [{ value: "198.51.100.9" }] },
      ] } },
    },
    created: ["POST /v1/zones/7/rrsets", { name: "docs", type: "A", ttl: 300, records: [{ value: IP }] }],
    updated: ["POST /v1/zones/7/rrsets/docs/A/actions/set_records", { records: [{ value: IP }] }],
    removed: "DELETE /v1/zones/7/rrsets/docs/A",
    refused: { status: 401 }, denied: { status: 403 },
  },
  {
    id: "porkbun", credentials: { provider: "porkbun", apiKey: "a-key", secretKey: SECRET }, zone: { id: "example.com", name: "example.com" },
    zones: { "POST /api/json/v3/domain/listAll": { body: { status: "SUCCESS", domains: [{ domain: "example.com" }] } } },
    find: {
      "POST /api/json/v3/dns/retrieveByNameType/example.com/A/docs": { body: { records: [{ id: "r1", name: DOMAIN, type: "A", content: "198.51.100.4" }] } },
      "POST /api/json/v3/dns/retrieveByNameType/example.com/AAAA/docs": { body: { records: [] } },
      "POST /api/json/v3/dns/retrieveByNameType/example.com/CNAME/docs": { body: { records: [] } },
      "POST /api/json/v3/dns/retrieveByNameType/example.com/ALIAS/docs": { body: { records: [] } },
    },
    created: ["POST /api/json/v3/dns/create/example.com", { name: "docs", type: "A", content: IP, ttl: 600 }],
    updated: ["POST /api/json/v3/dns/edit/example.com/r1", { name: "docs", type: "A", content: IP, ttl: 600 }],
    removed: "POST /api/json/v3/dns/delete/example.com/r1",
    refused: { status: 400, body: { status: "ERROR", code: "INVALID_API_KEYS_001" } },
    denied: { status: 400, body: { status: "ERROR", code: "API_ACCESS_DISABLED" } },
  },
];

const sent = (fetchFn: ReturnType<typeof fakeFetch>) => fetchFn.mock.calls.map(([url, init]) => ({
  route: `${init?.method} ${new URL(String(url)).pathname}`, url: String(url), body: init?.body ? JSON.parse(String(init.body)) as unknown : undefined, init,
}));

describe.each(CASES)("$id", (c) => {
  const using = (routes: Routes) => {
    const fetchFn = fakeFetch(routes);
    return { fetchFn, dns: createDnsProviders({ fetchFn })[c.id] };
  };

  it("lists the domains, and sends the secret in a header only", async () => {
    const { dns, fetchFn } = using(c.zones);
    expect(await dns.zones(call(c.credentials))).toEqual([c.zone]);
    for (const { url, body, init } of sent(fetchFn)) {
      expect(url + JSON.stringify(body ?? "")).not.toContain(SECRET);
      expect(JSON.stringify(init?.headers)).toContain(SECRET);
      expect(init?.redirect).toBe("error");
    }
  });

  it("finds the records at exactly the name", async () => {
    const { dns } = using(c.find);
    expect(await dns.find(call(c.credentials), c.zone, DOMAIN)).toEqual([{ id: expect.any(String), type: "A", value: "198.51.100.4" }]);
  });

  it("creates, updates and deletes one record", async () => {
    const { dns, fetchFn } = using({ ...c.find, [c.created[0]]: {}, [c.updated[0]]: {}, [c.removed]: { status: c.id === "porkbun" ? 200 : 204 } });
    const [record] = await dns.find(call(c.credentials), c.zone, DOMAIN);
    fetchFn.mockClear();
    await dns.create(call(c.credentials), c.zone, DOMAIN, IP, false);
    await dns.update(call(c.credentials), c.zone, DOMAIN, record!, IP, false);
    await dns.remove(call(c.credentials), c.zone, DOMAIN, record!);
    const [create, update, remove] = sent(fetchFn);
    expect([create!.route, create!.body]).toEqual(c.created);
    expect([update!.route, update!.body]).toEqual(c.updated);
    expect(remove!.route).toBe(c.removed);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("tells bad details, missing rights and other errors apart, without the secret", async () => {
    const zones = Object.keys(c.zones)[0]!;
    const title = async (route: Route) => (await failure(using({ [zones]: route }).dns.zones(call(c.credentials)), [SECRET])).user.title;
    expect(await title(c.refused)).toContain("did not accept");
    expect(await title(c.denied)).toContain("does not allow");
    expect(await title({ status: 429 })).toContain("too many");
    const quoted = { message: SECRET, errors: [{ message: SECRET }], error: { message: SECRET } };
    expect(await title({ status: 500, body: quoted })).toContain("500");
  });

  it("does not quote a header when the network fails, or send one that cannot be sent", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => { throw new Error(`bad header ${SECRET}`); });
    const dns = createDnsProviders({ fetchFn })[c.id];
    await failure(dns.zones(call(c.credentials)), [SECRET]);
    fetchFn.mockClear();
    const broken = Object.fromEntries(Object.entries(c.credentials).map(([k, v]) => [k, k === "provider" ? v : `a\nb-${v}`])) as DnsCredentials;
    expect((await failure(dns.zones(call(broken)), [SECRET])).user.title).toContain("did not accept");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("the domain itself", () => {
  it("is @ or nothing, as each provider wants it", async () => {
    const names: unknown[] = [];
    for (const c of CASES) {
      const fetchFn = fakeFetch({ [c.created[0]]: {} });
      await createDnsProviders({ fetchFn })[c.id].create(call(c.credentials), c.zone, "example.com", IP, false);
      names.push((sent(fetchFn)[0]!.body as { name: string }).name);
    }
    expect(names).toEqual(["example.com", "@", "@", "@", ""]);
  });
});

describe("pages of domains", () => {
  it("follows GoDaddy's cursor, but to no other address", async () => {
    const fetchFn = fakeFetch({
      "GET /v3/domains/domain-names": (url) => (url.searchParams.get("pageToken") === "next"
        ? { body: { items: [{ domain: "example.org" }], links: [] } }
        : { body: { items: [{ domain: "example.com" }], links: [{ rel: "next", href: "https://elsewhere.example.net/x?pageToken=next" }] } }),
    });
    const found = await createDnsProviders({ fetchFn }).godaddy.zones(call({ provider: "godaddy", token: SECRET }));
    expect(found.map((z) => z.name)).toEqual(["example.com", "example.org"]);
    for (const { url } of sent(fetchFn)) expect(new URL(url).host).toBe("api.godaddy.com");
  });

  it("reads every page at Cloudflare and Hetzner", async () => {
    const fetchFn = fakeFetch({
      "GET /client/v4/zones": (url) => ({ body: { result: [{ id: url.searchParams.get("page"), name: `p${url.searchParams.get("page")}.example.com` }], result_info: { total_pages: 3 } } }),
      "GET /v1/zones": (url) => ({ body: { zones: [{ id: 1, name: `p${url.searchParams.get("page")}.example.com` }], meta: { pagination: { next_page: url.searchParams.get("page") === "1" ? 2 : null } } } }),
    });
    const dns = createDnsProviders({ fetchFn });
    expect(await dns.cloudflare.zones(call({ provider: "cloudflare", token: SECRET }))).toHaveLength(3);
    expect(await dns.hetzner.zones(call({ provider: "hetzner", token: SECRET }))).toHaveLength(2);
  });
});

it("reports a change that Hetzner accepted and then could not make", async () => {
  const fetchFn = fakeFetch({ "POST /v1/zones/7/rrsets": { status: 201, body: { action: { status: "error", error: { message: "zone is locked" } } } } });
  const run = createDnsProviders({ fetchFn }).hetzner.create(call({ provider: "hetzner", token: SECRET }), { id: "7", name: "example.com" }, DOMAIN, IP, false);
  expect((await failure(run, [SECRET])).user.detail).toContain("locked");
});

it("waits for the end of a change at Hetzner", async () => {
  const answers = ["running", "error"];
  const fetchFn = fakeFetch({
    "POST /v1/zones/7/rrsets": { status: 201, body: { action: { id: 5, status: "running" } } },
    "GET /v1/zones/actions/5": () => ({ body: { action: { id: 5, status: answers.shift(), error: { message: "zone is locked" } } } }),
  });
  const run = hetznerDns(fetchFn, 1).create(call({ provider: "hetzner", token: SECRET }), { id: "7", name: "example.com" }, DOMAIN, IP, false);
  expect((await failure(run, [SECRET])).user.detail).toContain("locked");
  expect(answers).toEqual([]);
});

it("reads and writes Cloudflare's proxy", async () => {
  const credentials = { provider: "cloudflare", token: SECRET } as const;
  const zone = { id: "z1", name: "example.com" };
  const fetchFn = fakeFetch({
    "GET /client/v4/zones/z1/dns_records": { body: { result: [{ id: "r1", name: DOMAIN, type: "A", content: IP, proxied: true }] } },
    "POST /client/v4/zones/z1/dns_records": {}, "PATCH /client/v4/zones/z1/dns_records/r1": {},
  });
  const dns = createDnsProviders({ fetchFn }).cloudflare;
  const [record] = await dns.find(call(credentials), zone, DOMAIN);
  expect(record).toEqual({ id: "r1", type: "A", value: IP, proxied: true });
  fetchFn.mockClear();
  await dns.create(call(credentials), zone, DOMAIN, IP, true);
  await dns.update(call(credentials), zone, DOMAIN, record!, IP, true);
  expect(sent(fetchFn).map(({ body }) => (body as { proxied: boolean }).proxied)).toEqual([true, true]);
});

it("sees Porkbun's parking page at the domain itself", async () => {
  const path = "POST /api/json/v3/dns/retrieveByNameType/example.com";
  const fetchFn = fakeFetch({
    [`${path}/A`]: { body: { records: [] } }, [`${path}/AAAA`]: { body: { records: [] } }, [`${path}/CNAME`]: { body: { records: [] } },
    [`${path}/ALIAS`]: { body: { records: [{ id: 5, content: "pixie.porkbun.com" }] } },
  });
  const found = await createDnsProviders({ fetchFn }).porkbun.find(call({ provider: "porkbun", apiKey: "a", secretKey: SECRET }), { id: "example.com", name: "example.com" }, "example.com");
  expect(found).toEqual([{ id: "5", type: "CNAME", value: "pixie.porkbun.com" }]);
});

describe("route53", () => {
  const credentials = { provider: "route53", accessKeyId: "AKIAEXAMPLE", secretAccessKey: SECRET } as const;
  const zone = { id: "Z1", name: "example.com" };
  const using = (answer: (name: string, input: any) => unknown) => {
    const send = vi.fn(async (command: any) => answer(command.constructor.name, command.input));
    return { send, dns: createDnsProviders({ route53: () => ({ send }) as never }).route53 };
  };
  const set = (over: object = {}) => ({ Name: `${DOMAIN}.`, Type: "A", TTL: 60, ResourceRecords: [{ Value: IP }], ...over });

  it("lists public zones over every page", async () => {
    const { dns } = using((_name, { Marker }) => (Marker
      ? { HostedZones: [{ Id: "/hostedzone/Z2", Name: "example.org." }], IsTruncated: false }
      : { HostedZones: [{ Id: "/hostedzone/Z1", Name: "example.com." }, { Id: "/hostedzone/ZP", Name: "inside.example.", Config: { PrivateZone: true } }], IsTruncated: true, NextMarker: "Z2" }));
    expect(await dns.zones(call(credentials))).toEqual([zone, { id: "Z2", name: "example.org" }]);
  });

  it("finds plain, alias and routed records at exactly the name", async () => {
    const { dns } = using(() => ({ ResourceRecordSets: [
      set(), set({ Type: "AAAA", ResourceRecords: undefined, TTL: undefined, AliasTarget: { DNSName: "lb.example.net." } }),
      set({ SetIdentifier: "eu" }), set({ TrafficPolicyInstanceId: "tp" }), set({ Name: "docsx.example.com." }), set({ Type: "TXT" }),
    ] }));
    expect(await dns.find(call(credentials), zone, DOMAIN)).toEqual([
      { id: "A", type: "A", value: IP }, { id: "AAAA", type: "AAAA", value: "lb.example.net" }, { id: "eu", type: "A", value: IP, routed: true },
      { id: "A", type: "A", value: IP, routed: true },
    ]);
  });

  it("deletes exactly what is there, and only when it still has the value", async () => {
    const { dns, send } = using(() => ({ ResourceRecordSets: [set()] }));
    await dns.remove(call(credentials), zone, DOMAIN, { id: "A", type: "A", value: IP });
    expect(send.mock.calls.at(-1)![0].input.ChangeBatch.Changes).toEqual([{ Action: "DELETE", ResourceRecordSet: set() }]);
    send.mockClear();
    await dns.remove(call(credentials), zone, DOMAIN, { id: "A", type: "A", value: "198.51.100.4" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("creates without overwriting", async () => {
    const { dns, send } = using(() => ({}));
    await dns.create(call(credentials), zone, DOMAIN, IP, false);
    await dns.update(call(credentials), zone, DOMAIN, { id: "A", type: "A", value: "x" }, IP, false);
    expect(send.mock.calls.map(([c]) => c.input.ChangeBatch.Changes[0])).toEqual(
      ["CREATE", "UPSERT"].map((Action) => ({ Action, ResourceRecordSet: { Name: `${DOMAIN}.`, Type: "A", TTL: 300, ResourceRecords: [{ Value: IP }] } })),
    );
  });

  it("explains errors by name, never with the SDK's text", async () => {
    const title = async (error: object) => {
      const { dns } = using(() => { throw Object.assign(new Error(`quoted ${SECRET}`), error); });
      return (await failure(dns.zones(call(credentials)), [SECRET])).user.title;
    };
    expect(await title({ name: "InvalidClientTokenId", $metadata: { httpStatusCode: 403 } })).toContain("did not accept");
    expect(await title({ name: "AccessDenied", $metadata: { httpStatusCode: 403 } })).toContain("does not allow");
    expect(await title({ name: "Throttling", $metadata: { httpStatusCode: 400 } })).toContain("error");
    expect(await title({ name: "TimeoutError" })).toContain("AWS");
  });
});
