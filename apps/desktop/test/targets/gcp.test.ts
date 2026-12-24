import { generateKeyPairSync } from "node:crypto";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { describe, expect, it, vi } from "vitest";
import { createTargets } from "../../src/targets/index";
import { calls, context, failure, fakeFetch, inOwnZone, RECORD_CASES, settings, type Route } from "./helpers";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const KEY_LINE = privateKey.split("\n")[1]!;
const ACCESS = "fake-access-token";
const SECRETS = [KEY_LINE, ACCESS];
const file = {
  type: "service_account", project_id: "my-project-id", private_key_id: "kid1", private_key: privateKey,
  client_email: "deployer@my-project-id.example.com", token_uri: "https://evil.example.com/token",
};
const credentials = { target: "gcp", serviceAccountJson: JSON.stringify(file) } as const;

const COMPUTE = "GET /compute/v1/projects/my-project-id";
const DNS = "GET /dns/v1/projects/my-project-id/managedZones";
const TOKEN = { "POST /token": { body: { access_token: ACCESS } } };
const adapter = (routes: Record<string, Route | ((url: URL) => Route)>) => {
  const fetchFn = fakeFetch({ ...TOKEN, ...routes });
  return { fetchFn, gcp: createTargets({ fetchFn }).gcp };
};
const refused = (reason: string, status = 403): Route => ({ status, body: { error: { code: status, details: [{ reason }] } } });

describe("verify", () => {
  it("signs in at Google's own address, whatever the file says", async () => {
    const { gcp, fetchFn } = adapter({ [COMPUTE]: {} });
    expect(await gcp.verify(credentials)).toEqual({ accountId: "my-project-id", accountLabel: "Project my-project-id" });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://oauth2.googleapis.com/token");
    const assertion = (init!.body as URLSearchParams).get("assertion")!;
    expect(decodeProtectedHeader(assertion)).toMatchObject({ alg: "RS256", kid: "kid1" });
    expect(decodeJwt(assertion)).toMatchObject({ iss: file.client_email, aud: "https://oauth2.googleapis.com/token" });
    expect(JSON.parse(gcp.env(credentials).GOOGLE_CREDENTIALS!)).toMatchObject({ private_key: privateKey, token_uri: "https://oauth2.googleapis.com/token" });
  });

  it.each([
    ["not JSON", `{ ${KEY_LINE}`],
    ["null", "null"],
    ["a user's sign-in", JSON.stringify({ ...file, type: "authorized_user" })],
    ["no project", JSON.stringify({ ...file, project_id: undefined })],
  ])("refuses a file that is %s, and mentions the organization's policy", async (_, serviceAccountJson) => {
    const { gcp, fetchFn } = adapter({});
    const { user } = await failure(gcp.verify({ target: "gcp", serviceAccountJson }), SECRETS);
    expect(user.hint).toContain("organization's policy");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses a damaged private key", async () => {
    const serviceAccountJson = JSON.stringify({ ...file, private_key: KEY_LINE });
    expect((await failure(adapter({}).gcp.verify({ target: "gcp", serviceAccountJson }), SECRETS)).user.title).toMatch(/damaged/);
  });

  it.each<[string, Record<string, Route>, RegExp]>([
    ["a deleted key", { "POST /token": { status: 400, body: { error: "invalid_grant", error_description: "Invalid JWT Signature." } } }, /did not accept/],
    ["a wrong clock", { "POST /token": { status: 400, body: { error_description: "Invalid JWT: Token must be a short-lived token" } } }, /clock/],
    ["a disabled API", { [COMPUTE]: refused("SERVICE_DISABLED") }, /Compute Engine API is turned off/],
    ["the older disabled answer", { [COMPUTE]: { status: 403, body: { error: { errors: [{ reason: "accessNotConfigured" }] } } } }, /Compute Engine API is turned off/],
    ["no billing", { [COMPUTE]: refused("BILLING_DISABLED") }, /billing/],
    ["no permission", { [COMPUTE]: refused("forbidden") }, /not allowed/],
    ["401", { [COMPUTE]: { status: 401 } }, /did not accept/],
    ["no project", {}, /could not find/],
    ["a server error", { [COMPUTE]: { status: 503 } }, /\(503\)/],
  ])("maps %s", async (_, routes, title) => {
    expect((await failure(adapter(routes).gcp.verify(credentials), SECRETS)).user.title).toMatch(title);
  });

  it("maps a network failure", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error(ACCESS));
    expect((await failure(createTargets({ fetchFn }).gcp.verify(credentials), SECRETS)).user.title).toMatch(/Could not reach/);
  });
});

