import {
  ChangeResourceRecordSetsCommand, ListHostedZonesCommand, ListResourceRecordSetsCommand, Route53Client, type Change, type ResourceRecordSet,
} from "@aws-sdk/client-route-53";
import type { DnsZone } from "../shared/contract";
import { DeployError, type AddressRecord, type DnsCall, type DnsProvider } from "../shared/internal";
import { fail, unreachable } from "../targets/common";
import { credentialsOf, isAddressType, refused, toZones, TTL } from "./common";

export type Route53Maker = (keys: { accessKeyId: string; secretAccessKey: string }) => Pick<Route53Client, "send">;

const realClient: Route53Maker = (credentials) => new Route53Client({
  region: "us-east-1", credentials, maxAttempts: 3, requestHandler: { connectionTimeout: 10_000, requestTimeout: 30_000 },
});

const REFUSED = new Set([
  "InvalidClientTokenId", "UnrecognizedClientException", "AuthFailure", "SignatureDoesNotMatch", "InvalidAccessKeyId",
  "IncompleteSignature", "MissingAuthenticationToken", "InvalidSignatureException", "ExpiredToken", "ExpiredTokenException",
]);

/** By name only: the SDK's own text can carry request data. */
function errorFor(error: unknown): DeployError {
  if (error instanceof DeployError) return error;
  const { name = "", $metadata } = (error ?? {}) as { name?: string; $metadata?: { httpStatusCode?: number } };
  if (REFUSED.has(name)) return refused("route53");
  if (name === "AccessDenied" || name === "AccessDeniedException") {
    return fail("AWS does not allow the app to change this domain.", "In IAM, attach the policy AmazonRoute53FullAccess to the user this access key belongs to, then try again.");
  }
  if (name === "NoSuchHostedZone") return fail("This domain is no longer in Route 53.", "Connect the account that manages the domain, or choose to add the record yourself.");
  if ($metadata?.httpStatusCode) return fail("AWS answered with an error.", "Wait a minute, then try again.", name || undefined);
  return unreachable("AWS");
}

/** One of several answers for the name, or made by a traffic policy, which would go on without it. */
const isRouted = (set: ResourceRecordSet): boolean => set.SetIdentifier !== undefined || set.TrafficPolicyInstanceId !== undefined;

/** For a zone in Route 53 while the server is elsewhere, or in another AWS account. */
export function route53Dns(makeClient: Route53Maker = realClient): DnsProvider {
  async function run<T>(call: DnsCall, work: (client: Pick<Route53Client, "send">, options: { abortSignal?: AbortSignal }) => Promise<T>): Promise<T> {
    const { accessKeyId, secretAccessKey } = credentialsOf(call, "route53");
    call.signal?.throwIfAborted();
    try {
      return await work(
        makeClient({ accessKeyId: accessKeyId.trim(), secretAccessKey: secretAccessKey.trim() }),
        call.signal ? { abortSignal: call.signal } : {},
      );
    } catch (error) {
      call.signal?.throwIfAborted();
      throw errorFor(error);
    }
  }

  const setsAt = (call: DnsCall, zone: DnsZone, domain: string): Promise<ResourceRecordSet[]> => run(call, async (client, options) => {
    const { ResourceRecordSets } = await client.send(
      // Sorted by name, then type; more than this many at one name are all routing rules.
      new ListResourceRecordSetsCommand({ HostedZoneId: zone.id, StartRecordName: domain, MaxItems: 100 }), options,
    );
    return (ResourceRecordSets ?? []).filter((r) => r.Name === `${domain}.` && isAddressType(r.Type));
  });

  const change = (call: DnsCall, zone: DnsZone, Action: Change["Action"], ResourceRecordSet: ResourceRecordSet): Promise<void> =>
    run(call, async (client, options) => {
      await client.send(new ChangeResourceRecordSetsCommand({ HostedZoneId: zone.id, ChangeBatch: { Changes: [{ Action, ResourceRecordSet }] } }), options);
    });
  const plain = (domain: string, ip: string): ResourceRecordSet => ({ Name: `${domain}.`, Type: "A", TTL, ResourceRecords: [{ Value: ip }] });

  return {
    zones: (call) => run(call, async (client, options) => {
      const found: { id: string; name: string }[] = [];
      let Marker: string | undefined;
      do {
        const page = await client.send(new ListHostedZonesCommand({ Marker }), options);
        for (const { Id, Name, Config } of page.HostedZones ?? []) {
          if (Id && Name && !Config?.PrivateZone) found.push({ id: Id.replace(/^\/hostedzone\//, ""), name: Name });
        }
        Marker = page.IsTruncated ? page.NextMarker : undefined;
      } while (Marker);
      return toZones(found);
    }),

    async find(call, zone, domain) {
      return (await setsAt(call, zone, domain)).flatMap((set): AddressRecord[] => {
        const type = set.Type as AddressRecord["type"];
        const id = set.SetIdentifier ?? type;
        const special = isRouted(set) ? { routed: true as const } : {};
        if (set.AliasTarget) return [{ id, type, value: (set.AliasTarget.DNSName ?? "").replace(/\.$/, ""), ...special }];
        return (set.ResourceRecords ?? []).map(({ Value = "" }) => ({ id, type, value: Value, ...special }));
      });
    },

    create: (call, zone, domain, ip) => change(call, zone, "CREATE", plain(domain, ip)),
    update: (call, zone, domain, _record, ip) => change(call, zone, "UPSERT", plain(domain, ip)),
    async remove(call, zone, domain, record) {
      // Route 53 deletes only what is described exactly, its TTL included.
      const set = (await setsAt(call, zone, domain)).find((s) => s.Type === "A" && !isRouted(s));
      if (set?.ResourceRecords?.length === 1 && set.ResourceRecords[0]?.Value === record.value) await change(call, zone, "DELETE", set);
    },
  };
}
