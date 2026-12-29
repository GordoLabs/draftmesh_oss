import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStore } from "../../src/engine/store";
import { DeployError, type DeploymentRecord, type SecretBox } from "../../src/shared/internal";

const unix = process.platform !== "win32";
const TOKEN = ["not", "a", "real", "token"].join("-");
const CREDENTIALS = { target: "digitalocean", token: TOKEN } as const;

let dir: string;
let canSeal: boolean;
const box: SecretBox = {
  available: () => canSeal,
  encrypt: (plain) => Buffer.from(plain, "utf8").map((b) => b ^ 0x5a) as Buffer,
  decrypt: (sealed) => Buffer.from(sealed.map((b) => b ^ 0x5a)).toString("utf8"),
};

const make = () => createStore({ root: join(dir, "deployments"), templatesDir: join(dir, "app"), locksDir: join(dir, "locks"), box });

function record(id: string, extra: Partial<DeploymentRecord> = {}): DeploymentRecord {
  return {
    version: 1, id, product: "draftmesh", definition: null, target: "digitalocean", createdAt: "2026-01-01T00:00:00.000Z", accountLabel: null, accountId: null,
    settings: {
      domain: "docs.example.com", name: "draftmesh", region: "nyc3", zone: "", size: "s", diskGb: 20, dnsZone: "", dnsHost: null, onlyCloudflare: true,
      signIn: { kind: "builtin" }, image: { kind: "release" }, allowedNetworks: [], answers: {},
    },
    releaseCommit: "0".repeat(40), repository: "https://github.com/GordoLabs/draftmesh_oss", branch: "main", privateRepository: false, hasResources: false, applied: false, everApplied: false, deployedDns: null, attemptedDns: null, dnsRecords: [], dnsReplaces: null, dnsProxyAgreed: false,
    removing: false, installFailed: false, ready: false, sshCidr: "", webLimit: [], webSelf: "", webCheck: false, server: null, hostKey: null, outputs: null,
    ...extra,
  };
}

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode: 0o444 });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dm-store-"));
  canSeal = true;
  write(join(dir, "app", "digitalocean", "main.tf"), "v1");
  write(join(dir, "app", "modules", "bootstrap", "files", "bootstrap.sh"), "script");
  write(join(dir, "locks", "digitalocean.terraform.lock.hcl"), "lock");
  write(join(dir, "locks", "aws.terraform.lock.hcl"), "other lock");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("records", () => {
  it("round trips, lists oldest first and removes", async () => {
    const store = make();
    expect(await store.list()).toEqual([]);
    expect(await store.get("one")).toBeNull();
    const newer = record("a-newer", { createdAt: "2026-02-01T00:00:00.000Z" });
    await store.save(newer);
    await store.save(record("one"));
    await store.save(record("one", { hasResources: true }));
    expect(await make().list()).toEqual([record("one", { hasResources: true }), newer]);
    expect(readdirSync(store.folder("one")).sort()).toEqual(["record.json", "state", "templates"]);
    if (unix) expect(statSync(store.folder("one")).mode & 0o777).toBe(0o700);
    await store.remove("one");
    expect(existsSync(store.folder("one"))).toBe(false);
    expect((await store.list()).map((r) => r.id)).toEqual(["a-newer"]);
  });

  it.each([true, false])("fills in what a record from an earlier version lacks (applied: %s)", async (applied) => {
    const store = make();
    const { accountId: _a, everApplied: _b, deployedDns: _c, removing: _d, installFailed: _e, attemptedDns: _f, dnsRecords: _g, dnsReplaces: _h, dnsProxyAgreed: _i, webLimit: _j, webSelf: _k, webCheck: _l, definition: _m, ...old } = record("one", { hasResources: true, applied });
    write(join(store.folder("one"), "record.json"), JSON.stringify({ ...old, settings: { ...old.settings, answers: undefined, dnsHost: undefined, onlyCloudflare: undefined } }));
    const filled = record("one", { hasResources: true, applied, everApplied: applied, settings: { ...old.settings, onlyCloudflare: false } });
    expect(await store.get("one")).toEqual(filled);
    expect(await store.list()).toEqual([filled]);
  });

  it("knows from the frozen copy, and not from the app's own, whether the site can be limited", async () => {
    const store = make();
    expect(await store.canLimitWeb("one")).toBe(false);
    await store.save(record("one"));
    write(join(dir, "app", "digitalocean", "variables.tf"), 'variable "web_allowed_cidrs" {\n}\n');
    expect(await store.canLimitWeb("one")).toBe(false);
    await store.refreshTemplates("one");
    expect(await store.canLimitWeb("one")).toBe(true);
  });

  it("skips folders it cannot read", async () => {
    const store = make();
    await store.save(record("good"));
    write(join(dir, "deployments", "broken", "record.json"), "{");
    write(join(dir, "deployments", "null", "record.json"), "null");
    write(join(dir, "deployments", "copied", "record.json"), JSON.stringify(record("good")));
    mkdirSync(join(dir, "deployments", "empty"));
    writeFileSync(join(dir, "deployments", "file"), "");
    expect((await store.list()).map((r) => r.id)).toEqual(["good"]);
  });

  it.each(["", "..", "../x", "a/b", "a\\b", "A", ".hidden", "-x"])("refuses the id %j", async (id) => {
    const store = make();
    expect(() => store.folder(id)).toThrow();
    await expect(store.get(id)).rejects.toThrow();
    await expect(store.save(record(id))).rejects.toThrow();
    await expect(store.remove(id)).rejects.toThrow();
    await expect(store.setCredentials(id, CREDENTIALS, false)).rejects.toThrow();
  });
});

