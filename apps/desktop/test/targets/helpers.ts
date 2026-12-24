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
    domain: "docs.example.com", name: "draftmesh", region: "nyc3", zone: "", size: "s-2vcpu-4gb", diskGb: 20, dnsZone: "",
    signIn: { kind: "builtin" }, image: { kind: "release" }, ...over,
  };
}

export function context(target: TargetId, credentials: StoredCredentials, over: Partial<DeploymentRecord> = {}): TargetContext {
  return {
    credentials,
    keyPair,
    record: {
      version: 1, id: "d1", target, createdAt: "2026-01-01T00:00:00.000Z", settings: settings(), accountLabel: null,
      releaseCommit: COMMIT, hasResources: false, applied: false, ready: false, sshCidr: "",
      server: target === "server" ? { host: "203.0.113.9", port: 2222, user: "admin" } : null,
      hostKey: null, outputs: null, ...over,
    },
  };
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
