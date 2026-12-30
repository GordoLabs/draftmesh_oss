import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LINK_IDS } from "../../src/shared/contract";
import { assetPath, serveAsset } from "../../src/main/assets";
import { CALL_NAMES, dispatch, isTrustedSender, parseArguments, type CallName, type Calls } from "../../src/main/ipc";
import { LINKS } from "../../src/main/links";
import { createPicker } from "../../src/main/picker";
import { createResourceSteps, duration, resourceType } from "../../src/main/progress";
import { createRedactor } from "../../src/main/redact";
import { input } from "./fakes";

const ID = "3f0c2a52-0000-4000-8000-000000000000";
const SERVER = { target: "server", host: "a.example.com", port: 22, user: "root", auth: { kind: "password", password: "x" } };

describe("arguments", () => {
  it.each<[CallName, unknown[]]>([
    ["appInfo", []],
    ["create", ["gcp", "deployer"]],
    ["saveSource", [{ repository: "team/draftmesh", branch: "main", token: "" }, undefined]],
    ["saveSource", [{ repository: "team/tracker", branch: "main" }, "tracker"]],
    ["addProduct", [{ repository: "team/tracker", branch: "main" }]],
    ["removeProduct", ["tracker"]],
    ["saveSettings", [ID, input({ answers: { email: "a@example.com" }, secretAnswers: { password: "p" } })]],
    ["saveSettings", [ID, input({ allowedNetworks: ["203.0.113.0/24"] })]],
    ["pickFile", ["ssh-key"]],
    ["connect", [ID, { target: "digitalocean", token: "t" }, true, undefined]],
    ["connect", [ID, { target: "aws", kind: "keys", accessKeyId: "a", secretAccessKey: "b" }, false, undefined]],
    ["connect", [ID, { target: "aws", kind: "profile", profile: "default" }, false, undefined]],
    ["connect", [ID, { target: "gcp", keyFileRef: "r" }, false, undefined]],
    ["connect", [ID, SERVER, false, undefined]],
    ["connect", [ID, { ...SERVER, auth: { kind: "keyFile", keyFileRef: "r", passphrase: "p" }, acceptedFingerprint: "SHA256:x" }, false, undefined]],
    ["options", [ID, "nyc3"]],
    ["saveSettings", [ID, input({ clientSecret: "" })]],
    ["saveSettings", [ID, input({ signIn: { kind: "oidc", issuer: "https://id.example.com", clientId: "c", name: "" }, image: { kind: "custom", image: "x" } })]],
    ["saveSettings", [ID, input({ signIn: { kind: "workos", clientId: "c", organizationId: "org_x", joinRole: "editor", authkitDomain: "", name: "" } })]],
    ["saveSettings", [ID, input({ dnsHost: { provider: "hetzner", zone: { id: "7", name: "example.com" }, proxied: false } })]],
    ["detectDns", ["docs.example.com"]],
    ["connectDns", [ID, { provider: "cloudflare", token: "t" }, true, undefined]],
    ["connectDns", [ID, { provider: "route53", accessKeyId: "a", secretAccessKey: "b" }, false, undefined]],
    ["connectDns", [ID, { provider: "porkbun", apiKey: "a", secretKey: "b" }, false, undefined]],
    ["dnsZones", [ID, "godaddy"]],
    ["savedKeys", [ID, undefined]],
    ["savedKeys", [ID, "godaddy"]],
    ["connect", [ID, { target: "digitalocean", token: "t" }, true, true]],
    ["connectSaved", [ID, "other", false]],
    ["connectDnsSaved", [ID, "hetzner", "other", undefined]],
    ["updateDns", [ID]],
    ["setSsh", [ID, true]],
    ["setWebLimit", [ID, true]],
    ["destroy", [ID, "docs.example.com"]],
    ["forget", [ID, true]],
    ["openLink", ["do-token"]],
  ])("accepts %s", (name, args) => {
    expect(parseArguments(name, args)).toEqual(args);
  });

  it("treats a missing optional argument as undefined", () => {
    expect(parseArguments("options", [ID])).toEqual([ID, undefined]);
    expect(parseArguments("options", [ID, undefined])).toEqual([ID, undefined]);
    expect(parseArguments("forget", [ID])).toEqual([ID, undefined]);
    expect(parseArguments("create", ["aws"])).toEqual(["aws", undefined]);
  });

  it.each<[string, CallName, unknown[]]>([
    ["an unknown target", "create", ["azure"]],
    ["a path as a product", "create", ["aws", "../wiki"]],
    ["an answer that is not text", "saveSettings", [ID, { ...input(), answers: { email: 1 } }]],
    ["no answers", "saveSettings", [ID, { ...input(), answers: undefined }]],
    ["a network that is not text", "saveSettings", [ID, { ...input(), allowedNetworks: [1] }]],
    ["one network as text", "saveSettings", [ID, { ...input(), allowedNetworks: "203.0.113.0/24" }]],
    ["an extra argument", "plan", [ID, 1]],
    ["a missing argument", "plan", []],
    ["a path as an id", "revealFolder", ["../../etc"]],
    ["a path as the owner of a saved key", "connectSaved", [ID, "../other"]],
    ["an unknown provider for a saved key", "connectDnsSaved", [ID, "example", "other"]],
    ["an id of another type", "plan", [{ toString: () => ID }]],
    ["a URL as a link", "openLink", ["https://example.com"]],
    ["an inherited key as a link", "openLink", ["constructor"]],
    ["an unknown credential key", "connect", [ID, { target: "digitalocean", token: "t", extra: 1 }, true]],
    ["mixed credential kinds", "connect", [ID, { target: "aws", kind: "profile", profile: "p", accessKeyId: "a" }, true]],
    ["a port out of range", "connect", [ID, { ...SERVER, port: 0 }, false]],
    ["a port as text", "connect", [ID, { ...SERVER, port: "22" }, false]],
    ["a file path for a key", "connect", [ID, { ...SERVER, auth: { kind: "keyFile", path: "/etc/passwd" } }, false]],
    ["a flag as a number", "forget", [ID, 1]],
    ["a flag as text", "connect", [ID, { target: "digitalocean", token: "t" }, "yes"]],
    ["an endless token", "connect", [ID, { target: "digitalocean", token: "t".repeat(20_000) }, false]],
    ["an unknown setting", "saveSettings", [ID, { ...input(), sshCidr: "0.0.0.0/0" }]],
    ["a missing setting", "saveSettings", [ID, { ...input(), region: undefined }]],
    ["a disk that is not a number", "saveSettings", [ID, { ...input(), diskGb: Number.NaN }]],
    ["an unknown sign-in", "saveSettings", [ID, { ...input(), signIn: { kind: "none" } }]],
    ["a zero byte", "saveSettings", [ID, input({ domain: "a\0b" })]],
    ["an unknown DNS provider", "dnsZones", [ID, "namecheap"]],
    ["the token form for a provider with two keys", "connectDns", [ID, { provider: "porkbun", token: "t" }, true]],
    ["a DNS host with more in it", "saveSettings", [ID, { ...input(), dnsHost: { provider: "cloudflare", zone: { id: "1", name: "a.b" }, url: "x" } }]],
    ["no word on the limit", "saveSettings", [ID, { ...input(), onlyCloudflare: undefined }]],
    ["a missing DNS host", "saveSettings", [ID, { ...input(), dnsHost: undefined }]],
    ["an array for settings", "saveSettings", [ID, []]],
  ])("refuses %s", (_what, name, args) => {
    expect(() => parseArguments(name, args)).toThrow("Invalid request");
  });

  it("answers a bad value with an error the wizard can show, and never calls the manager", async () => {
    const calls = Object.fromEntries(CALL_NAMES.map((name) => [name, vi.fn(async () => "called")])) as unknown as Calls;
    expect(await dispatch(calls, "plan", ["../x"])).toMatchObject({ ok: false, error: { title: expect.any(String) } });
    await expect(dispatch(calls, "openLink", ["nope"])).rejects.toThrow("Invalid request");
    expect(calls.plan).not.toHaveBeenCalled();
    expect(await dispatch(calls, "plan", [ID])).toBe("called");
  });

  it("trusts only our page in the main frame", () => {
    const frame = (origin: string, parent: unknown = null) => ({ senderFrame: { origin, parent } });
    expect(isTrustedSender(frame("app://deployer"))).toBe(true);
    expect(isTrustedSender(frame("app://deployer", {}))).toBe(false);
    expect(isTrustedSender(frame("https://example.com"))).toBe(false);
    expect(isTrustedSender({ senderFrame: null })).toBe(false);
  });

  it("has an https page for every link", () => {
    for (const id of LINK_IDS) expect(new URL(LINKS[id]).protocol).toBe("https:");
  });
});