describe("templates", () => {
  it("freezes a clean copy with the lock file", async () => {
    for (const name of [
      ".terraform.lock.hcl", ".terraform/x", "terraform.tfstate", "terraform.tfstate.backup", "terraform.tfvars", "backend_override.tf", "x.auto.tfvars.json",
    ]) write(join(dir, "app", "digitalocean", name), "personal");
    const store = make();
    await store.save(record("one"));
    const templates = join(store.folder("one"), "templates");
    expect(readdirSync(join(templates, "digitalocean")).sort()).toEqual([".terraform.lock.hcl", "main.tf"]);
    expect(readFileSync(join(templates, "digitalocean", ".terraform.lock.hcl"), "utf8")).toBe("lock");
    expect(readFileSync(join(templates, "modules", "bootstrap", "files", "bootstrap.sh"), "utf8")).toBe("script");

    rmSync(join(dir, "app", "digitalocean", "main.tf"));
    write(join(dir, "app", "digitalocean", "main.tf"), "v2");
    await store.save(record("one", { applied: true }));
    expect(readFileSync(join(templates, "digitalocean", "main.tf"), "utf8")).toBe("v1");

    write(join(store.folder("one"), "state", "terraform.tfstate"), "state");
    write(join(store.folder("one"), "plan.bin"), "plan");
    write(join(templates, "digitalocean", "old.tf"), "gone in v2");
    await store.refreshTemplates("one");
    expect(readFileSync(join(templates, "digitalocean", "main.tf"), "utf8")).toBe("v2");
    expect(existsSync(join(templates, "digitalocean", "old.tf"))).toBe(false);
    expect(readFileSync(join(store.folder("one"), "state", "terraform.tfstate"), "utf8")).toBe("state");
    expect(readdirSync(store.folder("one")).sort()).toEqual(["record.json", "state", "templates"]);
  });

  it("brings the old copy back when a release was not deployed, also after a restart, and drops it when it was", async () => {
    const [old, next] = ["a".repeat(40), "b".repeat(40)];
    const store = make();
    const live = record("one", { hasResources: true, applied: true, releaseCommit: old });
    await store.save(live);
    const main = join(store.folder("one"), "templates", "digitalocean", "main.tf");
    const lock = join(store.folder("one"), "templates", "digitalocean", ".terraform.lock.hcl");
    const clean = () => expect(readdirSync(store.folder("one")).sort()).toEqual(["record.json", "state", "templates"]);
    rmSync(join(dir, "app", "digitalocean", "main.tf"));
    write(join(dir, "app", "digitalocean", "main.tf"), "v2");
    rmSync(join(dir, "locks", "digitalocean.terraform.lock.hcl"));
    write(join(dir, "locks", "digitalocean.terraform.lock.hcl"), "lock v2");

    await store.settleTemplates("one");
    expect(readFileSync(main, "utf8")).toBe("v1");
    // Twice: the second must not take the new copy for the old one.
    await store.refreshTemplates("one");
    await store.refreshTemplates("one");
    expect(readFileSync(main, "utf8")).toBe("v2");
    write(join(store.folder("one"), "plan.bin"), "plan");
    await make().settleTemplates("one");
    expect(readFileSync(main, "utf8")).toBe("v1");
    expect(readFileSync(lock, "utf8")).toBe("lock");
    clean();

    await store.refreshTemplates("one");
    await store.save({ ...live, releaseCommit: next });
    await store.settleTemplates("one");
    expect(readFileSync(main, "utf8")).toBe("v2");
    clean();
  });

  it("saves a state Terraform left in the templates before replacing them", async () => {
    const store = make();
    await store.save(record("one"));
    write(join(store.folder("one"), "templates", "digitalocean", "errored.tfstate"), "newest");
    await store.refreshTemplates("one");
    expect(readFileSync(join(store.folder("one"), "state", "terraform.tfstate"), "utf8")).toBe("newest");
  });

  it("puts the old copy back after a crash in the middle of a refresh", async () => {
    const store = make();
    await store.save(record("one"));
    const templates = join(store.folder("one"), "templates");
    renameSync(templates, `${templates}.old`);
    write(join(`${templates}.new`, "digitalocean", "main.tf"), "v2");
    await make().list();
    expect(readFileSync(join(templates, "digitalocean", "main.tf"), "utf8")).toBe("v1");
    await store.refreshTemplates("one");
    expect(readdirSync(store.folder("one")).sort()).toEqual(["record.json", "state", "templates"]);
  });
});

