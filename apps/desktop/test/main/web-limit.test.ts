// The limit to Cloudflare's addresses: it comes last, goes first, and never leaves the site shut by itself.
import { describe, expect, it, vi } from "vitest";
import type { Result, SettingsInput } from "../../src/shared/contract";
import { DeployError, type ManagedDns } from "../../src/shared/internal";
import { change, COMMIT, DNS_TOKEN, DOMAIN, gate, input, NEWER, record, setup, ZONE } from "./fakes";

const IP = "203.0.113.50";
const RANGES = ["104.16.0.0/13", "172.64.0.0/13"];
const FIREWALL = [change("digitalocean_firewall", "update")];
const own: ManagedDns = { ...ZONE, domain: DOMAIN, ip: IP, written: true };
const wanted = (over: Partial<SettingsInput> = {}) => input({ dnsHost: ZONE, onlyCloudflare: true, ...over });
const live = (over: Parameters<typeof record>[0] = {}) => record({ settings: wanted(), dnsRecords: [own], ...over });
const limited = (over: Parameters<typeof record>[0] = {}) => live({ webLimit: RANGES, ...over });
const problem = (r: Result<unknown>): string => (r.ok ? "" : `${r.error.title} ${r.error.hint}`);
const steps = (log: string[]) => log.filter((l) => !l.startsWith("save"));

function world(records: Parameters<typeof setup>[0], over: Parameters<typeof setup>[1] = {}) {
  const s = setup(records, over);
  s.state.plan = FIREWALL;
  s.state.dns[DOMAIN] = [{ id: "r1", type: "A", value: IP, proxied: true }];
  for (const { id } of records ?? []) s.secrets.set(id, { ...s.secrets.get(id), dns: { cloudflare: { provider: "cloudflare", token: DNS_TOKEN } } });
  /** Waits for everything, also for what a request started. */
  const rest = async (id = "one") => { await s.manager.idle(id); await s.manager.idle(id); return s.view(id); };
  const web = () => s.runs.map((run) => run.vars.web);
  return { ...s, rest, web, now: () => s.saved.get("one")! };
}

