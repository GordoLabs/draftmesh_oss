import { describe, expect, it } from "vitest";
import { DeployError, NothingFoundError, type ManagedDns } from "../../src/shared/internal";
import { DNS_TOKEN, DOMAIN, gate, input, NEWER, record, setup, update, ZONE } from "./fakes";

const IP = "203.0.113.50";
const OTHER = "198.51.100.4";
const own = (over: Partial<ManagedDns> = {}): ManagedDns => ({ ...ZONE, domain: DOMAIN, ip: IP, written: true, ...over });
const live = (over: Parameters<typeof record>[0] = {}) => record({ settings: input({ dnsHost: ZONE }), dnsRecords: [own()], ...over });
/** A proxied record, as ZONE asks for. */
const at = (value: string) => [{ id: "r1", type: "A" as const, value, proxied: true as const }];
const remember = (s: ReturnType<typeof setup>) => s.secrets.set("one", { ...s.secrets.get("one"), dns: { cloudflare: { provider: "cloudflare", token: DNS_TOKEN } } });
const boom = () => new DeployError({ title: "Cloudflare did not accept these details.", hint: "Connect again.", detail: `quoted ${DNS_TOKEN}` });
const dnsLog = (s: ReturnType<typeof setup>) => s.log.filter((l) => l.startsWith("dns "));
const connect = (s: ReturnType<typeof setup>, id = "one") => s.manager.connectDns(id, { provider: "cloudflare", token: DNS_TOKEN }, false);

async function plan(s: ReturnType<typeof setup>, id = "one") {
  expect(await s.manager.plan(id)).toEqual({ ok: true, value: null });
  await s.manager.idle(id);
  return s.view(id);
}
async function apply(s: ReturnType<typeof setup>, id = "one") {
  expect(await s.manager.apply(id)).toEqual({ ok: true, value: null });
  await s.manager.idle(id);
  return s.view(id);
}
async function draft(s: ReturnType<typeof setup>): Promise<string> {
  const created = await s.manager.create("digitalocean");
  if (!created.ok) throw new Error("create failed");
  const { id } = created.value;
  await s.manager.connect(id, { target: "digitalocean", token: "t" }, false);
  expect(await connect(s, id)).toEqual({ ok: true, value: [ZONE.zone] });
  expect((await s.manager.saveSettings(id, input({ dnsHost: ZONE }))).ok).toBe(true);
  return id;
}