describe("secrets", () => {
  it("keeps session credentials in memory only", async () => {
    const store = make();
    await store.save(record("one"));
    expect(await store.secretsKind("one")).toBe("missing");
    await store.setCredentials("one", CREDENTIALS, false);
    expect(await store.secretsKind("one")).toBe("session");
    expect((await store.secrets("one")).credentials).toEqual(CREDENTIALS);
    expect(existsSync(join(store.folder("one"), "secrets.bin"))).toBe(false);
    expect(await make().secretsKind("one")).toBe("missing");
  });

  it("remembers sealed, replaces, and forgets again without losing the client secret", async () => {
    const store = make();
    await store.save(record("one"));
    await store.setClientSecret("one", "client-value");
    await store.setCredentials("one", { ...CREDENTIALS, token: "older" }, false);
    await store.setCredentials("one", CREDENTIALS, true);
    expect(await store.secretsKind("one")).toBe("remembered");
    expect(await make().secrets("one")).toEqual({ credentials: CREDENTIALS, oidcClientSecret: "client-value" });
    for (const file of ["secrets.bin", "record.json"]) {
      expect(readFileSync(join(store.folder("one"), file), "latin1")).not.toContain(TOKEN);
    }
    if (unix) expect(statSync(join(store.folder("one"), "secrets.bin")).mode & 0o777).toBe(0o600);

    await store.setCredentials("one", CREDENTIALS, false);
    expect(await store.secretsKind("one")).toBe("session");
    expect(await make().secrets("one")).toEqual({ oidcClientSecret: "client-value" });
    await store.setClientSecret("one", "");
    expect((await store.secrets("one")).oidcClientSecret).toBeUndefined();
    expect(existsSync(join(store.folder("one"), "secrets.bin"))).toBe(false);
  });

  it("without encryption: refuses to remember, and keeps the client secret for the session", async () => {
    const store = make();
    await store.save(record("one"));
    canSeal = false;
    await expect(store.setCredentials("one", CREDENTIALS, true)).rejects.toBeInstanceOf(DeployError);
    await store.setClientSecret("one", "client-value");
    expect(await store.secrets("one")).toEqual({ oidcClientSecret: "client-value" });
    expect(await make().secrets("one")).toEqual({});
  });

  it("treats secrets it can no longer decrypt as missing", async () => {
    const store = make();
    await store.save(record("one"));
    writeFileSync(join(store.folder("one"), "secrets.bin"), "garbage");
    expect(await store.secretsKind("one")).toBe("missing");
    expect(await store.secrets("one")).toEqual({});
  });

  it("never writes a client secret into the record", async () => {
    const store = make();
    const settings = { ...record("one").settings, clientSecret: "client-value" };
    await store.save(record("one", { settings }));
    expect(readFileSync(join(store.folder("one"), "record.json"), "utf8")).not.toContain("client-value");
  });
});

