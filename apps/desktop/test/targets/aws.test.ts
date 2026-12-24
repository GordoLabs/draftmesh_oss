import { describe, expect, it, vi } from "vitest";
import type { StoredCredentials } from "../../src/shared/internal";
import { createTargets, type AwsClients } from "../../src/targets/index";
import { context, failure, settings } from "./helpers";

const ID = ["AK", "IA", "FAKEFAKEFAKEFAKE"].join("");
const SECRET = "not-a-real-secret-key";
const keys: StoredCredentials = { target: "aws", kind: "keys", accessKeyId: ` ${ID}`, secretAccessKey: `${SECRET}\n` };
const profile: StoredCredentials = { target: "aws", kind: "profile", profile: "work" };

type Input = Record<string, unknown>;
/** Clients that answer by command name; an Error value is thrown. */
function fakeAws(answers: Record<string, unknown | ((input: Input) => unknown)>) {
  const regions: string[] = [];
  const send = vi.fn(async (command: { constructor: { name: string }; input: Input }) => {
    const name = command.constructor.name.replace(/Command$/, "");
    const answer = answers[name];
    const value: unknown = typeof answer === "function" ? (answer as (i: Input) => unknown)(command.input) : answer;
    if (value instanceof Error) throw value;
    if (value === undefined) throw awsError("AccessDenied", 403);
    return value;
  });
  const client = { send } as never;
  const clients: AwsClients = {
    ec2: (_, region) => {
      regions.push(region);
      return client;
    },
    route53: () => client,
    sts: () => client,
  };
  return { adapter: createTargets({ awsClients: clients }).aws, send, regions };
}

function awsError(name: string, status?: number): Error {
  return Object.assign(new Error(`${name}: To refresh this session run aws sso login; ${ID} ${SECRET}`), {
    name,
    ...(status ? { $metadata: { httpStatusCode: status } } : {}),
  });
}

describe("verify", () => {
  it("labels the account with the end of the ARN", async () => {
    const { adapter } = fakeAws({ GetCallerIdentity: { Account: "123456789012", Arn: "arn:aws:iam::123456789012:user/pat" } });
    expect(await adapter.verify(keys)).toEqual({ accountLabel: "Account 123456789012 (user/pat)" });
  });

  it.each<[string, number | undefined, StoredCredentials, RegExp]>([
    ["InvalidClientTokenId", 403, keys, /did not accept this access key/],
    ["SignatureDoesNotMatch", 403, keys, /did not accept this access key/],
    ["ExpiredToken", 403, keys, /have expired/],
    ["AccessDenied", 403, keys, /not allowed/],
    ["InternalFailure", 500, keys, /answered with an error/],
    ["TimeoutError", undefined, keys, /Could not reach AWS/],
    ["CredentialsProviderError", undefined, profile, /"work" is not working/],
    ["TokenProviderError", undefined, profile, /"work" is not working/],
    ["ExpiredToken", 403, profile, /"work" is not working/],
  ])("maps %s (%s)", async (name, status, credentials, title) => {
    const { adapter } = fakeAws({ GetCallerIdentity: awsError(name, status) });
    const { user } = await failure(adapter.verify(credentials), [ID, SECRET, "sso login"]);
    expect(user.title).toMatch(title);
    if (credentials === profile) expect(user.hint).toContain("access key instead");
  });
});

