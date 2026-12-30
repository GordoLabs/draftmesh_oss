// Sign-in details that several deployments use, over the real store.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Credentials, DnsCredentials } from "../../src/shared/contract";
import { DeployError, type DeploymentRecord, type SecretBox } from "../../src/shared/internal";
import { createStore } from "../../src/engine/store";
import { DNS_TOKEN, input, record, setup, ZONE } from "./fakes";

let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "saved-keys-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const box: SecretBox = {
  available: () => true,
  encrypt: (plain) => Buffer.from(Buffer.from(plain).map((byte) => byte ^ 0x5a)),
  decrypt: (sealed) => Buffer.from(Uint8Array.from(sealed, (byte) => byte ^ 0x5a)).toString("utf8"),
};
const make = () => {
  const [templatesDir, locksDir] = [join(root, "templates"), join(root, "locks")];
  for (const dir of [join(templatesDir, "digitalocean"), join(templatesDir, "aws"), locksDir]) mkdirSync(dir, { recursive: true });
  return createStore({ root: join(root, "deployments"), templatesDir, locksDir, box });
};
const cloud = (token: string) => ({ target: "digitalocean", token }) satisfies Credentials;
const dns = (token: string) => ({ provider: "cloudflare", token }) satisfies DnsCredentials;
const [OLD, NEW] = ["old-fake-token", "new-fake-token"];
const NOTHING = { hasResources: false, applied: false, everApplied: false, deployedDns: null, ready: false, outputs: null, sshCidr: "" };
const at = (id: string, over: Partial<DeploymentRecord> = {}) => record({ id, settings: input({ domain: `${id}.example.com` }), ...over });
const fresh = (id: string) => at(id, { ...NOTHING, accountId: null, accountLabel: null });

/** Records as they are on the disk when the app starts. */
async function start(records: DeploymentRecord[], keys: Record<string, string> = {}) {
  const store = make();
  for (const r of records) await store.save(r);
  for (const [id, token] of Object.entries(keys)) await store.setCredentials(id, cloud(token), true);
  const again = make();
  const s = setup([], { store: again });
  await s.manager.list();
  return { ...s, store: again };
}
const tokenOf = async (store: ReturnType<typeof make>, id: string) => ((await store.secrets(id)).credentials as { token?: string } | undefined)?.token;

describe("a key another deployment has", () => {
  it("is offered once with everyone who uses it, and never shown", async () => {
    const { manager } = await start([at("a"), at("b"), at("c"), fresh("d")], { a: OLD, b: OLD, c: NEW });
    const keys = await manager.savedKeys("d");
    expect(keys.sharedWith).toEqual([]);
    expect(keys.offers.map((o) => [o.account, [...o.usedBy].sort()])).toEqual(expect.arrayContaining([["Acme", ["a.example.com", "b.example.com"]], ["Acme", ["c.example.com"]]]));
    expect(keys.offers).toHaveLength(2);
    expect(JSON.stringify(keys)).not.toMatch(/fake-token/);
    expect((await manager.savedKeys("a")).sharedWith).toEqual(["b.example.com"]);
    expect(await manager.savedKeys("gone")).toEqual({ offers: [], sharedWith: [] });
  });

  it("connects a new deployment, is checked first, and is still there after a restart", async () => {
    const s = await start([at("a"), fresh("b")], { a: OLD });
    expect(await s.manager.connectSaved("b", "a")).toEqual({ ok: true, value: { kind: "connected", accountLabel: "Acme" } });
    expect(await s.view("b")).toMatchObject({ credentials: "remembered", accountLabel: "Acme" });
    expect(await tokenOf(make(), "b")).toBe(OLD);

    s.deps.targets.digitalocean.verify = async () => { throw new DeployError({ title: "Not accepted.", hint: "Try again.", detail: `Bearer ${OLD}` }); };
    expect(await s.manager.connectSaved("b", "a")).toMatchObject({ ok: false, error: { detail: "Bearer [hidden]" } });
  });

  it("stays for this session only when it was not to be remembered", async () => {
    const s = await start([at("a"), fresh("b")]);
    await s.manager.connect("a", cloud(OLD), false);
    expect((await s.manager.connectSaved("b", "a")).ok).toBe(true);
    expect((await s.view("b")).credentials).toBe("session");
    expect(await tokenOf(make(), "b")).toBeUndefined();
  });

  it("is not offered where it can't work: another cloud, or another account than the server's", async () => {
    const { manager } = await start([at("a"), at("b", { accountId: "id-other", accountLabel: "Other" }), at("c", { target: "aws", ...NOTHING })], { a: OLD, b: NEW });
    expect((await manager.savedKeys("a")).offers).toEqual([]);
    expect((await manager.savedKeys("c")).offers).toEqual([]);
    expect((await manager.connectSaved("c", "a")).ok).toBe(false);
    expect((await manager.connectSaved("a", "gone")).ok).toBe(false);
  });

  it("outlives the deployment it came from", async () => {
    const s = await start([at("a", NOTHING), fresh("b")], { a: OLD });
    await s.manager.connectSaved("b", "a");
    expect((await s.manager.forget("a")).ok).toBe(true);
    expect(await tokenOf(s.store, "b")).toBe(OLD);
  });
});