describe("writing the address record", () => {
  it("shows it in the plan, and writes it before the app looks for the site", async () => {
    const s = setup();
    const id = await draft(s);
    expect((await plan(s, id)).review?.dns).toEqual({ provider: "cloudflare", domain: DOMAIN, replaces: null, proxied: true, proxyOnly: false });
    expect(dnsLog(s)).toEqual([]);
    expect(await apply(s, id)).toMatchObject({ stage: "ready", ownsDnsRecord: true });
    expect(s.log.indexOf(`dns create ${DOMAIN} ${IP}`)).toBeGreaterThan(s.log.indexOf("apply"));
    expect(s.log.indexOf(`dns create ${DOMAIN} ${IP}`)).toBeLessThan(s.log.indexOf("follow"));
    expect(s.saved.get(id)?.dnsRecords).toEqual([own()]);
  });

  it("remembers the record before it asks for it, in case the app is closed in between", async () => {
    const s = setup([record({ settings: input({ dnsHost: ZONE }), ready: false })]);
    s.secrets.set("one", { ...s.secrets.get("one"), dns: { cloudflare: { provider: "cloudflare", token: DNS_TOKEN } } });
    const create = s.deps.dns.cloudflare.create;
    s.deps.dns.cloudflare.create = async (...args) => {
      expect(s.saved.get("one")?.dnsRecords).toEqual([own({ written: false })]);
      return create(...args);
    };
    await s.manager.idle("one");
    expect(s.saved.get("one")?.dnsRecords).toEqual([own()]);
  });

  it("goes to a review when only the record has to change on a running server", async () => {
    const s = setup([record()]);
    s.state.plan = [];
    await connect(s);
    await s.manager.saveSettings("one", input({ dnsHost: ZONE }));
    expect(await plan(s)).toMatchObject({ stage: "review", review: { create: [], change: [], remove: [], dns: { replaces: null } } });
    expect(await apply(s)).toMatchObject({ stage: "ready", ownsDnsRecord: true });
    expect(dnsLog(s)).toEqual([`dns create ${DOMAIN} ${IP}`]);
  });

  it("does not take over a right record the user made", async () => {
    const s = setup([record()]);
    s.state.plan = [];
    s.state.dns[DOMAIN] = at(IP);
    await connect(s);
    await s.manager.saveSettings("one", input({ dnsHost: ZONE }));
    expect(await plan(s)).toMatchObject({ stage: "ready", ownsDnsRecord: false, canDiscard: false });
    expect(s.saved.get("one")).toMatchObject({ settings: { dnsHost: ZONE }, dnsRecords: [] });
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(dnsLog(s)).toEqual([]);
    expect(s.removed).toEqual(["one"]);
  });

  it("replaces somebody else's address only as the plan said", async () => {
    const s = setup();
    s.state.dns[DOMAIN] = at(OTHER);
    const id = await draft(s);
    expect((await plan(s, id)).review?.dns?.replaces).toBe(OTHER);
    await apply(s, id);
    expect(dnsLog(s)).toEqual([`dns update ${DOMAIN} ${OTHER} -> ${IP}`]);
    expect(s.saved.get(id)?.dnsReplaces).toBeNull();
  });

  it("leaves a record alone that changed after the plan, and says so", async () => {
    const wait = gate();
    const s = setup();
    s.deps.finisher.follow = async ({ onUpdate }) => { onUpdate(update({ dnsState: "wrong", siteState: "pending" })); await wait.wait; };
    s.state.dns[DOMAIN] = at(OTHER);
    const id = await draft(s);
    await plan(s, id);
    s.state.dns[DOMAIN] = at("198.51.100.77");
    await s.manager.apply(id);
    await expect.poll(async () => (await s.view(id)).finishing?.dns.problem?.title).toContain("198.51.100.77");
    expect(dnsLog(s)).toEqual([]);
    wait.open();
    await s.manager.idle(id);
  });

  it("stops the plan for a name with records the app does not change", async () => {
    const s = setup();
    s.state.dns[DOMAIN] = [{ id: "c", type: "CNAME", value: "site.example.net" }];
    const id = await draft(s);
    expect(await plan(s, id)).toMatchObject({ stage: "failed", error: { hint: expect.stringContaining("site.example.net") } });
    expect(s.log).not.toContain("plan");
  });

  it("still finishes when the record cannot be written, and writes it on request", async () => {
    const wait = gate();
    const s = setup();
    const follow = s.deps.finisher.follow;
    s.deps.finisher.follow = async (site) => {
      site.onUpdate(update({ dnsState: "waiting", siteState: "pending" }));
      await Promise.race([wait.wait, new Promise((done) => site.signal!.addEventListener("abort", done))]);
    };
    const id = await draft(s);
    await plan(s, id);
    s.state.dnsError = boom();
    await s.manager.apply(id);
    await expect.poll(async () => (await s.view(id)).finishing?.dns).toMatchObject({ automatic: true, state: "waiting", problem: { title: expect.stringContaining("did not accept") } });
    expect(s.saved.get(id)).toMatchObject({ applied: true, dnsRecords: [] });

    s.state.dnsError = null;
    s.deps.finisher.follow = follow;
    expect(await s.manager.updateDns(id)).toEqual({ ok: true, value: null });
    await s.manager.idle(id);
    expect(await s.view(id)).toMatchObject({ stage: "ready", ownsDnsRecord: true });
  });

  it("follows the server to a new address", async () => {
    const s = setup([live({ ready: false, outputs: { publicIp: "203.0.113.99", url: `https://${DOMAIN}` } })]);
    s.state.dns[DOMAIN] = at(IP);
    s.secrets.set("one", { ...s.secrets.get("one"), dns: { cloudflare: { provider: "cloudflare", token: DNS_TOKEN } } });
    await s.manager.idle("one");
    expect(dnsLog(s)).toEqual([`dns update ${DOMAIN} ${IP} -> 203.0.113.99`]);
    expect(s.saved.get("one")?.dnsRecords).toEqual([own({ ip: "203.0.113.99" })]);
  });

  it("never writes an address the internet cannot reach", async () => {
    const s = setup([record({ settings: input({ dnsHost: ZONE }), ready: false, outputs: { publicIp: "192.168.1.5", url: `https://${DOMAIN}` } })]);
    s.secrets.set("one", { ...s.secrets.get("one"), dns: { cloudflare: { provider: "cloudflare", token: DNS_TOKEN } } });
    await s.manager.idle("one");
    expect(dnsLog(s)).toEqual([]);
  });

  it("deletes the record of the name the site had before", async () => {
    const s = setup([live()]);
    s.state.dns[DOMAIN] = at(IP);
    await connect(s);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com", dnsHost: ZONE }));
    await plan(s);
    await apply(s);
    expect(dnsLog(s)).toEqual([`dns create wiki.example.com ${IP}`, `dns remove ${DOMAIN} ${IP}`]);
    expect(s.saved.get("one")?.dnsRecords).toEqual([own({ domain: "wiki.example.com" })]);
  });
});