describe("the SSH key", () => {
  it("is made once, private, and matches its public line", async () => {
    const store = make();
    await store.save(record("one"));
    const pair = await store.keyPair("one");
    expect(await make().keyPair("one")).toEqual(pair);
    expect(pair.privateKeyPath).toBe(join(store.folder("one"), "ssh", "id_ed25519"));
    if (unix) expect(statSync(pair.privateKeyPath).mode & 0o777).toBe(0o600);
    expect(pair.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]{68} draftmesh-deployer$/);

    const parsed = ssh2.utils.parseKey(pair.privateKey);
    if (parsed instanceof Error) throw parsed;
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    expect(key?.type).toBe("ssh-ed25519");
    expect(key?.comment).toBe("draftmesh-deployer");
    expect(key?.getPublicSSH().toString("base64")).toBe(pair.publicKey.split(" ")[1]);
    const signature = key?.sign("hello");
    expect(Buffer.isBuffer(signature) && key?.verify("hello", signature)).toBe(true);
  });
});

describe("DNS sign-in details", () => {
  const cloudflare = { provider: "cloudflare", token: TOKEN } as const;
  const porkbun = { provider: "porkbun", apiKey: "a-key", secretKey: "a-secret" } as const;

  it("keeps them for each provider, also when nothing else is kept", async () => {
    const store = make();
    await store.save(record("one"));
    await store.setDnsCredentials("one", cloudflare, true);
    await store.setClientSecret("one", "");
    await store.setCredentials("one", CREDENTIALS, false);
    expect((await make().secrets("one")).dns).toEqual({ cloudflare });
    expect(await make().secretsKind("one")).toBe("missing");
    await store.setDnsCredentials("one", porkbun, false);
    expect((await store.secrets("one")).dns).toEqual({ cloudflare, porkbun });
    expect((await make().secrets("one")).dns).toEqual({ cloudflare });
  });

  it("forgets the kept details when newer ones are for this session only", async () => {
    const store = make();
    await store.save(record("one"));
    await store.setCredentials("one", CREDENTIALS, true);
    await store.setDnsCredentials("one", cloudflare, true);
    await store.setDnsCredentials("one", { ...cloudflare, token: "newer" }, false);
    expect((await store.secrets("one")).dns).toEqual({ cloudflare: { ...cloudflare, token: "newer" } });
    expect(await make().secrets("one")).toEqual({ credentials: CREDENTIALS });
  });

  it("never writes them down readable, and refuses to remember them without a safe place", async () => {
    const store = make();
    await store.save(record("one"));
    await store.setDnsCredentials("one", cloudflare, true);
    for (const file of readdirSync(store.folder("one"), { recursive: true, withFileTypes: true })) {
      if (file.isFile()) expect(readFileSync(join(file.parentPath, file.name), "utf8")).not.toContain(TOKEN);
    }
    canSeal = false;
    await expect(store.setDnsCredentials("one", porkbun, true)).rejects.toBeInstanceOf(DeployError);
    expect((await store.secrets("one")).dns?.porkbun).toBeUndefined();
  });
});