describe("replacing a key", () => {
  it("reaches everyone who had it, and nobody else", async () => {
    const s = await start([at("a"), at("b"), at("c")], { a: OLD, b: OLD, c: "third-fake-token" });
    expect((await s.manager.connect("a", cloud(NEW), false, true)).ok).toBe(true);
    // Remembering is each deployment's own choice.
    expect(await Promise.all(["a", "b", "c"].map((id) => s.store.secretsKind(id)))).toEqual(["session", "remembered", "remembered"]);
    expect(await Promise.all(["a", "b", "c"].map((id) => tokenOf(s.store, id)))).toEqual([NEW, NEW, "third-fake-token"]);
    expect((await s.manager.savedKeys("a")).sharedWith).toEqual(["b.example.com"]);
  });

  it("leaves the others alone when it should, or when the key is refused", async () => {
    const s = await start([at("a"), at("b")], { a: OLD, b: OLD });
    const { verify } = s.deps.targets.digitalocean;
    s.deps.targets.digitalocean.verify = async () => { throw new DeployError({ title: "Not accepted.", hint: "Try again." }); };
    expect((await s.manager.connect("a", cloud(NEW), true, true)).ok).toBe(false);
    expect([await tokenOf(s.store, "a"), await tokenOf(s.store, "b")]).toEqual([OLD, OLD]);
    s.deps.targets.digitalocean.verify = verify;
    await s.manager.connect("a", cloud(NEW), true);
    expect([await tokenOf(s.store, "a"), await tokenOf(s.store, "b")]).toEqual([NEW, OLD]);
  });

  it("does not give a server a key of another account", async () => {
    const s = await start([fresh("a"), at("b")], { a: OLD, b: OLD });
    s.state.account = { accountId: "id-other", accountLabel: "Other" };
    expect((await s.manager.connect("a", cloud(NEW), true, true)).ok).toBe(true);
    expect([await tokenOf(s.store, "a"), await tokenOf(s.store, "b")]).toEqual([NEW, OLD]);
  });
});

describe("a DNS key", () => {
  const tokens = async (store: ReturnType<typeof make>, ...ids: string[]) =>
    Promise.all(ids.map(async (id) => ((await store.secrets(id)).dns?.cloudflare as { token: string } | undefined)?.token));
  const withDns = (id: string, zone = ZONE.zone) => at(id, { settings: input({ domain: `${id}.example.com`, dnsHost: { ...ZONE, zone } }) });

  it("is offered for its own provider, and used again", async () => {
    const s = await start([withDns("a"), fresh("b")]);
    await s.manager.connectDns("a", dns(DNS_TOKEN), true);
    expect(await s.manager.savedKeys("b", "cloudflare")).toEqual({ offers: [{ from: "a", account: null, usedBy: ["a.example.com"] }], sharedWith: [] });
    expect((await s.manager.savedKeys("b", "hetzner")).offers).toEqual([]);
    expect(await s.manager.connectDnsSaved("b", "cloudflare", "a")).toEqual({ ok: true, value: [ZONE.zone] });
    expect((await s.view("b")).dnsConnected).toEqual(["cloudflare"]);
    expect(await tokens(make(), "b")).toEqual([DNS_TOKEN]);
    expect((await s.manager.connectDnsSaved("b", "hetzner", "a")).ok).toBe(false);
  });

  it("is replaced for everyone whose domain the new one reaches", async () => {
    const s = await start([withDns("a"), withDns("b"), withDns("c", { id: "z2", name: "example.org" })]);
    for (const id of ["a", "b", "c"]) await s.manager.connectDns(id, dns(DNS_TOKEN), true);
    await s.manager.connectDns("a", dns(NEW), true, true);
    expect(await tokens(make(), "a", "b", "c")).toEqual([NEW, NEW, DNS_TOKEN]);
  });
});

it("writes no key down readable", async () => {
  const s = await start([at("a"), fresh("b")], { a: OLD });
  await s.manager.connectSaved("b", "a");
  for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) expect(readFileSync(join(file.parentPath, file.name), "utf8")).not.toContain(OLD);
  }
});