describe("a write that fails", () => {
  /** Not ready yet, so the app writes the record as soon as it starts. */
  const starting = (write: (s: ReturnType<typeof setup>) => void) => {
    const s = setup([record({ settings: input({ dnsHost: ZONE }), ready: false })]);
    remember(s);
    s.deps.dns.cloudflare.create = async () => { write(s); throw boom(); };
    return s;
  };

  it("leaves nothing the app would take for its own later", async () => {
    const s = starting(() => undefined);
    await s.manager.idle("one");
    expect(s.saved.get("one")?.dnsRecords).toEqual([]);
    // The user now adds the record by hand, and later deletes the deployment.
    s.state.dns[DOMAIN] = at(IP);
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(dnsLog(s)).toEqual([]);
    expect(s.removed).toEqual(["one"]);
  });

  it("counts as done when only the answer was lost", async () => {
    const s = starting((now) => { now.state.dns[DOMAIN] = at(IP); });
    await s.manager.idle("one");
    expect(s.saved.get("one")?.dnsRecords).toEqual([own()]);
  });

  it("stays in doubt when the provider cannot be asked", async () => {
    const s = starting((now) => { now.state.dnsError = boom(); });
    await s.manager.idle("one");
    expect(s.saved.get("one")?.dnsRecords).toEqual([own({ written: false })]);
    // Whose is the record that is there later? Only the user knows.
    s.state.dnsError = null;
    s.state.dns[DOMAIN] = at(IP);
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(dnsLog(s)).toEqual([]);
    expect(await s.view()).toMatchObject({ hasResources: false, dnsLeft: [{ domain: DOMAIN }] });
    expect(await s.manager.updateDns("one")).toEqual({ ok: true, value: null });
    expect(dnsLog(s)).toEqual([`dns remove ${DOMAIN} ${IP}`]);
  });
});

describe("Cloudflare's proxy", () => {
  const change = async (s: ReturnType<typeof setup>, proxied: boolean) => {
    s.state.plan = [];
    expect((await s.manager.saveSettings("one", input({ dnsHost: { ...ZONE, proxied } }))).ok).toBe(true);
  };

  it("is turned on or off after a plan that says only that", async () => {
    const s = setup([live()]);
    s.state.dns[DOMAIN] = at(IP);
    await connect(s);
    await change(s, false);
    expect((await plan(s)).review?.dns).toEqual({ provider: "cloudflare", domain: DOMAIN, replaces: null, proxied: false, proxyOnly: true });
    await apply(s);
    expect(s.state.dns[DOMAIN]).toEqual([{ id: "r1", type: "A", value: IP }]);
    expect(s.saved.get("one")?.dnsRecords).toEqual([own({ proxied: false })]);
  });

  it("does not make the user's own record the app's", async () => {
    const s = setup([record()]);
    s.state.dns[DOMAIN] = [{ id: "r1", type: "A", value: IP }];
    await connect(s);
    await change(s, true);
    await plan(s);
    expect(await apply(s)).toMatchObject({ stage: "ready", ownsDnsRecord: false });
    expect(s.state.dns[DOMAIN]).toEqual(at(IP));
    expect(s.saved.get("one")?.dnsRecords).toEqual([]);
  });

  it("stays as the user set it in Cloudflare when the app looks again without a plan", async () => {
    const s = setup([live({ ready: false })]);
    remember(s);
    s.state.dns[DOMAIN] = [{ id: "r1", type: "A", value: IP }];
    await s.manager.idle("one");
    expect(dnsLog(s)).toEqual([]);
    expect(s.saved.get("one")?.dnsRecords).toEqual([own({ proxied: false })]);
    s.state.plan = [];
    expect((await plan(s)).review?.dns).toMatchObject({ proxied: true, proxyOnly: true });
  });

  it("follows an agreement once, also when the answer was lost", async () => {
    const s = setup([live()]);
    const off = [{ id: "r1", type: "A" as const, value: IP }];
    s.state.dns[DOMAIN] = off;
    s.state.plan = [];
    await connect(s);
    const change = s.deps.dns.cloudflare.update;
    s.deps.dns.cloudflare.update = async (...args) => { await change(...args); throw boom(); };
    s.deps.finisher.follow = async () => { throw boom(); };
    expect((await plan(s)).review?.dns).toMatchObject({ proxyOnly: true });
    await apply(s);
    expect(s.state.dns[DOMAIN]).toEqual(at(IP));
    s.deps.dns.cloudflare.update = change;
    await s.manager.resume("one");
    await s.manager.idle("one");
    // The user turns it off in Cloudflare, as the app suggests, and tries again.
    s.state.dns[DOMAIN] = off;
    await s.manager.resume("one");
    await s.manager.idle("one");
    expect(s.state.dns[DOMAIN]).toEqual(off);
  });

  it("is turned on when the address the plan named turns out to be the server's own", async () => {
    const s = setup([live({ ready: false, dnsRecords: [], dnsReplaces: IP })]);
    remember(s);
    s.state.dns[DOMAIN] = [{ id: "r1", type: "A", value: IP }];
    await s.manager.idle("one");
    expect(s.state.dns[DOMAIN]).toEqual(at(IP));
    expect(s.saved.get("one")).toMatchObject({ dnsReplaces: null, dnsRecords: [] });
  });

  it("is not skipped in silence when the details have expired", async () => {
    const s = setup([live()]);
    await change(s, false);
    expect(await s.manager.plan("one")).toMatchObject({ ok: false, fields: { dnsHost: expect.any(String) } });
    await connect(s);
    s.state.dnsError = boom();
    expect(await plan(s)).toMatchObject({ stage: "failed" });
  });
});

