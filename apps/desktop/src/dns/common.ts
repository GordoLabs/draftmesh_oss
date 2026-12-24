// What the DNS providers share: errors and one authorized JSON request.
import { domainToASCII } from "node:url";
import { DNS_NAMES, type DnsCredentials, type DnsProviderId, type DnsZone } from "../shared/contract";
import { DeployError, type AddressRecord, type DnsCall } from "../shared/internal";
import { fail, unreachable } from "../targets/common";

/** Seconds a wrong answer may live on in other people's caches. Not every provider takes one this low. */
export const TTL = 300;

/** Extract would find nothing where one member stands for several providers. */
type With<P extends DnsProviderId, C = DnsCredentials> = C extends { provider: infer Q } ? (P extends Q ? C : never) : never;
export function credentialsOf<P extends DnsProviderId>(call: DnsCall, provider: P): With<P> {
  if (call.credentials.provider !== provider) throw new Error(`Expected ${provider} credentials`);
  return call.credentials as With<P>;
}

export function secretsOf(credentials: DnsCredentials): string[] {
  const { provider: _provider, ...values } = credentials;
  return Object.values(values).flatMap((v) => [v, v.trim()]);
}

/** The name inside its zone, as most APIs want it: "docs" for docs.example.com, "@" for the zone itself. */
export const relativeName = (domain: string, zone: DnsZone): string =>
  domain === zone.name ? "@" : domain.slice(0, -(zone.name.length + 1));

/** A provider that ignored the name in our question would otherwise offer us other people's records. Names come back in several forms. */
export const isAt = (name: unknown, domain: string, zone: DnsZone): boolean => {
  const given = String(name ?? "").toLowerCase().replace(/\.$/, "");
  return given === domain || (domain === zone.name ? given === "" || given === "@" : given === relativeName(domain, zone));
};

export const toZones = (items: { id: string; name: string }[]): DnsZone[] =>
  items
    // Settings hold names in ASCII; a dashboard may give back the letters.
    .map(({ id, name }) => ({ id, name: domainToASCII(name.replace(/\.$/, "")).toLowerCase() }))
    .filter(({ name }) => name !== "")
    .sort((a, b) => a.name.localeCompare(b.name));

const TYPES: readonly string[] = ["A", "AAAA", "CNAME"];
export const isAddressType = (type: unknown): type is AddressRecord["type"] => TYPES.includes(type as string);

export const refused = (provider: DnsProviderId): DeployError =>
  fail(`${DNS_NAMES[provider]} did not accept these sign-in details.`, "Check that you copied all of it and that it has not expired, or create a new one and connect again.");

export interface Api {
  provider: DnsProviderId;
  base: string;
  /** Their values are secret. */
  headers: Record<string, string>;
  /** What to do when the provider knows us but says no. */
  denied: string;
  /** The error text in a refused reply. */
  message(body: any): unknown;
  /** For a provider that does not say 401 and 403 when it means that. */
  meaning?(status: number, body: any): "refused" | "denied" | null;
}

/** Sends JSON and returns the body of a 2xx reply. Secrets go in headers only, and only to `api.base`. */
export type SendJson = (path: string, method?: string, body?: unknown) => Promise<any>;

export function createClient(fetchFn: typeof fetch, api: Api, signal: AbortSignal | undefined): SendJson {
  return async (path, method = "GET", body) => {
    // A character no header can carry would otherwise look like a network failure.
    if (Object.values(api.headers).some((v) => !/^[\x20-\x7e]+$/.test(v))) throw refused(api.provider);
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(30_000);
    let status: number;
    let text: string;
    try {
      const res = await fetchFn(api.base + path, {
        method,
        headers: { ...api.headers, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      status = res.status;
      text = await res.text();
    } catch {
      signal?.throwIfAborted();
      // The original error is dropped on purpose: it can quote a request header.
      throw unreachable(DNS_NAMES[api.provider]);
    }
    let reply: unknown = null;
    try {
      reply = JSON.parse(text);
    } catch {
      // A 204, or an error page.
    }
    if (status >= 200 && status < 300) return reply;
    throw errorFor(api, status, reply);
  };
}

export function errorFor(api: Api, status: number, body: unknown): DeployError {
  const name = DNS_NAMES[api.provider];
  const meaning = api.meaning?.(status, body) ?? (status === 401 ? "refused" : status === 403 ? "denied" : null);
  if (meaning === "refused") return refused(api.provider);
  if (meaning === "denied") return fail(`${name} does not allow the app to change this domain.`, api.denied);
  if (status === 429) return fail(`${name} is receiving too many requests from this account.`, "Wait a few minutes, then try again.");
  const message = api.message(body);
  let detail = typeof message === "string" ? message : "";
  // A reply can quote what was sent.
  for (const value of Object.values(api.headers)) detail = detail.replaceAll(value.replace(/^Bearer /, ""), "[hidden]");
  return fail(`${name} answered with an error (${status}).`, "Wait a minute, then try again.", detail.slice(0, 300));
}

export const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token.trim()}` });