describe("options", () => {
  const Regions = [
    { RegionName: "us-west-2", OptInStatus: "opt-in-not-required" },
    { RegionName: "us-east-1", OptInStatus: "opt-in-not-required" },
    { RegionName: "eu-south-1", OptInStatus: "opted-in" },
    { RegionName: "af-south-1", OptInStatus: "not-opted-in" },
  ];

  it("offers the enabled regions and the public zones of every page", async () => {
    const { adapter } = fakeAws({
      DescribeRegions: { Regions },
      ListHostedZones: ({ Marker }: Input) =>
        Marker === undefined
          ? { HostedZones: [{ Id: "/hostedzone/Z2", Name: "example.org." }, { Id: "/hostedzone/ZP", Name: "corp.example.com.", Config: { PrivateZone: true } }], IsTruncated: true, NextMarker: "m" }
          : { HostedZones: [{ Id: "/hostedzone/Z1", Name: "example.com." }], IsTruncated: false },
    });
    const o = await adapter.options(keys, "us-west-2");
    expect(o.regions.map((r) => r.value)).toEqual(["eu-south-1", "us-east-1", "us-west-2"]);
    expect(o.dnsZones).toEqual([
      { value: "Z1", label: "example.com", detail: "Z1" },
      { value: "Z2", label: "example.org", detail: "Z2" },
    ]);
    expect(o.defaults).toEqual({ region: "us-west-2", zone: "", size: "t3.medium" });
    expect(o.sizes.every((s) => s.memoryMb! >= 4096)).toBe(true);
    expect((await adapter.options(keys, undefined)).defaults.region).toBe("us-east-1");
  });

  it("turns a refused zone listing into a notice", async () => {
    const o = await fakeAws({ DescribeRegions: { Regions } }).adapter.options(keys, undefined);
    expect(o.dnsZones).toEqual([]);
    expect(o.notices).toHaveLength(1);
  });
});

describe("prepare", () => {
  const ready = {
    DescribeAvailabilityZones: { AvailabilityZones: [{ ZoneName: "us-west-2b" }, { ZoneName: "us-west-2a" }] },
    DescribeInstanceTypeOfferings: { InstanceTypeOfferings: [{ InstanceType: "t3.medium" }] },
    GetHostedZone: { HostedZone: { Name: "example.com." } },
    ListResourceRecordSets: { ResourceRecordSets: [{ Name: "docs.example.com.", Type: "TXT" }, { Name: "www.example.com.", Type: "A" }] },
  };
  const ctx = (dnsZone = "", over = {}) =>
    context("aws", keys, { settings: settings({ region: "us-west-2", size: "t3.medium", dnsZone }), ...over });

  it("asks about the zone the configuration will use, in the chosen region", async () => {
    const { adapter, send, regions } = fakeAws(ready);
    expect(await adapter.prepare(ctx())).toEqual({});
    expect(regions).toEqual(["us-west-2"]);
    expect(JSON.stringify(send.mock.calls[1]![0].input)).toContain('"us-west-2a"');
  });

  it("refuses a size that zone does not have", async () => {
    const { adapter } = fakeAws({ ...ready, DescribeInstanceTypeOfferings: { InstanceTypeOfferings: [] } });
    expect((await failure(adapter.prepare(ctx()), [SECRET])).user.title).toContain("t3.medium");
  });

  it("checks the hosted zone holds the domain and has no such record yet", async () => {
    await expect(fakeAws(ready).adapter.prepare(ctx("Z1"))).resolves.toEqual({});
    const other = fakeAws({ ...ready, GetHostedZone: { HostedZone: { Name: "example.org." } } });
    expect((await failure(other.adapter.prepare(ctx("Z1")), [SECRET])).user.title).toContain("example.org cannot hold");
    const gone = fakeAws({ ...ready, GetHostedZone: awsError("NoSuchHostedZone", 404) });
    expect((await failure(gone.adapter.prepare(ctx("Z1")), [SECRET])).user.title).toContain("no longer exists");
    const taken = fakeAws({ ...ready, ListResourceRecordSets: { ResourceRecordSets: [{ Name: "docs.example.com.", Type: "A" }] } });
    expect((await failure(taken.adapter.prepare(ctx("Z1")), [SECRET])).user.title).toContain("already a DNS record");
    await expect(taken.adapter.prepare(ctx("Z1", { applied: true }))).resolves.toEqual({});
  });
});

it("passes keys or the profile to Terraform, and lists the keys for redaction", () => {
  const { adapter } = fakeAws({});
  expect(adapter.env(keys)).toEqual({ AWS_ACCESS_KEY_ID: ID, AWS_SECRET_ACCESS_KEY: SECRET });
  expect(adapter.env({ ...keys, sessionToken: "st" } as StoredCredentials)).toMatchObject({ AWS_SESSION_TOKEN: "st" });
  expect(adapter.env(profile)).toEqual({ AWS_PROFILE: "work", AWS_SDK_LOAD_CONFIG: "1" });
  expect(adapter.secretsOf(keys)).toContain(SECRET);
  expect(adapter.secretsOf(profile)).toEqual([]);
});