describe("files", () => {
  let dir = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "deployer-main-"));
    await mkdir(join(dir, "renderer/fonts"), { recursive: true });
    await writeFile(join(dir, "renderer/index.html"), "<p>hi</p>");
    await writeFile(join(dir, "renderer/fonts/a-1.woff2"), "font");
    await writeFile(join(dir, "secret.js"), "secret");
    await symlink(join(dir, "secret.js"), join(dir, "renderer/link.js"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const get = (url: string, method = "GET") => serveAsset(join(dir, "renderer"), { url, method });

  it("serves the renderer folder with a strict policy", async () => {
    const page = await get("app://deployer/");
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("<p>hi</p>");
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toMatch(/^default-src 'none'; script-src 'self';.*connect-src 'none'/);
    expect((await get("app://deployer/fonts/a-1.woff2")).headers.get("content-type")).toBe("font/woff2");
  });

  it.each([
    "app://deployer/../secret.js", "app://deployer/%2e%2e/secret.js", "app://deployer/%2e%2e%2fsecret.js", "app://deployer/..%5csecret.js",
    "app://deployer//secret.js", "app://deployer/%00", "app://deployer/%", "app://other/index.html", "https://deployer/index.html",
    "app://deployer/link.js", "app://deployer/missing.js", "app://deployer/fonts",
  ])("does not serve %s", async (url) => {
    expect((await get(url)).status).toBe(404);
  });

  it("answers GET only", async () => {
    expect((await get("app://deployer/", "POST")).status).toBe(404);
    expect(assetPath("app://deployer/a.js?x=1")).toBe("a.js");
  });

  it("reads a picked file by its ref only, within a size limit, until released", async () => {
    await writeFile(join(dir, "key.json"), "{}");
    await writeFile(join(dir, "big.json"), "x".repeat(65 * 1024));
    let choice: string | null = join(dir, "key.json");
    const picker = createPicker(async () => choice);
    const picked = (await picker.pick("gcp-key"))!;
    expect(picked).toEqual({ ref: expect.any(String), name: "key.json" });
    expect([await picker.read(picked.ref), await picker.read(picked.ref)]).toEqual(["{}", "{}"]);
    picker.release(picked.ref);
    await expect(picker.read(picked.ref)).rejects.toThrow("no longer selected");
    choice = join(dir, "big.json");
    await expect(picker.read((await picker.pick("gcp-key"))!.ref)).rejects.toThrow("too large");
    choice = null;
    expect(await picker.pick("ssh-key")).toBeNull();
  });
});

describe("what is shown", () => {
  it("hides secrets whole, escaped and line by line", () => {
    const key = "first-line-of-a-key\nsecond-line-of-a-key";
    const redact = createRedactor([key, 'quote"d', ""]);
    expect(redact(`${JSON.stringify(key)} | second-line-of-a-key | quote\\"d`)).toBe('"[hidden]" | [hidden] | [hidden]');
  });

  it("follows a replacement through its delete and its create", () => {
    const steps = createResourceSteps(() => "Server", [{ address: "a_b.this", type: "a_b", action: "replace" }]);
    const states = (["start", "done", "start", "done"] as const).map((kind) => {
      steps.onEvent({ kind, address: "a_b.this", action: "create", elapsedSeconds: 65, message: "" });
      return steps.steps()[0]!.state;
    });
    expect(states).toEqual(["active", "active", "active", "done"]);
    expect(steps.steps()[0]!.note).toBe("1 min 5 s");
    expect(duration(120)).toBe("2 min");
  });

  it("reads the type from an address and ignores data sources", () => {
    expect(resourceType('module.x["a.b"].aws_route53_record.this[0]')).toBe("aws_route53_record");
    expect(resourceType("data.aws_ami.ubuntu")).toBeNull();
  });
});
