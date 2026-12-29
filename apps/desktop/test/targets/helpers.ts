import { inspect } from "node:util";
import { expect, vi } from "vitest";
import type { SettingsInput, TargetId } from "../../src/shared/contract";
import { DeployError, type DeploymentRecord, type KeyPair, type StoredCredentials, type TargetContext } from "../../src/shared/internal";

export const COMMIT = "c".repeat(40);

export const keyPair: KeyPair = {
  privateKey: "unused",
  publicKey: `ssh-ed25519 ${Buffer.from("fake public key blob").toString("base64")} draftmesh-deployer`,
  privateKeyPath: "/tmp/deployment/id_ed25519",
};

export function settings(over: Partial<SettingsInput> = {}): SettingsInput {
  return {
    domain: "docs.example.com", name: "draftmesh", region: "nyc3", zone: "", size: "s-2vcpu-4gb", diskGb: 20, dnsZone: "", dnsHost: null, onlyCloudflare: true,
    signIn: { kind: "builtin" }, image: { kind: "release" }, allowedNetworks: [], answers: {}, ...over,
  };
}

export function context(target: TargetId, credentials: StoredCredentials, over: Partial<DeploymentRecord> = {}): TargetContext {
  return {
    credentials,
    keyPair,
    record: {
      version: 1, id: "d1", product: "draftmesh", definition: null, target, createdAt: "2026-01-01T00:00:00.000Z", settings: settings(), accountLabel: null, accountId: null,
      releaseCommit: COMMIT, repository: "https://github.com/GordoLabs/draftmesh_oss", branch: "main", privateRepository: false, hasResources: false, applied: false, everApplied: false, deployedDns: null, attemptedDns: null, dnsRecords: [], dnsReplaces: null, dnsProxyAgreed: false,
      removing: false, installFailed: false, ready: false, sshCidr: "", webLimit: [], webSelf: "", webCheck: false,
      server: target === "server" ? { host: "203.0.113.9", port: 2222, user: "admin" } : null,
      hostKey: null, outputs: null, ...over,
    },
  };
}

/** A record some apply has finished for, with the address record as given ("" = the user's own). */
export const deployed = (dnsZone = "", domain = "docs.example.com"): Partial<DeploymentRecord> => ({
  hasResources: true, applied: true, everApplied: true, deployedDns: { domain, dnsZone }, outputs: { publicIp: "203.0.113.5", url: `https://${domain}` },
});

/** [case, what the record says, whether an address record that is there already must stop the plan]. */
export const RECORD_CASES: [string, Partial<DeploymentRecord>, boolean][] = [
  ["nothing deployed yet", {}, true],
  ["a first apply that stopped part-way", { hasResources: true, attemptedDns: [{ domain: "docs.example.com", dnsZone: "ZONE" }] }, false],
  ["the same, from before the attempt was kept", { hasResources: true }, false],
  ["another address after a first apply that stopped part-way", { hasResources: true, attemptedDns: [{ domain: "wiki.example.com", dnsZone: "ZONE" }] }, true],
  ["a new address whose apply stopped part-way",
    { ...deployed("ZONE", "old.example.com"), applied: false, attemptedDns: [{ domain: "docs.example.com", dnsZone: "ZONE" }] }, false],
  ["the automatic record turned on by an apply that stopped part-way",
    { ...deployed(""), applied: false, attemptedDns: [{ domain: "docs.example.com", dnsZone: "ZONE" }] }, false],
  ["the deployed address again, after an apply for another one stopped part-way",
    { ...deployed("ZONE"), applied: false, attemptedDns: [{ domain: "wiki.example.com", dnsZone: "ZONE" }] }, false],
  ["a third address, after an apply for a second one stopped part-way",
    { ...deployed("ZONE", "old.example.com"), applied: false, attemptedDns: [{ domain: "wiki.example.com", dnsZone: "ZONE" }] }, true],
  ["the first address again, after applies for two stopped part-way",
    { hasResources: true, attemptedDns: [{ domain: "docs.example.com", dnsZone: "ZONE" }, { domain: "wiki.example.com", dnsZone: "ZONE" }] }, false],
  ["the record this deployment made", deployed("ZONE"), false],
  ["the same, after a later apply failed", { ...deployed("ZONE"), applied: false }, false],
  ["a record the user made by hand before", deployed(""), true],
  ["another address than the deployed one", deployed("ZONE", "old.example.com"), true],
  ["another zone than the deployed one", deployed("OTHER"), true],
];

/** The DNS fields of a RECORD_CASES entry, with a provider's own zone value for "ZONE". */
export function inOwnZone({ deployedDns = null, attemptedDns = null }: Partial<DeploymentRecord>, zone: string): Pick<DeploymentRecord, "deployedDns" | "attemptedDns"> {
  const own = <T extends { dnsZone: string }>(dns: T): T => ({ ...dns, dnsZone: dns.dnsZone.replace("ZONE", zone) });
  return { deployedDns: deployedDns && own(deployedDns), attemptedDns: attemptedDns && attemptedDns.map(own) };
}

export type Route = { status?: number; body?: unknown };

/** A fetch that answers from `routes` (keyed "GET <path without query>") and 404s for the rest. */
export function fakeFetch(routes: Record<string, Route | ((url: URL) => Route)>) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const route = routes[`${init?.method ?? "GET"} ${url.pathname}`];
    const { status = 200, body = {} } = typeof route === "function" ? route(url) : (route ?? { status: 404 });
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  });
}

export function calls(fetchFn: ReturnType<typeof fakeFetch>, method: string): string[] {
  return fetchFn.mock.calls.filter(([, init]) => (init?.method ?? "GET") === method).map(([url]) => new URL(String(url)).pathname);
}

/** The DeployError `run` throws, checked to hold no secret and to name no command. */
export async function failure(run: Promise<unknown>, secrets: string[]): Promise<DeployError> {
  const error = await run.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(DeployError);
  const dump = inspect(error, { depth: null, showHidden: true });
  for (const secret of secrets) expect(dump).not.toContain(secret);
  const { title, hint } = (error as DeployError).user;
  expect(title).toMatch(/\.$/);
  expect(hint).not.toBe("");
  expect(`${title} ${hint}`).not.toMatch(/\b(command|terminal|CLI|aws sso|gcloud|doctl|terraform)\b/i);
  return error as DeployError;
}