describe("moving a record", () => {
  it("from Terraform to a DNS provider shows in the plan", async () => {
    const s = setup([record({ settings: input({ dnsZone: "example.com" }), deployedDns: { domain: DOMAIN, dnsZone: "example.com" } })]);
    s.state.dns[DOMAIN] = at(IP);
    await connect(s);
    await s.manager.saveSettings("one", input({ dnsHost: ZONE }));
    expect((await plan(s)).review?.dns).toMatchObject({ domain: DOMAIN, replaces: null, proxyOnly: false });
  });

  it("shows an old name it could not delete, and tries again on request", async () => {
    const s = setup([live()]);
    s.state.dns[DOMAIN] = at(IP);
    await connect(s);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com", dnsHost: ZONE }));
    await plan(s);
    const { remove } = s.deps.dns.cloudflare;
    s.deps.dns.cloudflare.remove = async () => { throw boom(); };
    expect(await apply(s)).toMatchObject({ stage: "ready", hasResources: true, dnsLeft: [{ provider: "cloudflare", domain: DOMAIN }] });
    expect(await s.manager.updateDns("one")).toMatchObject({ ok: false, error: { title: expect.stringContaining("old name") } });
    s.deps.dns.cloudflare.remove = remove;
    expect(await s.manager.updateDns("one")).toEqual({ ok: true, value: null });
    expect(await s.view()).toMatchObject({ stage: "ready", dnsLeft: [] });
    expect(s.saved.get("one")?.dnsRecords).toEqual([own({ domain: "wiki.example.com" })]);
  });
});

describe("sign-in details for DNS", () => {
  it("are needed for a new record, and not for one that is there", async () => {
    const missing = setup([record()]);
    await missing.manager.saveSettings("one", input({ dnsHost: ZONE }));
    expect(await missing.manager.plan("one")).toMatchObject({ ok: false, fields: { dnsHost: expect.stringContaining("Cloudflare") } });

    const upgrade = setup([live()], { releaseCommit: NEWER });
    expect(await upgrade.manager.upgrade("one")).toEqual({ ok: true, value: null });
    await upgrade.manager.idle("one");
    expect(await upgrade.view()).toMatchObject({ stage: "review", review: { dns: null } });
    expect(await apply(upgrade)).toMatchObject({ stage: "ready" });
  });

  it("do not stop an update when they have expired", async () => {
    const s = setup([live()]);
    await connect(s);
    s.state.dnsError = boom();
    expect(await plan(s)).toMatchObject({ stage: "review", review: { dns: null } });
  });

  it("are checked before they are kept, and never leave the main process", async () => {
    const s = setup([record()]);
    s.state.dnsError = boom();
    const refused = await connect(s);
    expect(refused).toMatchObject({ ok: false });
    expect(s.secrets.get("one")?.dns).toBeUndefined();
    s.state.dnsError = null;
    await connect(s);
    expect((await s.view()).dnsConnected).toEqual(["cloudflare"]);
    s.state.dnsError = boom();
    const zones = await s.manager.dnsZones("one", "cloudflare");
    expect(zones).toMatchObject({ ok: false, error: { detail: expect.any(String) } });
    expect(JSON.stringify([refused, zones, s.views, await s.manager.list()])).not.toContain(DNS_TOKEN);
  });
});

