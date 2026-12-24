import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoredCredentials } from "../../src/shared/internal";
import { createTargets, type AwsClients } from "../../src/targets/index";
import { profileCredentials } from "../../src/targets/aws";
import { context, failure, RECORD_CASES, settings } from "./helpers";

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
    expect(await adapter.verify(keys)).toEqual({ accountId: "123456789012", accountLabel: "Account 123456789012 (user/pat)" });
  });

  it("gives every sign-in to one account the same id, and refuses an answer without one", async () => {
    const as = (Arn: string) => fakeAws({ GetCallerIdentity: { Account: "123456789012", Arn } }).adapter.verify(keys);
    const one = await as("arn:aws:sts::123456789012:assumed-role/Admin/session-1");
    const other = await as("arn:aws:sts::123456789012:assumed-role/Admin/session-2");
    expect(one.accountId).toBe(other.accountId);
    expect(one.accountLabel).not.toBe(other.accountLabel);
    await failure(fakeAws({ GetCallerIdentity: {} }).adapter.verify(keys), []);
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
  });

  it.each(RECORD_CASES)("an existing record, with %s", async (_, over, refused) => {
    const { adapter } = fakeAws({ ...ready, ListResourceRecordSets: { ResourceRecordSets: [{ Name: "docs.example.com.", Type: "A" }] } });
    const deployedDns = over.deployedDns && { ...over.deployedDns, dnsZone: over.deployedDns.dnsZone.replace("ZONE", "Z1") };
    const run = adapter.prepare(ctx("Z1", { ...over, deployedDns: deployedDns ?? null }));
    if (refused) expect((await failure(run, [SECRET])).user.hint).toMatch(/^Delete that record .* turn off/);
    else await expect(run).resolves.toEqual({});
  });
});

describe("a saved sign-in", () => {
  let folder = "";
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(folder, { recursive: true, force: true });
  });
  /** ~/.aws in a temporary home folder, and the files the user's environment names instead. */
  async function files(home: { credentials?: string; config?: string }, elsewhere: { credentials?: string; config?: string }) {
    folder = await mkdtemp(join(tmpdir(), "dm-aws-"));
    await mkdir(join(folder, ".aws"));
    await writeFile(join(folder, ".aws/credentials"), home.credentials ?? "");
    await writeFile(join(folder, ".aws/config"), home.config ?? "");
    await writeFile(join(folder, "credentials"), elsewhere.credentials ?? "");
    await writeFile(join(folder, "config"), elsewhere.config ?? "");
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, folder);
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(folder, "credentials"));
    vi.stubEnv("AWS_CONFIG_FILE", join(folder, "config"));
  }
  const entry = (id: string) => `[work]\naws_access_key_id = ${id}\n${["aws", "secret", "access", "key"].join("_")} = ${SECRET}\n`;

  it("comes from ~/.aws, as Terraform's does, whatever the environment names", async () => {
    await files({ credentials: entry("home-id") }, { credentials: entry("elsewhere-id") });
    expect(await profileCredentials("work", "us-east-1")()).toMatchObject({ accessKeyId: "home-id" });
    // The file changes while the app is open.
    await writeFile(join(folder, ".aws/credentials"), entry("new-id"));
    expect(await profileCredentials("work", "us-east-1")()).toMatchObject({ accessKeyId: "new-id" });
  });

  it("also when it uses single sign-on", async () => {
    const sso = "sso_session = s\nsso_account_id = 123456789012\nsso_role_name = r\n[sso-session s]\nsso_start_url = https://sso.example.com\nsso_region = us-east-1\n";
    await files({ config: `[profile work]\n${sso}` }, {});
    // The profile and its session are found; only the sign-in itself has not happened in this folder.
    await expect(profileCredentials("work", "us-east-1")()).rejects.toThrow(/token associated with profile=work was not found/);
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