describe("options", () => {
  const zone = (name: string, status = "UP") => ({ name, status });
  const zones = (url: URL): Route =>
    url.searchParams.get("pageToken") === "p2"
      ? { body: { items: [zone("europe-west1-b"), zone("us-central1-a"), zone("us-central1-ai1a")] } }
      : { body: { items: [zone("us-central1-f"), zone("us-east1-b", "DOWN")], nextPageToken: "p2" } };

  it("offers the ordinary zones that are up, and public DNS zones", async () => {
    const { gcp } = adapter({
      [`${COMPUTE}/zones`]: zones,
      [DNS]: { body: { managedZones: [{ name: "example-com", dnsName: "example.com.", visibility: "public" }, { name: "inner", dnsName: "corp.", visibility: "private" }] } },
    });
    const o = await gcp.options(credentials, undefined);
    expect(o.regions.map((r) => r.value)).toEqual(["europe-west1", "us-central1"]);
    expect(o.zones.map((z) => z.value)).toEqual(["us-central1-a", "us-central1-f"]);
    expect(o.defaults).toEqual({ region: "us-central1", zone: "us-central1-a", size: "e2-medium" });
    expect(o.dnsZones).toEqual([{ value: "example-com", label: "example.com", detail: "example-com" }]);
    expect(o.sizes.every((s) => s.memoryMb! >= 4096)).toBe(true);
    expect((await gcp.options(credentials, "europe-west1")).defaults.zone).toBe("europe-west1-b");
  });

  it("goes on without DNS zones when that API is off", async () => {
    const o = await adapter({ [`${COMPUTE}/zones`]: zones, [DNS]: refused("SERVICE_DISABLED") }).gcp.options(credentials, undefined);
    expect(o.dnsZones).toEqual([]);
    expect(o.notices).toHaveLength(1);
  });
});

describe("prepare", () => {
  const network = `${COMPUTE}/global/networks/default`;
  const ready = {
    [network]: { body: { autoCreateSubnetworks: true } },
    [`${COMPUTE}/zones/us-central1-a/machineTypes/e2-medium`]: {},
    [`${DNS}/example-com`]: { body: { name: "example-com", dnsName: "example.com." } },
    [`${DNS}/example-com/rrsets`]: { body: { rrsets: [] } },
  };
  const ctx = (dnsZone = "", over = {}) =>
    context("gcp", credentials, { settings: settings({ region: "us-central1", zone: "us-central1-a", size: "e2-medium", dnsZone }), ...over });

  it("passes on a clean project and changes nothing in it", async () => {
    const { gcp, fetchFn } = adapter(ready);
    expect(await gcp.prepare(ctx("example-com"))).toEqual({});
    expect(calls(fetchFn, "POST")).toEqual(["/token"]);
  });

  it.each<[string, Record<string, Route>, string, RegExp]>([
    ["no default network", { [network]: { status: 404 } }, "", /no network named "default"/],
    ["a custom-mode default network", { [network]: { body: { autoCreateSubnetworks: false } } }, "", /no automatic subnets/],
    ["a size the zone lacks", { [`${COMPUTE}/zones/us-central1-a/machineTypes/e2-medium`]: { status: 404 } }, "", /does not offer/],
    ["a server of that name", { [`${COMPUTE}/zones/us-central1-a/instances/draftmesh`]: {} }, "", /server named "draftmesh"/],
    ["a disk of that name", { [`${COMPUTE}/zones/us-central1-a/disks/draftmesh-data`]: {} }, "", /disk named/],
    ["an address of that name", { [`${COMPUTE}/regions/us-central1/addresses/draftmesh`]: {} }, "", /address named/],
    ["a firewall rule of that name", { [`${COMPUTE}/global/firewalls/draftmesh-web`]: {} }, "", /firewall rule named/],
    ["the name of the rule for a limited site", { [`${COMPUTE}/global/firewalls/draftmesh-deny-web`]: {} }, "", /firewall rule named/],
    ["the other firewall rule's name", { [`${COMPUTE}/global/firewalls/draftmesh-deny-ssh`]: {} }, "", /firewall rule named/],
    ["a zone for another domain", { [`${DNS}/example-com`]: { body: { dnsName: "example.org." } } }, "example-com", /cannot hold/],
    ["a deleted zone", { [`${DNS}/example-com`]: { status: 404 } }, "example-com", /no longer exists/],
    ["DNS turned off", { [`${DNS}/example-com`]: refused("SERVICE_DISABLED") }, "example-com", /Cloud DNS API is turned off/],
    ["an existing record", { [`${DNS}/example-com/rrsets`]: { body: { rrsets: [{ type: "CNAME" }] } } }, "example-com", /already a DNS record/],
  ])("stops at %s", async (_, routes, dnsZone, title) => {
    expect((await failure(adapter({ ...ready, ...routes }).gcp.prepare(ctx(dnsZone)), SECRETS)).user.title).toMatch(title);
  });

  it.each(RECORD_CASES)("an existing record, with %s", async (_, over, stops) => {
    const { gcp } = adapter({ ...ready, [`${DNS}/example-com/rrsets`]: { body: { rrsets: [{ type: "A" }] } } });
    const run = gcp.prepare(ctx("example-com", { ...over, ...inOwnZone(over, "example-com") }));
    if (stops) expect((await failure(run, SECRETS)).user.title).toContain("already a DNS record");
    else await expect(run).resolves.toEqual({});
  });

  it("does not trip over its own resources", async () => {
    const { gcp } = adapter({ ...ready, [`${COMPUTE}/zones/us-central1-a/instances/draftmesh`]: {} });
    await expect(gcp.prepare(ctx("", { hasResources: true }))).resolves.toEqual({});
  });
});

it("lists every form of the key for redaction", () => {
  const secrets = adapter({}).gcp.secretsOf(credentials);
  expect(secrets).toEqual(expect.arrayContaining([credentials.serviceAccountJson, privateKey, KEY_LINE, JSON.stringify(privateKey).slice(1, -1)]));
  expect(secrets.every((s) => s.length >= 16)).toBe(true);
});