describe("deleting a deployment", () => {
  const destroy = async (s: ReturnType<typeof setup>) => {
    expect(await s.manager.destroy("one", DOMAIN)).toEqual({ ok: true, value: null });
    await s.manager.idle("one");
  };

  it("deletes its record after the server", async () => {
    const s = setup([live()]);
    s.state.dns[DOMAIN] = at(IP);
    await connect(s);
    await destroy(s);
    expect(s.log.indexOf(`dns remove ${DOMAIN} ${IP}`)).toBeGreaterThan(s.log.indexOf("destroy"));
    expect(s.removed).toEqual(["one"]);
  });

  it("leaves a record that leads somewhere else by now", async () => {
    const s = setup([live()]);
    s.state.dns[DOMAIN] = at(OTHER);
    await connect(s);
    await destroy(s);
    expect(dnsLog(s)).toEqual([]);
    expect(s.removed).toEqual(["one"]);
  });

  it("keeps the deployment listed while its record is left, also after a restart", async () => {
    const s = setup([live()]);
    s.state.dns[DOMAIN] = at(IP);
    await destroy(s);
    const left = { stage: "failed", hasResources: false, dnsLeft: [{ provider: "cloudflare", domain: DOMAIN }], canDiscard: false, ownsDnsRecord: false };
    expect(await s.view()).toMatchObject({ ...left, error: { title: expect.stringContaining("address record") } });
    expect(await s.manager.plan("one")).toMatchObject({ ok: false });
    expect(await s.manager.saveSettings("one", input())).toMatchObject({ ok: false });

    const restarted = setup([s.saved.get("one")!]);
    restarted.state.dns[DOMAIN] = at(IP);
    expect(await restarted.view()).toMatchObject(left);
    expect(await restarted.manager.updateDns("one")).toMatchObject({ ok: false });
    expect(await restarted.view()).toMatchObject(left);
    await connect(restarted);
    expect(await restarted.manager.updateDns("one")).toEqual({ ok: true, value: null });
    expect(dnsLog(restarted)).toEqual([`dns remove ${DOMAIN} ${IP}`]);
    expect(restarted.removed).toEqual(["one"]);
  });

  it("leaves the record to a newer deployment at the same address", async () => {
    const s = setup([live({ hasResources: false, applied: false, ready: false, outputs: null }), live({ id: "two", dnsRecords: [] })]);
    s.state.dns[DOMAIN] = at(IP);
    await connect(s);
    expect(await s.manager.updateDns("one")).toEqual({ ok: true, value: null });
    expect(dnsLog(s)).toEqual([]);
    expect(s.removed).toEqual(["one"]);
  });

  it("deletes the record although an unfinished cloud deployment has the same name", async () => {
    const s = setup([live(), live({ id: "two", dnsRecords: [], applied: false, ready: false, outputs: null })]);
    s.state.dns[DOMAIN] = at(IP);
    await connect(s);
    await destroy(s);
    expect(dnsLog(s)).toEqual([`dns remove ${DOMAIN} ${IP}`]);
  });

  it("lets a deployment with only a record left be removed from the list", async () => {
    const s = setup([live({ hasResources: false, applied: false, ready: false, outputs: null })]);
    expect((await s.view()).dnsLeft).toHaveLength(1);
    expect(await s.manager.forget("one")).toEqual({ ok: true, value: null });
    expect(dnsLog(s)).toEqual([]);
  });

  it("does not touch the record when a vanished deployment is given up", async () => {
    const s = setup([live()]);
    s.state.dns[DOMAIN] = at(IP);
    await connect(s);
    s.deps.terraform.destroy = async () => { throw new NothingFoundError({ title: "Nothing was found.", hint: "Look." }); };
    await destroy(s);
    expect(await s.manager.forget("one", true)).toEqual({ ok: true, value: null });
    expect(dnsLog(s)).toEqual([]);
  });
});
