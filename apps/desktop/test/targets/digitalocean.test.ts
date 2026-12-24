import { describe, expect, it, vi } from "vitest";
import { createTargets } from "../../src/targets/index";
import { keyFingerprint } from "../../src/targets/digitalocean";
import { calls, context, deployed, failure, fakeFetch, keyPair, RECORD_CASES, settings } from "./helpers";

const TOKEN = ["dop", "v1", "not-a-real-token"].join("_");
const credentials = { target: "digitalocean", token: `${TOKEN}\n` } as const;
const FP = keyFingerprint(keyPair.publicKey);
const KEY = `GET /v2/account/keys/${FP}`;

const adapter = (fetchFn: typeof fetch) => createTargets({ fetchFn }).digitalocean;
const EMPTY = {
  "GET /v2/droplets": { body: { droplets: [] } },
  "GET /v2/volumes": { body: { volumes: [] } },
  "GET /v2/firewalls": { body: { firewalls: [] } },
};
const size = (slug: string, memory: number, over = {}) => ({
  slug, memory, vcpus: 2, price_monthly: memory / 200, regions: ["nyc3", "sfo3"], available: true, description: "Basic", ...over,
});

describe("verify", () => {
  it("names the account and sends the trimmed token", async () => {
    const fetchFn = fakeFetch({ "GET /v2/account": { body: { account: { uuid: "a1", email: "pat@example.com", team: { uuid: "t1", name: "Docs" } } } } });
    expect(await adapter(fetchFn).verify(credentials)).toEqual({ accountId: "team:t1", accountLabel: "pat@example.com (Docs)" });
    expect(new Headers(fetchFn.mock.calls[0]![1]!.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("tells accounts apart by the team, or by the account without one", async () => {
    const as = (account: object) => adapter(fakeFetch({ "GET /v2/account": { body: { account } } })).verify(credentials);
    const team = { uuid: "t1", name: "Docs" };
    expect((await as({ uuid: "a2", email: "sam@example.com", team })).accountId).toBe("team:t1");
    expect(await as({ uuid: "a1", email: "pat@example.com" })).toEqual({ accountId: "account:a1", accountLabel: "pat@example.com" });
    await failure(as({ email: "pat@example.com" }), [TOKEN]);
  });

  it.each([[401, /did not accept/], [403, /not allowed/], [429, /too many/], [500, /\(500\)/]])("maps %i", async (status, title) => {
    const fetchFn = fakeFetch({ "GET /v2/account": { status, body: { message: `bad ${TOKEN}` } } });
    expect((await failure(adapter(fetchFn).verify(credentials), [TOKEN])).user.title).toMatch(title);
  });

  it("maps a network failure without quoting it, and a token no header can carry", async () => {
    const broken = vi.fn<typeof fetch>(async () => {
      throw new TypeError(`Bearer ${TOKEN}`);
    });
    expect((await failure(adapter(broken).verify(credentials), [TOKEN])).user.title).toMatch(/Could not reach/);
    const pasted = await failure(adapter(broken).verify({ target: "digitalocean", token: `${TOKEN} \u2026` }), [TOKEN]);
    expect(pasted.user.title).toMatch(/did not accept/);
  });
});

describe("options", () => {
  const routes = {
    "GET /v2/regions": {
      body: {
        regions: [
          { slug: "nyc3", name: "New York 3", available: true, features: ["storage"] },
          { slug: "sfo3", name: "San Francisco 3", available: true, features: ["storage"] },
          { slug: "nyc1", name: "New York 1", available: true, features: ["ipv6"] },
          { slug: "ams2", name: "Amsterdam 2", available: false, features: ["storage"] },
          { slug: "tor1", name: "Toronto 1", available: true, features: ["storage"] },
        ],
      },
    },
    "GET /v2/sizes": (url: URL) =>
      url.searchParams.get("page") === "1"
        ? {
            body: {
              sizes: [size("s-1vcpu-2gb", 2048), size("s-4vcpu-8gb", 8192), size("gpu-h100", 8192), size("s-8vcpu-32gb", 32768)],
              links: { pages: { next: "https://elsewhere.example.com/v2/sizes?page=2" } },
            },
          }
        : { body: { sizes: [size("s-2vcpu-4gb", 4096), size("s-2vcpu-4gb-amd", 4096, { regions: ["sfo3"] }), size("s-off", 4096, { available: false })], links: {} } },
    "GET /v2/domains": { body: { domains: [{ name: "example.org" }, { name: "example.com" }] } },
  };

  it("offers regions with volumes and sizes that can build the image, across pages", async () => {
    const fetchFn = fakeFetch(routes);
    const o = await adapter(fetchFn).options(credentials, undefined);
    expect(o.regions.map((r) => r.value)).toEqual(["nyc3", "sfo3"]);
    expect(o.sizes.map((s) => s.value)).toEqual(["s-2vcpu-4gb", "s-4vcpu-8gb"]);
    expect(o.sizes[0]).toMatchObject({ detail: "2 vCPU, 4 GB memory", monthlyUsd: 20.48, memoryMb: 4096 });
    expect(o.dnsZones.map((z) => z.value)).toEqual(["example.com", "example.org"]);
    expect(o.defaults).toEqual({ region: "nyc3", zone: "", size: "s-2vcpu-4gb" });
    expect(o.notices).toEqual([]);
    for (const [url] of fetchFn.mock.calls) expect(new URL(String(url)).host).toBe("api.digitalocean.com");
    expect((await adapter(fetchFn).options(credentials, "sfo3")).sizes.map((s) => s.value)).toContain("s-2vcpu-4gb-amd");
  });

  it("goes on without the domains when the token may not list them", async () => {
    const o = await adapter(fakeFetch({ ...routes, "GET /v2/domains": { status: 403 } })).options(credentials, "nyc3");
    expect(o.dnsZones).toEqual([]);
    expect(o.notices).toHaveLength(1);
  });
});

describe("prepare and cleanup", () => {
  it("registers the key once, and gives the same answer every time", async () => {
    const fetchFn = fakeFetch({ ...EMPTY, "POST /v2/account/keys": { status: 201 } });
    const fresh = context("digitalocean", credentials);
    expect(await adapter(fetchFn).prepare(fresh)).toEqual({ ssh_key_fingerprints: [FP] });
    expect(calls(fetchFn, "POST")).toEqual(["/v2/account/keys"]);

    const known = fakeFetch({ ...EMPTY, [KEY]: {} });
    expect(await adapter(known).prepare(fresh)).toEqual({ ssh_key_fingerprints: [FP] });
    expect(calls(known, "POST")).toEqual([]);
  });

  it("takes a 422 for a key that is there after all, and reports any other", async () => {
    let looks = 0;
    const raced = fakeFetch({ ...EMPTY, "POST /v2/account/keys": { status: 422 }, [KEY]: () => ({ status: looks++ === 0 ? 404 : 200 }) });
    expect(await adapter(raced).prepare(context("digitalocean", credentials))).toEqual({ ssh_key_fingerprints: [FP] });
    const refused = fakeFetch({ ...EMPTY, "POST /v2/account/keys": { status: 422 } });
    await failure(adapter(refused).prepare(context("digitalocean", credentials)), [TOKEN]);
  });

  it.each([
    ["server", { "GET /v2/droplets": { body: { droplets: [{ name: "draftmesh" }] } } }],
    ["disk", { "GET /v2/volumes": { body: { volumes: [{ name: "draftmesh-data" }] } } }],
    ["firewall", { "GET /v2/firewalls": { body: { firewalls: [{ name: "draftmesh" }] } } }],
  ])("stops before registering anything when a %s has the name", async (kind, taken) => {
    const fetchFn = fakeFetch({ ...EMPTY, ...taken, "POST /v2/account/keys": { status: 201 } });
    expect((await failure(adapter(fetchFn).prepare(context("digitalocean", credentials)), [TOKEN])).user.title).toContain(`${kind} named`);
    expect(calls(fetchFn, "POST")).toEqual([]);
    // Its own resources carry the name once something was applied.
    for (const over of [{ applied: true }, { hasResources: true }]) {
      await expect(adapter(fetchFn).prepare(context("digitalocean", credentials, over))).resolves.toBeDefined();
    }
  });

  it("stops at an existing DNS record for the domain, but not at a TXT record", async () => {
    const record = (type: string) => fakeFetch({ ...EMPTY, [KEY]: {}, "GET /v2/domains/example.com/records": { body: { domain_records: [{ type }] } } });
    const ctx = context("digitalocean", credentials, { settings: settings({ dnsZone: "example.com" }) });
    expect((await failure(adapter(record("A")).prepare(ctx), [TOKEN])).user.title).toContain("docs.example.com");
    await expect(adapter(record("TXT")).prepare(ctx)).resolves.toBeDefined();
  });

  it.each(RECORD_CASES)("an existing DNS record, with %s", async (_, over, refused) => {
    const fetchFn = fakeFetch({ ...EMPTY, [KEY]: {}, "GET /v2/domains/example.com/records": { body: { domain_records: [{ type: "A", data: "203.0.113.5" }] } } });
    const deployedDns = over.deployedDns && { ...over.deployedDns, dnsZone: over.deployedDns.dnsZone.replace("ZONE", "example.com") };
    const run = adapter(fetchFn).prepare(
      context("digitalocean", credentials, { ...over, settings: settings({ dnsZone: "example.com" }), deployedDns: deployedDns ?? null }),
    );
    if (refused) expect((await failure(run, [TOKEN])).user.title).toContain("already a DNS record");
    else await expect(run).resolves.toBeDefined();
  });

  describe("a new size for a server that exists", () => {
    const droplet = { name: "draftmesh", region: { slug: "nyc3" }, size_slug: "s-2vcpu-4gb", disk: 80 };
    const prepare = (wanted: string, over = deployed(), droplets: object[] = [droplet]) => {
      const fetchFn = fakeFetch({
        ...EMPTY,
        "GET /v2/droplets": { body: { droplets } },
        "GET /v2/sizes": {
          body: { sizes: [size("s-2vcpu-4gb", 4096, { disk: 80 }), size("g-2vcpu-8gb", 8192, { disk: 25 }), size("s-4vcpu-8gb", 8192, { disk: 160 })] },
        },
        "POST /v2/account/keys": { status: 201 },
      });
      return { fetchFn, run: adapter(fetchFn).prepare(context("digitalocean", credentials, { ...over, settings: settings({ size: wanted }) })) };
    };

    it("is refused before anything changes when its disk is smaller, with sizes that fit", async () => {
      for (const over of [deployed(), { hasResources: true }]) {
        const { fetchFn, run } = prepare("g-2vcpu-8gb", over);
        const { user } = await failure(run, [TOKEN]);
        expect(user.title).toContain("g-2vcpu-8gb");
        expect(user.hint).toContain("such as s-2vcpu-4gb, s-4vcpu-8gb.");
        expect(calls(fetchFn, "POST")).toEqual([]);
      }
    });

    it("is fine with an equal or bigger disk, or when that server is gone", async () => {
      await expect(prepare("s-4vcpu-8gb").run).resolves.toBeDefined();
      await expect(prepare("s-2vcpu-4gb").run).resolves.toBeDefined();
      await expect(prepare("g-2vcpu-8gb", deployed(), []).run).resolves.toBeDefined();
    });
  });

  it("deletes the key afterwards, and never fails over it", async () => {
    const fetchFn = fakeFetch({ [`DELETE /v2/account/keys/${FP}`]: { status: 204 } });
    await adapter(fetchFn).cleanup(context("digitalocean", credentials));
    expect(calls(fetchFn, "DELETE")).toEqual([`/v2/account/keys/${FP}`]);
    await adapter(vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"))).cleanup(context("digitalocean", credentials));
  });
});