describe("closing", () => {
  it("comes after the site has opened through the proxy, and is checked", async () => {
    const s = world([live({ ready: false })]);
    expect(await s.rest()).toMatchObject({ stage: "ready", webLimit: "on", problem: null });
    expect(steps(s.log)).toEqual(["follow", "settled", "plan", "apply", "check proxy"]);
    expect(s.web()).toEqual([RANGES.join(" ")]);
    expect(s.now()).toMatchObject({ webLimit: RANGES, webSelf: "" });
  });

  it("goes on after the app was closed in between", async () => {
    const s = world([live()]);
    expect((await s.rest()).webLimit).toBe("on");
  });

  it("opens the firewall again when the site does not open, and does not try again by itself", async () => {
    const s = world([live()]);
    s.state.opens = [false];
    const view = await s.rest();
    expect(view).toMatchObject({ stage: "ready", webLimit: "off", settings: { onlyCloudflare: false } });
    expect(view.problem?.title).toContain("everyone can connect");
    expect(s.web()).toEqual([RANGES.join(" "), ""]);
    expect(s.now()).toMatchObject({ webLimit: [], settings: { onlyCloudflare: false } });
  });

  it("says that the firewall may be shut when it could not be opened again", async () => {
    const s = world([live()]);
    s.state.opens = [false];
    let applies = 0;
    s.deps.terraform.apply = async () => { if (++applies === 2) throw new DeployError({ title: "Refused.", hint: "" }); };
    const view = await s.rest();
    expect(view).toMatchObject({ webLimit: "unsure", problem: { title: "Refused." } });
    expect(s.now()).toMatchObject({ webLimit: RANGES, webCheck: true });

    // The next start looks again, and opens it.
    const next = world([s.now()]);
    next.state.opens = [false];
    expect(await next.rest()).toMatchObject({ webLimit: "off", problem: { title: expect.stringContaining("everyone can connect") } });
    expect(next.now().webLimit).toEqual([]);
  });

  it("knows after a restart that the firewall was closed, when the app stopped before the check was done", async () => {
    const s = world([live()]);
    s.deps.finisher.opensThroughProxy = (_domain, signal) => new Promise((_done, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
    await s.manager.list();
    await vi.waitFor(() => expect(s.log).toContain("apply"));
    await vi.waitFor(() => expect(s.now().webCheck).toBe(true));
    await s.manager.shutdown();
    expect(s.now()).toMatchObject({ webLimit: RANGES, webCheck: true });
    const next = world([s.now()]);
    next.state.opens = [false];
    expect((await next.rest()).webLimit).toBe("off");
    expect(next.log).not.toContain("settled");
    expect(next.now().webLimit).toEqual([]);
  });

  it("does not say that everyone can connect when neither the change nor its undoing worked", async () => {
    const s = world([live()]);
    s.deps.terraform.apply = async () => { throw new DeployError({ title: "Refused.", hint: "" }); };
    expect((await s.rest()).webLimit).toBe("unsure");
    expect((await s.manager.setWebLimit("one", false)).ok).toBe(false);
    expect((await s.view()).webLimit).toBe("opening");
    expect((await world([s.now()]).rest()).webLimit).toBe("opening");
  });

  it("goes back to the list that worked when an update of it fails", async () => {
    const s = world([limited()]);
    s.state.ranges = [...RANGES, "198.41.128.0/17"];
    await s.rest();
    let applies = 0;
    s.deps.terraform.apply = async () => { if (++applies === 1) throw new DeployError({ title: "Refused.", hint: "" }); };
    await s.manager.setWebLimit("one", true);
    expect(await s.rest()).toMatchObject({ webLimit: "outdated", problem: { title: "Refused." } });
    expect(s.now()).toMatchObject({ webLimit: RANGES, webCheck: false });
    expect(s.web().at(-1)).toBe(RANGES.join(" "));
  });

  it("undoes a change that stopped half-way", async () => {
    const s = world([live()]);
    let applies = 0;
    s.deps.terraform.apply = async () => { if (++applies === 1) throw new DeployError({ title: "Refused.", hint: "" }); };
    expect(await s.rest()).toMatchObject({ webLimit: "stuck", problem: { title: "Refused." } });
    expect(applies).toBe(2);
    expect(s.web()).toEqual([RANGES.join(" "), ""]);
    expect(s.now().webLimit).toEqual([]);
  });

  it("changes nothing but the firewall", async () => {
    const s = world([live()]);
    s.state.plan = [...FIREWALL, change("digitalocean_droplet", "replace")];
    expect(await s.rest()).toMatchObject({ webLimit: "stuck", problem: { title: expect.stringContaining("more than the firewall") } });
    expect(s.log).not.toContain("apply");
  });

  it("uses the list the app carries when Cloudflare's cannot be had", async () => {
    const s = world([live()]);
    s.state.ranges = null;
    await s.rest();
    expect(s.now().webLimit).toHaveLength(15);
  });

  it.each([
    ["not wanted", live({ settings: wanted({ onlyCloudflare: false }) }), "off"],
    ["without the proxy", live({ settings: wanted({ dnsHost: { ...ZONE, proxied: false } }) }), null],
    ["without a record of the app", live({ settings: wanted({ dnsHost: null }) }), null],
    ["the user's own server", live({ target: "server", server: { host: "a.example.com", port: 22, user: "root" }, accountId: null }), null],
  ])("does not happen: %s", async (_what, saved, state) => {
    const s = world([saved]);
    expect((await s.rest()).webLimit).toBe(state);
    expect(s.runs).toEqual([]);
  });

  it("does not claim a limit an older configuration would ignore", async () => {
    const s = world([live()]);
    s.state.limitable = false;
    expect((await s.rest()).webLimit).toBe("unavailable");
    expect(problem(await s.manager.setWebLimit("one", true))).toContain("needs an update");
    expect(s.runs).toEqual([]);
  });

  it("waits for the account's sign-in details, and goes on once it has them", async () => {
    const s = world([live()]);
    s.secrets.delete("one");
    expect((await s.rest()).webLimit).toBe("connect");
    expect(s.runs).toEqual([]);
    await s.manager.connect("one", { target: "digitalocean", token: "t" }, false);
    expect((await s.rest()).webLimit).toBe("on");
  });

  it("finishes the check of a deployment once it is connected again", async () => {
    const s = world([limited({ ready: false, sshCidr: "", webSelf: "203.0.113.7/32", webCheck: true })]);
    s.secrets.delete("one");
    expect(await s.rest()).toMatchObject({ stage: "ready", webLimit: "unsure" });
    await s.manager.connect("one", { target: "digitalocean", token: "t" }, false);
    expect((await s.rest()).webLimit).toBe("on");
    expect(s.now()).toMatchObject({ webSelf: "", webCheck: false });
  });

  it("is given up at once when the user keeps the server open, whatever else fails", async () => {
    const s = world([live()]);
    s.deps.finisher.settledBehindProxy = (_domain, signal) => new Promise((_done, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    s.deps.terraform.ensure = async () => { throw new Error("offline"); };
    await s.manager.list();
    expect((await s.manager.setWebLimit("one", false)).ok).toBe(true);
    expect((await s.rest()).webLimit).toBe("off");
    expect(s.runs).toEqual([]);
  });

  it("does not disturb a plan the user is looking at", async () => {
    const hold = gate();
    const s = world([live()]);
    s.deps.finisher.settledBehindProxy = async () => hold.wait;
    await s.manager.list();
    expect((await s.view()).webLimit).toBe("waiting");
    s.state.plan = [change("digitalocean_droplet", "update")];
    await s.manager.plan("one");
    await vi.waitFor(async () => expect((await s.view()).stage).toBe("review"));
    hold.open();
    expect(await s.rest()).toMatchObject({ stage: "review", webLimit: "waiting" });
    expect(s.runs).toHaveLength(1);
    // Left again, it goes on.
    s.state.plan = FIREWALL;
    await s.manager.discardPlan("one");
    expect((await s.rest()).webLimit).toBe("on");
  });

  it("refuses other requests, and quitting, while it changes the firewall", async () => {
    const hold = gate();
    const s = world([live()]);
    s.deps.terraform.apply = async () => hold.wait;
    await s.manager.list();
    await vi.waitFor(async () => expect((await s.view()).webLimit).toBe("changing"));
    expect(s.manager.critical()).toBe(true);
    expect(problem(await s.manager.plan("one"))).toContain("busy");
    hold.open();
    await s.rest();
    expect(s.manager.critical()).toBe(false);
  });

  it("stops with the app", async () => {
    const s = world([live()]);
    s.deps.finisher.settledBehindProxy = (_domain, signal) => new Promise((_done, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    await s.manager.list();
    await s.manager.shutdown();
    expect(s.runs).toEqual([]);
  });
});

describe("a deployment of a limited server", () => {
  const redeploy = async (s: ReturnType<typeof world>, over: Partial<SettingsInput>) => {
    expect((await s.manager.saveSettings("one", wanted(over))).ok).toBe(true);
    expect((await s.manager.plan("one")).ok).toBe(true);
    await s.rest();
    s.log.length = 0;
    expect((await s.manager.apply("one")).ok).toBe(true);
    return s.rest();
  };

  it("stays limited, and lets this computer in to check while remote access is off", async () => {
    const s = world([limited({ sshCidr: "" })]);
    await s.rest();
    expect(await redeploy(s, { size: "s-4vcpu-8gb" })).toMatchObject({ stage: "ready", webLimit: "on", sshOpen: false });
    expect(s.web()).toEqual([`${RANGES.join(" ")} 203.0.113.7/32`, RANGES.join(" ")]);
    expect(steps(s.log)).toEqual(["apply", "follow", "plan", "apply", "check proxy"]);
    expect(s.now().webSelf).toBe("");
  });

  it("needs no address of its own while remote access is on", async () => {
    const s = world([limited()]);
    await s.rest();
    await redeploy(s, { size: "s-4vcpu-8gb" });
    expect(s.web()).toEqual([RANGES.join(" "), RANGES.join(" ")]);
  });

  it.each<[string, Partial<SettingsInput>]>([
    ["the proxy goes", { dnsHost: { ...ZONE, proxied: false } }],
    ["the record goes to another provider", { dnsHost: { provider: "hetzner", zone: ZONE.zone, proxied: false } }],
    ["the user writes the record", { dnsHost: null }],
    ["the limit goes", { onlyCloudflare: false }],
  ])("opens before the record changes when %s", async (_what, over) => {
    const s = world([limited()]);
    s.secrets.set("one", { ...s.secrets.get("one"), dns: { cloudflare: { provider: "cloudflare", token: DNS_TOKEN }, hetzner: { provider: "hetzner", token: DNS_TOKEN } } });
    await s.rest();
    await redeploy(s, over);
    expect(s.web()).toEqual([""]);
    expect(s.now().webLimit).toEqual([]);
    const at = s.log.findIndex((l) => l.startsWith("dns "));
    if (at >= 0) expect(s.log.indexOf("apply")).toBeLessThan(at);
  });

  it("opens for a new name, and closes again once that one works", async () => {
    const s = world([limited()]);
    await s.rest();
    expect((await redeploy(s, { domain: "wiki.example.com" })).webLimit).toBe("on");
    expect(s.web()).toEqual(["", RANGES.join(" ")]);
    expect(steps(s.log).filter((l) => !l.startsWith("dns"))).toEqual(["apply", "follow", "settled", "plan", "apply", "check proxy"]);
  });

  it("opens when the site answers here but not through the proxy", async () => {
    const s = world([limited()]);
    await s.rest();
    s.state.opens = [false];
    expect(await redeploy(s, { size: "s-4vcpu-8gb" })).toMatchObject({ webLimit: "off", problem: { title: expect.stringContaining("everyone can connect") } });
  });

  it("can be limited after an update brought the configuration for it", async () => {
    const s = world([live({ settings: wanted({ onlyCloudflare: false }) })], { releaseCommit: NEWER });
    s.state.limitable = false;
    s.deps.store.refreshTemplates = async () => { s.state.limitable = true; };
    expect(await s.rest()).toMatchObject({ webLimit: "unavailable", releaseCommit: COMMIT });
    await s.manager.upgrade("one");
    await s.rest();
    await s.manager.apply("one");
    expect((await s.rest()).webLimit).toBe("off");
    expect(await s.manager.setWebLimit("one", true)).toEqual({ ok: true, value: null });
    expect((await s.rest()).webLimit).toBe("on");
  });
});

describe("a limited server at rest", () => {
  it("says when the name has left Cloudflare, and when Cloudflare has new addresses", async () => {
    const left = world([limited()]);
    left.state.lead = "elsewhere";
    expect((await left.rest()).webLimit).toBe("bypassed");
    const grown = world([limited()]);
    grown.state.ranges = [...RANGES, "198.41.128.0/17"];
    expect((await grown.rest()).webLimit).toBe("outdated");
    for (const s of [left, grown]) expect(s.runs).toEqual([]);

    expect((await grown.manager.setWebLimit("one", true)).ok).toBe(true);
    expect((await grown.rest()).webLimit).toBe("on");
    expect(grown.now().webLimit).toEqual(grown.state.ranges);
    expect(grown.log).not.toContain("settled");
  });

  it("keeps looking while the app is open", async () => {
    const s = world([limited()]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect((await s.rest()).webLimit).toBe("on");
      s.state.lead = "elsewhere";
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      expect((await s.view()).webLimit).toBe("bypassed");
      // One lookup that failed does not make it right again.
      s.state.lead = "unknown";
      await s.manager.setWebLimit("one", true);
      expect((await s.rest()).webLimit).toBe("bypassed");
      s.state.lead = "proxy";
      await s.manager.setWebLimit("one", true);
      expect((await s.rest()).webLimit).toBe("on");
      expect(s.runs).toEqual([]);
      await s.manager.shutdown();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["an edit", "a new connection", "a failed plan"])("uses the server's own configuration again once an update was left by %s", async (how) => {
    const s = world([live({ settings: wanted({ onlyCloudflare: false }) })], { releaseCommit: NEWER });
    // Only the newer release knows the limit.
    s.state.limitable = false;
    s.deps.store.refreshTemplates = async () => { s.state.limitable = true; };
    s.deps.store.settleTemplates = async (id) => { s.state.limitable = s.saved.get(id)!.releaseCommit === NEWER; };
    await s.rest();
    const plan = s.deps.terraform.plan;
    if (how === "a failed plan") s.deps.terraform.plan = async () => { throw new DeployError({ title: "Refused.", hint: "" }); };
    await s.manager.upgrade("one");
    expect(await s.rest()).toMatchObject({ stage: how === "a failed plan" ? "failed" : "review" });
    s.deps.terraform.plan = plan;
    if (how === "an edit") await s.manager.saveSettings("one", wanted({ onlyCloudflare: false, size: "s-4vcpu-8gb" }));
    if (how !== "an edit") await s.manager.connect("one", { target: "digitalocean", token: "t" }, false);
    expect(await s.rest()).toMatchObject({ stage: "ready", webLimit: "unavailable", canLimitWeb: true });
    expect(problem(await s.manager.setWebLimit("one", true))).toContain("needs an update");
    expect(s.now().webLimit).toEqual([]);
    // The update itself is still wanted, and gets the newer configuration again.
    await s.manager.plan("one");
    await s.rest();
    expect(s.state.limitable).toBe(true);
    await s.manager.apply("one");
    expect(await s.rest()).toMatchObject({ webLimit: "off", releaseCommit: NEWER });
  });

  it("deletes with the server's own configuration, and keeps it when that fails", async () => {
    const s = world([live({ settings: wanted({ onlyCloudflare: false }) })], { releaseCommit: NEWER });
    s.state.limitable = false;
    s.deps.store.refreshTemplates = async () => { s.state.limitable = true; };
    s.deps.store.settleTemplates = async () => { s.state.limitable = false; };
    const used: boolean[] = [];
    s.deps.terraform.destroy = async () => { used.push(s.state.limitable); throw new DeployError({ title: "Offline.", hint: "" }); };
    await s.rest();
    await s.manager.upgrade("one");
    expect((await s.rest()).stage).toBe("review");
    await s.manager.destroy("one", DOMAIN);
    expect(await s.rest()).toMatchObject({ stage: "ready", webLimit: "unavailable" });
    expect(used).toEqual([false]);
  });

  it("tells the window that it waits again after a new connection", async () => {
    const s = world([live()]);
    s.deps.terraform.plan = async () => { throw new DeployError({ title: "Expired.", hint: "" }); };
    expect((await s.rest()).webLimit).toBe("stuck");
    s.deps.finisher.settledBehindProxy = (_domain, signal) => new Promise((_done, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const seen: unknown[] = [];
    const { onChange } = s.deps;
    s.deps.onChange = (view) => { seen.push(view.webLimit); onChange(view); };
    await s.manager.connect("one", { target: "digitalocean", token: "t" }, false);
    expect(seen.at(-1)).toBe("waiting");
    await s.manager.shutdown();
  });

  it("can be opened after an update was planned and left", async () => {
    const s = world([limited()], { releaseCommit: NEWER });
    const settled = vi.fn(async () => { s.state.plan = FIREWALL; });
    s.deps.store.settleTemplates = settled;
    await s.rest();
    s.state.plan = [...FIREWALL, change("digitalocean_droplet", "replace")];
    await s.manager.upgrade("one");
    expect((await s.rest()).stage).toBe("review");
    await s.manager.discardPlan("one");
    await s.rest();
    expect(settled).toHaveBeenCalledWith("one");
    expect((await s.manager.setWebLimit("one", false)).ok).toBe(true);
    expect((await s.view()).webLimit).toBe("off");
  });

  it("says nothing it does not know", async () => {
    const s = world([limited()]);
    s.state.lead = "unknown";
    s.state.ranges = null;
    expect((await s.rest()).webLimit).toBe("on");
  });

  it("keeps the limit when remote access changes", async () => {
    const s = world([limited()]);
    await s.rest();
    for (const open of [false, true]) expect((await s.manager.setSsh("one", open)).ok).toBe(true);
    expect(s.web()).toEqual([RANGES.join(" "), RANGES.join(" ")]);
    expect(s.now().webLimit).toEqual(RANGES);
  });

  it("opens to everyone when asked, and stays open", async () => {
    const s = world([limited()]);
    await s.rest();
    expect(await s.manager.setWebLimit("one", false)).toEqual({ ok: true, value: null });
    expect(await s.rest()).toMatchObject({ stage: "ready", webLimit: "off", settings: { onlyCloudflare: false } });
    expect(s.web()).toEqual([""]);
  });

  it("does not say that it is open when opening failed", async () => {
    const s = world([limited()]);
    await s.rest();
    s.deps.terraform.apply = async () => { throw new DeployError({ title: "Refused.", hint: "" }); };
    expect((await s.manager.setWebLimit("one", false)).ok).toBe(false);
    expect((await s.view()).webLimit).toBe("opening");
  });

  it("can be opened while the site does not come up", async () => {
    const s = world([limited({ ready: false })]);
    s.deps.finisher.follow = async () => { throw new DeployError({ title: "No answer.", hint: "Look." }); };
    const view = await s.rest();
    expect(view.stage).toBe("failed");
    expect(view.error?.hint).toContain('"Open to everyone"');
    expect((await s.manager.setWebLimit("one", false)).ok).toBe(true);
    expect(s.now().webLimit).toEqual([]);
  });

  it("is not for a site without the proxy, nor for the user's own server", async () => {
    const plain = world([record()]);
    expect(problem(await plain.manager.setWebLimit("one", true))).toContain("does not go through");
    const server = world([record({ target: "server", server: { host: "a.example.com", port: 22, user: "root" }, accountId: null })]);
    for (const on of [true, false]) expect(problem(await server.manager.setWebLimit("one", on))).toContain("yours to manage");
  });
});
