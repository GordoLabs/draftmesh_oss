import { answerErrors, DRAFTMESH } from "../../src/products";
import { describe, expect, it, vi } from "vitest";
import type { Credentials, Result } from "../../src/shared/contract";
import { DeployError, NothingFoundError, type DeploymentRecord } from "../../src/shared/internal";
import {
  change, COMMIT, DOMAIN, gate, input, NEWER, PRIVATE_KEY, record, REPOSITORY, SETUP_URL, setup, TOKEN, update, TRACKER, TRACKER_REPOSITORY,
} from "./fakes";

const cloud = (token = TOKEN): Credentials => ({ target: "digitalocean", token });
const server = (over: object = {}): Credentials => ({
  target: "server", host: "203.0.113.60", port: 22, user: "root", auth: { kind: "password", password: "fake-password" }, ...over,
});
/** Flags of a record nothing was made for yet. */
const NOTHING = { hasResources: false, applied: false, everApplied: false, deployedDns: null, ready: false, outputs: null, sshCidr: "" };
const VANISHED = new NothingFoundError({ title: "Nothing was found.", hint: "Look in the console." });
const OWN = { target: "server" as const, server: { host: "a.example.com", port: 22, user: "root" }, sshCidr: "", accountId: null };
const problem = (r: Result<unknown>): string => (r.ok ? "" : `${r.error.title} ${r.error.hint}`);
const boom = (title: string, detail?: string): DeployError => new DeployError({ title, hint: "Try again.", detail });

async function deploy(s: ReturnType<typeof setup>, id: string): Promise<void> {
  expect(await s.manager.plan(id)).toEqual({ ok: true, value: null });
  await s.manager.idle(id);
  expect(await s.manager.apply(id)).toEqual({ ok: true, value: null });
  await s.manager.idle(id);
}

/** A new deployment, connected and configured. */
async function draft(s: ReturnType<typeof setup>): Promise<string> {
  const created = await s.manager.create("digitalocean");
  if (!created.ok) throw new Error("create failed");
  const { id } = created.value;
  await s.manager.connect(id, cloud(), false);
  expect((await s.manager.saveSettings(id, input())).ok).toBe(true);
  return id;
}

describe("a new deployment", () => {
  it("starts with defaults and a free name per target", async () => {
    const { manager } = setup();
    const [a, b, c] = await Promise.all([manager.create("aws"), manager.create("aws"), manager.create("gcp")]);
    expect([a, b, c].map((r) => r.ok && r.value.settings.name)).toEqual(["draftmesh", "draftmesh-2", "draftmesh"]);
    expect(a.ok && a.value).toMatchObject({
      stage: "draft", hasResources: false, credentials: "missing", releaseCommit: COMMIT, upgradeAvailable: false,
      settings: { diskGb: 20, signIn: { kind: "builtin" }, image: { kind: "release" } },
    });
  });

  it("goes from plan to ready, saving that resources exist before Terraform makes any", async () => {
    const s = setup();
    const id = await draft(s);
    await s.manager.plan(id);
    await s.manager.idle(id);
    expect(await s.view(id)).toMatchObject({
      stage: "review", hasResources: false,
      review: {
        create: [{ label: "Documents disk", count: 1 }, { label: "Server", count: 1 }, { label: "Firewall", count: 1 }],
        change: [], remove: [], replacesMachine: false, monthlyUsd: 24, pricingUrl: null,
      },
    });
    expect(s.runs[0]!.vars).toMatchObject({ ssh: "203.0.113.7/32", prepared: true });
    s.log.length = 0;
    await s.manager.apply(id);
    await s.manager.idle(id);
    expect(s.log.slice(0, 5)).toEqual([
      "save resources=true applied=false ready=false ssh=203.0.113.7/32",
      "apply",
      "save resources=true applied=true ready=false ssh=203.0.113.7/32",
      "follow",
      expect.stringContaining("save"),
    ]);
    expect(s.saved.get(id)).toMatchObject({ applied: true, ready: true, hostKey: "SHA256:new", outputs: { publicIp: "203.0.113.50" } });
    expect(await s.view(id)).toMatchObject({ stage: "ready", sshOpen: true, url: `https://${DOMAIN}`, finishing: { setupLinkReady: true } });
  });

  it("does not call Terraform when the record cannot be saved first", async () => {
    const s = setup();
    const id = await draft(s);
    await s.manager.plan(id);
    await s.manager.idle(id);
    s.deps.store.save = async () => { throw new Error("disk full"); };
    await s.manager.apply(id);
    await s.manager.idle(id);
    expect(s.log).not.toContain("apply");
    expect(await s.view(id)).toMatchObject({ stage: "failed", hasResources: false });
  });

  it("keeps hasResources after a failed apply, marks the step and redacts secrets", async () => {
    const s = setup();
    const id = await draft(s);
    s.deps.terraform.apply = async (_run, onEvent) => {
      onEvent({ kind: "start", address: "digitalocean_volume.this", action: "create", message: "" });
      onEvent({ kind: "done", address: "digitalocean_volume.this", action: "create", elapsedSeconds: 12, message: "" });
      onEvent({ kind: "start", address: "digitalocean_droplet.this", action: "create", message: "" });
      throw boom("The deployment did not finish.", `token ${TOKEN} key ${PRIVATE_KEY}`);
    };
    await deploy(s, id);
    const view = await s.view(id);
    expect(view).toMatchObject({ stage: "failed", hasResources: true, error: { title: "The deployment did not finish.", detail: "token [hidden] key [hidden]" } });
    expect(view.progress).toEqual([
      { id: "documents-disk", label: "Documents disk", state: "done", note: "12 s" },
      { id: "server", label: "Server", state: "failed" },
      { id: "firewall", label: "Firewall", state: "pending" },
    ]);
    expect(problem(await s.manager.forget(id))).toContain("still has a server");
  });

  it("turns an unknown exception into a generic error without a stack", async () => {
    const s = setup();
    const id = await draft(s);
    s.deps.terraform.plan = async () => { throw new TypeError("x is not a function"); };
    await s.manager.plan(id);
    await s.manager.idle(id);
    const { error } = await s.view(id);
    expect(error).toEqual({ title: "Something unexpected went wrong.", hint: expect.any(String), detail: "x is not a function" });
  });

  it("refuses to plan without credentials or with incomplete settings, and to apply without a review", async () => {
    const s = setup();
    const created = await s.manager.create("digitalocean");
    const id = created.ok ? created.value.id : "";
    expect(problem(await s.manager.plan(id))).toContain("not connected");
    await s.manager.connect(id, cloud(), false);
    s.state.fields = { domain: "Enter the web address." };
    expect(await s.manager.plan(id)).toMatchObject({ ok: false, fields: { domain: "Enter the web address." } });
    expect(await s.manager.saveSettings(id, input())).toMatchObject({ ok: false, fields: { domain: "Enter the web address." } });
    expect(problem(await s.manager.apply(id))).toContain("Review the changes first");
    expect(s.log).not.toContain("plan");
    expect(await s.manager.forget(id)).toEqual({ ok: true, value: null });
    expect(s.removed).toEqual([id]);
  });

  it("drops a reviewed plan when the settings change", async () => {
    const s = setup();
    const id = await draft(s);
    await s.manager.plan(id);
    await s.manager.idle(id);
    await s.manager.saveSettings(id, input({ diskGb: 50 }));
    expect(s.log.at(-1)).toBe("discard");
    expect(await s.view(id)).toMatchObject({ stage: "draft", review: null, settings: { diskGb: 50 } });
    expect((await s.manager.apply(id)).ok).toBe(false);
  });
});

describe("one operation at a time", () => {
  it("refuses a second call while the first runs, even in the same tick", async () => {
    const s = setup();
    const id = await draft(s);
    const [a, b] = await Promise.all([s.manager.plan(id), s.manager.plan(id)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    await s.manager.idle(id);

    const hold = gate();
    s.deps.terraform.apply = () => hold.wait;
    await s.manager.apply(id);
    expect(s.manager.critical()).toBe(true);
    for (const call of [
      s.manager.plan(id), s.manager.apply(id), s.manager.destroy(id, DOMAIN), s.manager.setSsh(id, true),
      s.manager.saveSettings(id, input()), s.manager.connect(id, cloud(), false), s.manager.forget(id),
    ]) expect(problem(await call)).toContain("busy");
    hold.open();
    await s.manager.idle(id);
    expect(s.manager.critical()).toBe(false);
  });

  it("aborts what runs on shutdown and refuses anything new", async () => {
    const s = setup();
    const id = await draft(s);
    s.deps.terraform.plan = ({ signal }) => new Promise((_done, reject) => signal!.addEventListener("abort", () => reject(boom("Stopped."))));
    await s.manager.plan(id);
    await vi.waitFor(async () => expect((await s.view(id)).progress[2]!.state).toBe("active"));
    await s.manager.shutdown();
    expect(problem(await s.manager.plan(id))).toContain("closing");
  });
});

describe("connect", () => {
  it("refuses another account once resources exist, and keeps the old credentials", async () => {
    const s = setup([record()]);
    s.state.account = { accountId: "id-other", accountLabel: "Someone else" };
    expect(problem(await s.manager.connect("one", cloud("other-fake-token"), false))).toMatch(/different account.*"Acme"/);
    expect(s.secrets.get("one")!.credentials).toEqual(cloud());
    s.state.account = { accountId: "id-acme", accountLabel: "Acme" };
    expect(await s.manager.connect("one", cloud(), false)).toEqual({ ok: true, value: { kind: "connected", accountLabel: "Acme" } });
  });

  it("redacts a token that was refused, and refuses to remember without a safe place", async () => {
    const s = setup([], { canRemember: () => false });
    const created = await s.manager.create("digitalocean");
    const id = created.ok ? created.value.id : "";
    expect(problem(await s.manager.connect(id, cloud(), true))).toContain("cannot store");
    s.deps.targets.digitalocean.verify = async () => { throw boom("Not accepted.", "Bearer other-fake-token"); };
    expect(await s.manager.connect(id, cloud("other-fake-token"), false)).toMatchObject({ ok: false, error: { detail: "Bearer [hidden]" } });
  });

  it("keeps a picked key file usable until it was accepted", async () => {
    const s = setup();
    const created = await s.manager.create("gcp");
    const id = created.ok ? created.value.id : "";
    const verify = s.deps.targets.gcp.verify;
    s.deps.targets.gcp.verify = async () => { throw boom("Not accepted."); };
    await s.manager.connect(id, { target: "gcp", keyFileRef: "r" }, false);
    expect(s.released).toEqual([]);
    s.deps.targets.gcp.verify = verify;
    await s.manager.connect(id, { target: "gcp", keyFileRef: "r" }, false);
    expect(s.released).toEqual(["r"]);
    expect(s.secrets.get(id)!.credentials).toEqual({ target: "gcp", serviceAccountJson: "{}" });
  });

  it("onboards a server: fingerprint first, then the address and key are recorded", async () => {
    const s = setup();
    const created = await s.manager.create("server");
    const id = created.ok ? created.value.id : "";
    expect(await s.manager.connect(id, server(), false)).toEqual({ ok: true, value: { kind: "confirmHostKey", fingerprint: "SHA256:shown" } });
    expect((await s.view(id)).credentials).toBe("missing");
    await s.manager.connect(id, server({ acceptedFingerprint: "SHA256:shown" }), false);
    expect(s.saved.get(id)).toMatchObject({ server: { host: "203.0.113.60", port: 22, user: "root" }, hostKey: "SHA256:shown" });
    expect((await s.view(id)).credentials).toBe("remembered");
    expect(JSON.stringify([...s.saved.values()])).not.toContain("fake-password");
  });

  it("refuses another host once a server is set up, and a host another deployment uses", async () => {
    const mine = { target: "server" as const, server: { host: "a.example.com", port: 22, user: "root" } };
    const s = setup([record(mine), record({ id: "two", target: "server", hasResources: false, applied: false, ready: false })]);
    expect(problem(await s.manager.connect("one", server(), false))).toContain("different server");
    expect(problem(await s.manager.connect("two", server({ host: "A.example.com" }), false))).toContain("already runs");
  });
});

describe("changing a deployment that exists", () => {
  it("refuses what would strand the machine and allows the rest", async () => {
    const s = setup([record({ settings: input({ dnsZone: "example.com" }) })]);
    const refused = await s.manager.saveSettings("one", input({ name: "other", region: "ams3", zone: "b", diskGb: 40 }));
    expect(Object.keys(refused.ok ? {} : refused.fields!).sort()).toEqual(["diskGb", "name", "region", "zone"]);
    const allowed = input({ domain: "wiki.example.com", size: "s-4vcpu-8gb", image: { kind: "custom", image: "registry.example.com/x:1" } });
    expect(await s.manager.saveSettings("one", allowed)).toMatchObject({ ok: true, value: { settings: allowed } });
  });

  it("records the new settings only when their plan is applied", async () => {
    const s = setup([record()]);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com", clientSecret: "new-fake-secret" }));
    expect(s.saved.get("one")!.settings).toEqual(input());
    s.state.plan = [change("digitalocean_droplet", "replace")];
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "review", review: { replacesMachine: true, change: [{ label: "Server", count: 1 }] } });
    await s.manager.discardPlan("one");
    expect(await s.view()).toMatchObject({ stage: "ready", settings: { domain: DOMAIN, diskGb: 20 }, hasClientSecret: false });
    expect(s.log).not.toContain("set client secret");

    await s.manager.saveSettings("one", input({ domain: "wiki.example.com" }));
    s.deps.finisher.follow = async () => { throw boom("No certificate."); };
    await deploy(s, "one");
    expect(s.saved.get("one")).toMatchObject({ settings: { domain: "wiki.example.com" }, hostKey: null, ready: false });
  });

  it("does not open SSH again by itself, and refreshes the address when it is open", async () => {
    const s = setup([record({ sshCidr: "" }), record({ id: "two" })]);
    s.state.ip = "198.51.100.9";
    for (const id of ["one", "two"]) {
      await s.manager.plan(id);
      await s.manager.idle(id);
    }
    expect(s.runs.map((r) => r.vars.ssh)).toEqual(["", "198.51.100.9/32"]);
  });

  it("skips an empty review", async () => {
    const s = setup([record()]);
    s.state.plan = [];
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "ready", review: null });
    expect(s.log).not.toContain("apply");
  });

  it("completes an apply that was cut short after its last resource", async () => {
    const s = setup([record({ applied: false, ready: false, outputs: null })]);
    expect(await s.view()).toMatchObject({ stage: "failed", hasResources: true, error: { hint: expect.stringContaining("in your account") } });
    s.state.plan = [];
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(s.log).toContain("apply");
    expect(await s.view()).toMatchObject({ stage: "ready" });
    expect(s.saved.get("one")!.outputs!.publicIp).toBe("203.0.113.50");
  });

  it("asks for a client secret this computer has lost, once", async () => {
    const oidc = { signIn: { kind: "oidc" as const, issuer: "https://id.example.com", clientId: "x", name: "" } };
    const s = setup([record({ settings: input(oidc) })]);
    const lost = await s.manager.plan("one");
    expect(lost).toMatchObject({ ok: false, fields: { clientSecret: expect.any(String) } });
    expect((await s.manager.setSsh("one", false)).ok).toBe(false);
    expect(s.log).not.toContain("plan");
    await s.manager.saveSettings("one", input({ ...oidc, clientSecret: "new-fake-secret" }));
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(s.runs[0]!.env.TF_VAR_extra_env).toBe('{"SECRET":"new-fake-secret"}');
    expect(JSON.stringify(s.runs[0]!.vars)).not.toContain("new-fake-secret");
    expect(s.runs[0]!.redact).toEqual(expect.arrayContaining(["new-fake-secret", TOKEN, PRIVATE_KEY]));
    expect(JSON.stringify(s.views)).not.toContain("new-fake-secret");
  });

  it("goes back to ready after a plan that failed", async () => {
    const s = setup([record()]);
    s.deps.terraform.plan = async () => { throw boom("Expired."); };
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect((await s.view()).stage).toBe("failed");
    await s.manager.connect("one", cloud(), false);
    expect(await s.view()).toMatchObject({ stage: "ready", error: null });
  });
});

describe("finishing", () => {
  it("never shows the setup link outside main", async () => {
    const s = setup();
    s.deps.finisher.follow = async ({ onUpdate }) => {
      onUpdate(update({ installLines: [`Open ${SETUP_URL} to start`] }));
      throw boom("The site did not answer.", `log: ${SETUP_URL}`);
    };
    const id = await draft(s);
    await deploy(s, id);
    const view = await s.view(id);
    expect(view).toMatchObject({ stage: "failed", finishing: { setupLinkReady: true, install: { lines: ["Open [setup link hidden] to start"] } } });
    expect(JSON.stringify([s.views, view, [...s.saved.values()], s.log])).not.toContain("one-time-value");
    await s.manager.openSetupLink(id);
    expect(s.opened).toEqual([SETUP_URL]);
  });

  it("refuses a setup link to anywhere but the site, and forgets a used one", async () => {
    const s = setup([record({ ready: false })]);
    s.deps.finisher.follow = async ({ onUpdate }) => onUpdate(update({ setupUrl: `https://${DOMAIN}.evil.example/auth/setup?token=x` }));
    await s.manager.idle("one");
    expect((await s.manager.openSetupLink("one")).ok).toBe(false);
    await s.manager.renewSetupLink("one");
    expect((await s.view()).finishing!.setupLinkReady).toBe(true);
    s.deps.finisher.setupLink = async () => "http://docs.example.com/auth/setup?token=x";
    expect((await s.manager.renewSetupLink("one")).ok).toBe(false);
    expect((await s.manager.openSetupLink("one")).ok).toBe(false);
    s.deps.finisher.setupLink = async () => null;
    expect(problem(await s.manager.renewSetupLink("one"))).toContain("already has an owner");
    expect(await s.manager.openSite("one")).toEqual({ ok: true, value: null });
    expect(s.opened).toEqual([`https://${DOMAIN}/`]);
  });

  it("continues by itself after a restart, and with resume after a failure", async () => {
    const s = setup([record({ ready: false })], {});
    const { follow } = s.deps.finisher;
    let fail = true;
    s.deps.finisher.follow = async (i) => (fail ? Promise.reject(boom("Timed out.")) : follow(i));
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", error: { title: "Timed out." } });
    fail = false;
    expect((await s.manager.resume("one")).ok).toBe(true);
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "ready", error: null });
    expect((await s.manager.resume("one")).ok).toBe(false);
  });

  it("names the button to press when the user's address has changed", async () => {
    const s = setup([record({ ready: false })]);
    s.state.ip = "198.51.100.9";
    s.deps.finisher.follow = async () => { throw boom("Could not sign in to the server."); };
    await s.manager.idle("one");
    expect((await s.view()).error!.hint).toContain('"Allow this computer"');
  });

  it("does not hold up other work: opening SSH stops and restarts it", async () => {
    const s = setup([record({ ready: false })]);
    let follows = 0;
    s.deps.finisher.follow = ({ signal }) => {
      follows += 1;
      return new Promise((_done, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    await vi.waitFor(() => expect(follows).toBe(1));
    expect((await s.view()).stage).toBe("finishing");
    s.state.plan = [change("digitalocean_firewall", "update")];
    s.state.ip = "198.51.100.9";
    expect(await s.manager.setSsh("one", true)).toEqual({ ok: true, value: null });
    await vi.waitFor(() => expect(follows).toBe(2));
    expect(await s.view()).toMatchObject({ stage: "finishing", error: null });
    expect(s.saved.get("one")!.sshCidr).toBe("198.51.100.9/32");
    await s.manager.shutdown();
  });

  it("pins the first host key for the connections that follow", async () => {
    const s = setup([record({ ready: false, hostKey: null })]);
    const seen: (string | null)[] = [];
    s.deps.finisher.follow = async ({ ssh }) => {
      seen.push(ssh.hostKey);
      ssh.onHostKey?.("SHA256:first");
      ssh.onHostKey?.("SHA256:second");
      seen.push(ssh.hostKey);
    };
    await s.manager.idle("one");
    expect(seen).toEqual([null, "SHA256:first"]);
    expect(s.saved.get("one")!.hostKey).toBe("SHA256:first");
  });
});

describe("setSsh", () => {
  it("closes SSH without a review when only the firewall changes", async () => {
    const s = setup([record()]);
    s.state.plan = [change("digitalocean_firewall", "update")];
    expect((await s.manager.setSsh("one", false)).ok).toBe(true);
    expect(s.log).toEqual(["plan", "apply", "save resources=true applied=true ready=true ssh=closed"]);
    expect(await s.view()).toMatchObject({ stage: "ready", sshOpen: false });
    expect(problem(await s.manager.renewSetupLink("one"))).toContain('"Allow this computer"');
  });

  it.each([
    [[change("digitalocean_firewall", "update"), change("digitalocean_droplet", "replace")]],
    [[change("aws_security_group", "replace")]],
  ])("refuses when anything else would change", async (plan) => {
    const s = setup([record()]);
    s.state.plan = plan;
    expect(problem(await s.manager.setSsh("one", false))).toContain("more than the firewall");
    expect(s.log).toEqual(["plan", "discard"]);
    expect(await s.view()).toMatchObject({ stage: "ready", sshOpen: true, error: null });
  });

  it("still says open when closing failed", async () => {
    const s = setup([record()]);
    s.state.plan = [change("digitalocean_firewall", "update")];
    s.deps.terraform.apply = async () => { throw boom("Refused."); };
    expect((await s.manager.setSsh("one", false)).ok).toBe(false);
    expect(await s.view()).toMatchObject({ stage: "ready", sshOpen: true });
  });

  it("is not for the user's own server, nor during a review", async () => {
    const s = setup([record({ target: "server", server: { host: "a.example.com", port: 22, user: "root" } }), record({ id: "two" })]);
    expect((await s.manager.setSsh("one", true)).ok).toBe(false);
    await s.manager.plan("two");
    await s.manager.idle("two");
    expect(problem(await s.manager.setSsh("two", true))).toContain("reviewed changes");
  });
});

describe("upgrade", () => {
  it("is refused on the same release, and moves a draft along by itself", async () => {
    const s = setup([record()]);
    expect((await s.manager.upgrade("one")).ok).toBe(false);
    const old = setup([record({ hasResources: false, applied: false, ready: false })], { releaseCommit: NEWER });
    expect(await old.view()).toMatchObject({ releaseCommit: NEWER, upgradeAvailable: false });
    expect(old.log).toContain("refresh templates");
  });

  it("keeps the old release until applied, also when the plan is discarded", async () => {
    const s = setup([record()], { releaseCommit: NEWER });
    expect((await s.view()).upgradeAvailable).toBe(true);
    s.state.plan = [change("digitalocean_droplet", "replace")];
    await s.manager.upgrade("one");
    await s.manager.idle("one");
    expect(s.log).toEqual(["refresh templates", "plan"]);
    expect(s.runs[0]!.vars.commit).toBe(NEWER);
    await s.manager.discardPlan("one");
    expect(s.saved.get("one")!.releaseCommit).toBe(COMMIT);
    expect(await s.view()).toMatchObject({ stage: "ready", upgradeAvailable: true });

    // The refreshed templates would replace the machine, so a firewall change is not possible yet.
    expect(problem(await s.manager.setSsh("one", false))).toContain("such as an update");
    expect(s.runs[1]!.vars.commit).toBe(COMMIT);

    await s.manager.upgrade("one");
    await s.manager.idle("one");
    await s.manager.apply("one");
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ releaseCommit: NEWER, ready: true, hostKey: "SHA256:new" });
    expect((await s.view()).upgradeAvailable).toBe(false);
  });
});

describe("the source", () => {
  const FORK = "https://github.example.com/team/draftmesh";
  const FORK_TOKEN = "fake-repository-token";
  const token = (s: ReturnType<typeof setup>, run: number) => s.runs[run]!.env.TF_VAR_git_token;

  it("shows a new commit as an update, on every server", async () => {
    const s = setup([record(), record({ id: "two" })]);
    await s.manager.list();
    s.state.source.found = NEWER;
    expect(await s.manager.checkSource()).toMatchObject({ commit: NEWER });
    expect(s.views.slice(-2).map((v) => [v.id, v.releaseCommit, v.upgradeAvailable])).toEqual([["one", COMMIT, true], ["two", COMMIT, true]]);
  });

  it("moves a server to another repository with its next update, and no sooner", async () => {
    const s = setup([record()]);
    s.state.source.found = NEWER;
    expect(await s.manager.saveSource({ repository: FORK, branch: "stable", token: FORK_TOKEN })).toMatchObject({ ok: true, value: { token: "saved" } });
    expect(JSON.stringify([await s.manager.source(), s.views])).not.toContain(FORK_TOKEN);
    expect(await s.view()).toMatchObject({ repository: REPOSITORY, releaseCommit: COMMIT, upgradeAvailable: true });

    // A change of the firewall leaves everything else as the server was set up.
    s.state.plan = [change("digitalocean_firewall", "update")];
    expect((await s.manager.setSsh("one", false)).ok).toBe(true);
    expect(token(s, 0)).toBeUndefined();

    s.state.plan = [change("digitalocean_droplet", "replace")];
    await s.manager.upgrade("one");
    await s.manager.idle("one");
    expect(token(s, 1)).toBe(FORK_TOKEN);
    expect(s.runs[1]!.redact).toContain(FORK_TOKEN);
    expect(JSON.stringify(s.runs[1]!.vars)).not.toContain(FORK_TOKEN);
    expect(s.saved.get("one")).toMatchObject({ repository: REPOSITORY, privateRepository: false });
    await s.manager.apply("one");
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ repository: FORK, branch: "stable", releaseCommit: NEWER, privateRepository: true });
    expect(JSON.stringify(s.saved.get("one"))).not.toContain(FORK_TOKEN);
    expect(s.secrets.get("one")!.gitToken).toBe(FORK_TOKEN);
  });

  it("keeps a server's token through a change of the firewall, and takes the newer one for a deployment", async () => {
    const s = setup([record({ repository: FORK, privateRepository: true })]);
    Object.assign(s.secrets.get("one")!, { gitToken: "fake-old-token" });
    Object.assign(s.state.source, { repository: FORK, token: FORK_TOKEN });
    s.state.plan = [change("digitalocean_firewall", "update")];
    await s.manager.setSsh("one", false);
    expect(token(s, 0)).toBe("fake-old-token");
    s.state.plan = [change("digitalocean_droplet", "replace")];
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(token(s, 1)).toBe(FORK_TOKEN);
    expect(s.secrets.get("one")!.gitToken).toBe("fake-old-token");
  });

  it("plans nothing without the token a server needs", async () => {
    const s = setup([record({ repository: FORK, privateRepository: true })]);
    expect(problem(await s.manager.plan("one"))).toContain("access token");
    Object.assign(s.state.source, { repository: FORK, lost: true });
    expect(problem(await s.manager.plan("one"))).toContain("No token");
    expect(s.log).toEqual([]);
    expect((await s.view()).stage).toBe("ready");
  });

  it("deploys a draft with the newest commit, and says so when there is none", async () => {
    const s = setup();
    const id = await draft(s);
    Object.assign(s.state.source, { commit: null });
    expect(problem(await s.manager.plan(id))).toContain("No commit");
    Object.assign(s.state.source, { commit: NEWER, repository: FORK });
    await deploy(s, id);
    expect(s.saved.get(id)).toMatchObject({ releaseCommit: NEWER, repository: FORK, ready: true });
  });

  it("does not read it for a custom image", async () => {
    const s = setup([record({ settings: input({ image: { kind: "custom", image: "registry.example.com/d:1" } }) })]);
    Object.assign(s.state.source, { commit: null, lost: true });
    expect((await s.manager.plan("one")).ok).toBe(true);
    await s.manager.idle("one");
  });
});

describe("a Deployer as a deployment", () => {
  it("has a name of its own, and goes the same way", async () => {
    const s = setup();
    const created = await s.manager.create("aws", "deployer");
    expect(created.ok && created.value).toMatchObject({ product: "deployer", settings: { name: "draftmesh-deployer", allowedNetworks: [], answers: {} } });
  });

  it("is not paid for when the repository can't build one", async () => {
    const s = setup([record({ ...NOTHING, product: "deployer" })]);
    s.state.hasDeployer = false;
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", hasResources: false, error: { title: expect.stringContaining("does not contain the Deployer") } });
    expect(s.runs).toEqual([]);
    // GitHub could not say, which is no reason to stop.
    s.state.hasDeployer = null;
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect((await s.view()).stage).toBe("review");
  });
});

it("a Deployer server never speaks of the reader's computer", async () => {
  const s = setup([record()], { edition: "server" });
  s.deps.finisher.setupLink = async () => { throw boom("This computer cannot sign in."); };
  s.state.ip = "203.0.113.99";
  const text = problem(await s.manager.renewSetupLink("one"));
  expect(text).toContain("The Deployer's server cannot sign in.");
  expect(text).toContain("Allow the Deployer");
  expect(text).not.toMatch(/this computer/i);
});

describe("destroy", () => {
  it("needs the exact address, then deletes, cleans up and leaves the list", async () => {
    const s = setup([record()]);
    for (const wrong of ["", "docs.example.co", "DOCS.example.com", `${DOMAIN} `]) {
      expect(problem(await s.manager.destroy("one", wrong))).toContain("does not match");
    }
    expect(s.log).toEqual([]);
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(s.log).toEqual([
      "discard", "save resources=true applied=false ready=true ssh=203.0.113.7/32", "destroy", "cleanup",
      "save resources=false applied=false ready=false ssh=closed", "remove folder",
    ]);
    expect(s.removed).toEqual(["one"]);
    expect(await s.manager.list()).toEqual([]);
    expect(s.views.at(-1)!.stage).toBe("removing");
  });

  it("keeps the record when it fails", async () => {
    const s = setup([record()]);
    s.deps.terraform.destroy = async (_run, _onEvent, beforeChange) => {
      await beforeChange(); 
      throw boom("Not everything could be removed.");
    };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", hasResources: true, canAbandon: false, error: { title: "Not everything could be removed." } });
    expect(s.saved.get("one")!.hasResources).toBe(true);
    expect(s.removed).toEqual([]);
  });

  it("stops the user's own server and never runs Terraform on it", async () => {
    const s = setup([record({ target: "server", server: { host: "a.example.com", port: 22, user: "root" } })]);
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(s.log).toContain("stop server");
    expect(s.log).not.toContain("destroy");
    expect(s.removed).toEqual(["one"]);
  });
});

describe("the account behind the sign-in details", () => {
  const OTHER = { accountId: "id-other", accountLabel: "Someone else" };

  it("is compared by its id, not by how it is named", async () => {
    const s = setup([record()]);
    s.state.account = { accountId: "id-acme", accountLabel: "Acme (new user)" };
    expect((await s.manager.connect("one", cloud(), false)).ok).toBe(true);
    expect(s.saved.get("one")).toMatchObject({ accountId: "id-acme", accountLabel: "Acme (new user)" });
    s.state.account = { accountId: "id-other", accountLabel: "Acme (new user)" };
    expect(problem(await s.manager.connect("one", cloud(), false))).toContain("different account");
  });

  it.each<[string, string, string, boolean]>([
    ["the same label", "Acme", "Acme", true],
    ["the same account number", "Account 123456789012 (user/a)", "Account 123456789012 (assumed-role/b/c)", true],
    ["another account number", "Account 123456789013 (user/a)", "Account 123456789012 (user/a)", false],
    ["another label", "Acme", "Someone else", false],
  ])("adopts the id for a record from before there were ids: %s", async (_what, accountLabel, now, same) => {
    const s = setup([record({ accountId: null, accountLabel })]);
    s.state.account = { accountId: "123456789012", accountLabel: now };
    expect((await s.manager.connect("one", cloud(), false)).ok).toBe(same);
    expect(s.saved.get("one")!.accountId).toBe(same ? "123456789012" : null);
    s.state.plan = [change("digitalocean_firewall", "update")];
    expect((await s.manager.setSsh("one", true)).ok).toBe(same);
    expect(s.log.includes("apply")).toBe(same);
  });

  it("is checked again before a plan, a firewall change and a delete", async () => {
    const s = setup([record()]);
    s.state.account = OTHER;
    expect(problem(await s.manager.setSsh("one", false))).toMatch(/different account.*"Acme".*"Someone else"/);
    expect(problem(await s.manager.destroy("one", DOMAIN))).toContain("different account");
    expect(await s.view()).toMatchObject({ stage: "ready", removalFailed: false });
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", error: { title: "This is a different account." } });
    expect(s.log).not.toContain("plan");
    expect(s.log).not.toContain("destroy");
    expect(s.saved.has("one")).toBe(true);
  });

  it("is checked again before an apply, also for a deployment that has nothing yet", async () => {
    const s = setup();
    const id = await draft(s);
    await s.manager.plan(id);
    await s.manager.idle(id);
    const { account } = s.state;
    s.state.account = OTHER;
    expect(problem(await s.manager.apply(id))).toMatch(/different account.*connect again/);
    expect(await s.view(id)).toMatchObject({ stage: "review", hasResources: false });
    expect(s.log).not.toContain("apply");
    s.state.account = account;
    expect((await s.manager.apply(id)).ok).toBe(true);
    await s.manager.idle(id);
    expect((await s.view(id)).stage).toBe("ready");
  });
});

describe("a server's identity", () => {
  const known = { ...OWN, server: { host: "203.0.113.60", port: 22, user: "root" }, hostKey: "SHA256:shown" };

  it("is not asked about again while it stays the same", async () => {
    const s = setup([record(known)]);
    expect(await s.manager.connect("one", server(), false)).toMatchObject({ ok: true, value: { kind: "connected" } });
    expect(s.saved.get("one")!.hostKey).toBe("SHA256:shown");
  });

  it("is shown beside the earlier one when it changed, and replaced only once confirmed", async () => {
    const s = setup([record({ ...known, hostKey: "SHA256:pinned" })]);
    expect(await s.manager.connect("one", server(), false)).toEqual({
      ok: true, value: { kind: "confirmHostKey", fingerprint: "SHA256:shown", previous: "SHA256:pinned" },
    });
    expect(s.saved.get("one")!.hostKey).toBe("SHA256:pinned");
    await s.manager.connect("one", server({ acceptedFingerprint: "SHA256:shown" }), false);
    expect(s.saved.get("one")!.hostKey).toBe("SHA256:shown");
  });

  it("says nothing about an earlier one at another port", async () => {
    const s = setup([record({ ...known, hostKey: "SHA256:pinned" })]);
    expect(await s.manager.connect("one", server({ port: 2222 }), false)).toEqual({ ok: true, value: { kind: "confirmHostKey", fingerprint: "SHA256:shown" } });
  });
});

describe("one deployment per server", () => {
  it("is checked again at plan and at apply, for drafts connected earlier", async () => {
    const s = setup(["one", "two", "three"].map((id) => record({ ...OWN, ...NOTHING, id })));
    s.state.plan = [change("terraform_data")];
    await s.manager.plan("two");
    await s.manager.idle("two");
    await deploy(s, "one");
    expect(problem(await s.manager.apply("two"))).toContain("already runs another deployment");
    expect(problem(await s.manager.plan("three"))).toContain("already runs another deployment");
    expect(s.log.filter((l) => l === "apply")).toHaveLength(1);
  });
});

describe("the documents disk", () => {
  it("has a fixed size once an apply finished", async () => {
    const s = setup([record({ applied: false, ready: false })]);
    expect((await s.view()).diskFixed).toBe(true);
    for (const diskGb of [10, 40]) expect(await s.manager.saveSettings("one", input({ diskGb }))).toMatchObject({ ok: false, fields: { diskGb: expect.any(String) } });
  });

  it("can have another size after a first apply the provider refused", async () => {
    const s = setup();
    const id = await draft(s);
    await s.manager.saveSettings(id, input({ diskGb: 1000 }));
    const { apply } = s.deps.terraform;
    s.deps.terraform.apply = async () => { throw boom("Over your limit."); };
    await deploy(s, id);
    expect(await s.view(id)).toMatchObject({ stage: "failed", hasResources: true, diskFixed: false, canDiscard: false });
    expect((await s.manager.saveSettings(id, input({ diskGb: 20 }))).ok).toBe(true);
    s.deps.terraform.apply = apply;
    await deploy(s, id);
    expect(s.saved.get(id)).toMatchObject({ settings: { diskGb: 20 }, everApplied: true, deployedDns: { domain: DOMAIN, dnsZone: "" } });
    expect(await s.view(id)).toMatchObject({ stage: "ready", diskFixed: true });
  });

  it.each([true, false])("knows the deployed address of a record from before it was kept (applied: %s)", async (applied) => {
    const s = setup([record({ applied, everApplied: applied, deployedDns: null, settings: input({ dnsZone: "example.com" }) })]);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com", dnsZone: "example.com" }));
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(s.state.prepared.at(-1)).toMatchObject({
      settings: { domain: "wiki.example.com" }, deployedDns: applied ? { domain: DOMAIN, dnsZone: "example.com" } : null,
    });
  });

  it("keeps the last deployed address while a later apply fails", async () => {
    const s = setup([record()]);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com" }));
    const { apply } = s.deps.terraform;
    let during: DeploymentRecord | undefined;
    s.deps.terraform.apply = async () => {
      during = structuredClone(s.saved.get("one"));
      throw boom("Refused.");
    };
    await deploy(s, "one");
    // On record before Terraform starts, so that the next check knows whose DNS record it may find.
    const attemptedDns = [{ domain: "wiki.example.com", dnsZone: "" }];
    expect(during).toMatchObject({ attemptedDns });
    expect(s.saved.get("one")).toMatchObject({
      applied: false, everApplied: true, deployedDns: { domain: DOMAIN }, attemptedDns, settings: { domain: "wiki.example.com" },
    });

    // A second attempt elsewhere does not forget the first, whose record may still exist.
    await s.manager.saveSettings("one", input({ domain: "team.example.com" }));
    await deploy(s, "one");
    attemptedDns.push({ domain: "team.example.com", dnsZone: "" });
    expect(s.saved.get("one")!.attemptedDns).toEqual(attemptedDns);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com" }));

    s.deps.terraform.apply = apply;
    await deploy(s, "one");
    expect(s.state.prepared.at(-1)).toMatchObject({ attemptedDns, deployedDns: { domain: DOMAIN } });
    expect(s.saved.get("one")).toMatchObject({ applied: true, deployedDns: { domain: "wiki.example.com" }, attemptedDns: null });
  });
});

describe("a delete that stopped part-way", () => {
  it("is on record before it starts, and only another delete may follow", async () => {
    const s = setup([record()]);
    let before: DeploymentRecord | undefined;
    s.deps.terraform.destroy = async (_run, _onEvent, beforeChange) => {
      expect(s.saved.get("one")).toMatchObject({ removing: false, applied: true });
      await beforeChange();
      before = structuredClone(s.saved.get("one"));
      throw boom("Not everything could be removed.");
    };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(before).toMatchObject({ removing: true, applied: false, hasResources: true });

    const again = setup([s.saved.get("one")!]);
    for (const t of [s, again]) {
      expect(await t.view()).toMatchObject({ stage: "failed", removalFailed: true, canDiscard: false });
      for (const call of [
        () => t.manager.plan("one"), () => t.manager.upgrade("one"), () => t.manager.setSsh("one", true), () => t.manager.resume("one"),
        () => t.manager.renewSetupLink("one"), () => t.manager.saveSettings("one", input()),
      ]) expect(problem(await call())).toContain("being deleted");
      expect((await t.manager.apply("one")).ok).toBe(false);
      expect((await t.manager.discardPlan("one")).ok).toBe(false);
      expect((await t.manager.forget("one", true)).ok).toBe(false);
      expect((await t.manager.connect("one", cloud(), false)).ok).toBe(true);
      expect(await t.view()).toMatchObject({ stage: "failed", removalFailed: true });
      expect(t.log).not.toContain("plan");
    }
    expect((await again.manager.destroy("one", DOMAIN)).ok).toBe(true);
    await again.manager.idle("one");
    expect(again.removed).toEqual(["one"]);
  });

  it("does not count when it failed before anything was touched", async () => {
    const s = setup([record()]);
    s.deps.terraform.ensure = async () => { throw boom("Could not be downloaded."); };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ removing: false, applied: true });
    expect(await s.view()).toMatchObject({ stage: "ready", removalFailed: false, error: null, problem: { title: "Could not be downloaded." } });
  });

  it("can be given up for the user's own server only, and only after it failed", async () => {
    const s = setup([record(OWN)]);
    expect(problem(await s.manager.forget("one", true))).toContain("still has a server");
    s.deps.onboarding.stopServer = async (_target, _product, _key, beforeChange) => {
      await beforeChange();
      throw boom("DraftMesh could not be stopped.");
    };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    // Also after a restart of the app.
    for (const t of [setup([s.saved.get("one")!]), s]) {
      expect(await t.view()).toMatchObject({ stage: "failed", removalFailed: true, canAbandon: true });
      expect(problem(await t.manager.forget("one"))).toContain("still has a server");
      expect(await t.manager.forget("one", true)).toEqual({ ok: true, value: null });
      expect(t.removed).toEqual(["one"]);
    }
  });
});

describe("a delete that failed before it changed anything", () => {
  const before = async () => { throw boom("Could not be prepared."); };
  const title = "Could not be prepared.";
  const follows = (s: ReturnType<typeof setup>) => {
    const reruns: boolean[] = [];
    s.deps.finisher.follow = ({ signal, rerunInstall }) => {
      reruns.push(rerunInstall);
      return new Promise((_done, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    return reruns;
  };

  it.each(["ready", "review", "failed finishing"])("leaves a cloud deployment as it was: %s", async (was) => {
    const s = setup([record({ ready: was !== "failed finishing", installFailed: was === "failed finishing" })]);
    let tries = 0;
    s.deps.finisher.follow = async () => { tries += 1; throw boom("No certificate."); };
    await s.manager.idle("one");
    await s.manager.saveSettings("one", input({ size: "s-4vcpu-8gb" }));
    if (was === "review") await s.manager.plan("one");
    await s.manager.idle("one");
    const [old, saved, tried] = [await s.view(), structuredClone(s.saved.get("one")), tries];
    s.deps.terraform.destroy = before;
    expect((await s.manager.destroy("one", DOMAIN)).ok).toBe(true);
    await s.manager.idle("one");
    expect(s.saved.get("one")).toEqual(saved);
    expect(await s.view()).toEqual({ ...old, ...(was === "review" ? { stage: "ready", review: null } : {}), problem: { title, hint: "Try again." } });
    expect((await s.view()).canAbandon).toBe(false);
    expect(problem(await s.manager.forget("one", true))).toContain("still has a server");
    // A failed delete must not run the installation again.
    expect(tries).toBe(tried);
    expect((await s.manager.plan("one")).ok).toBe(true);
    await s.manager.idle("one");
    expect((await s.view()).stage).toBe("review");
  });

  it("goes on following a machine that is not up yet", async () => {
    const s = setup([record({ ready: false })]);
    const reruns = follows(s);
    await vi.waitFor(() => expect(reruns).toHaveLength(1));
    s.deps.terraform.destroy = before;
    await s.manager.destroy("one", DOMAIN);
    await vi.waitFor(() => expect(reruns).toHaveLength(2));
    expect(await s.view()).toMatchObject({ stage: "finishing", problem: { title }, canAbandon: false });
    await s.manager.shutdown();
  });

  it("stays a stopped delete when an earlier one had begun", async () => {
    const s = setup([record({ removing: true, applied: false })]);
    s.deps.terraform.destroy = before;
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", removalFailed: true, canAbandon: false, error: { title } });
  });

  it("leaves the user's own server running, or lets it be given up", async () => {
    const s = setup([record(OWN)]);
    s.deps.onboarding.stopServer = before;
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ removing: false, applied: true });
    expect(await s.view()).toMatchObject({ stage: "ready", removalFailed: false, canAbandon: true, error: null, problem: { title } });
    // Back to work: once something was deployed, that delete is history.
    s.state.plan = [change("terraform_data", "replace")];
    await deploy(s, "one");
    expect(await s.view()).toMatchObject({ stage: "ready", canAbandon: false });
    expect(problem(await s.manager.forget("one", true))).toContain("still has a server");

    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(problem(await s.manager.forget("one"))).toContain("still has a server");
    expect((await s.manager.forget("one", true)).ok).toBe(true);
    expect(s.removed).toEqual(["one"]);
    expect(s.saved.size).toBe(0);
  });

  it("can be given up while the app still follows the server, for good", async () => {
    const s = setup([record({ ...OWN, ready: false })]);
    let ended = false;
    s.deps.finisher.follow = ({ signal, onUpdate }) => new Promise((_done, reject) => signal.addEventListener("abort", () => {
      onUpdate(update({ installState: "failed" }));
      ended = true;
      reject(new Error("aborted"));
    }));
    s.deps.onboarding.stopServer = before;
    await s.manager.destroy("one", DOMAIN);
    await vi.waitFor(async () => expect(await s.view()).toMatchObject({ stage: "finishing", canAbandon: true }));
    ended = false;
    expect((await s.manager.forget("one", true)).ok).toBe(true);
    expect(ended).toBe(true);
    // Nothing saved after the folder is gone: that would bring it back.
    expect(s.log.at(-1)).toBe("remove folder");
    expect(s.saved.size).toBe(0);
  });
});

describe("a cloud deployment that is gone from the account", () => {
  const vanish = async (s: ReturnType<typeof setup>) => {
    s.deps.terraform.destroy = async () => { throw VANISHED; };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
  };

  it("can be removed from the list, but only when asked to give it up", async () => {
    const s = setup([record()]);
    expect((await s.view()).canAbandon).toBe(false);
    await vanish(s);
    expect(await s.view()).toMatchObject({ stage: "failed", removalFailed: true, canAbandon: true, error: { title: "Nothing was found." } });
    expect(problem(await s.manager.forget("one"))).toContain("still has a server");
    expect((await s.manager.connect("one", cloud(), false)).ok).toBe(true);
    expect((await s.view()).canAbandon).toBe(true);
    expect(await s.manager.forget("one", true)).toEqual({ ok: true, value: null });
    expect(s.removed).toEqual(["one"]);
  });

  it("no longer can when the next delete ends in another way, or the app was started again", async () => {
    const s = setup([record()]);
    await vanish(s);
    const again = setup([s.saved.get("one")!]);
    s.deps.terraform.destroy = async () => { throw boom("Offline."); };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    for (const t of [s, again]) {
      expect(await t.view()).toMatchObject({ stage: "failed", removalFailed: true, canAbandon: false });
      expect(problem(await t.manager.forget("one", true))).toContain("still has a server");
      expect(t.removed).toEqual([]);
    }
    await vanish(again);
    expect((await again.view()).canAbandon).toBe(true);
  });
});

describe("leaving changes", () => {
  const edited = input({ domain: "wiki.example.com" });
  const fails = async () => { throw boom("Refused."); };
  type Case = [string, Partial<DeploymentRecord>, (s: ReturnType<typeof setup>) => Promise<unknown>, boolean, string];

  it.each<Case>([
    ["a ready deployment", {}, async () => undefined, false, "ready"],
    ["the same settings saved again", {}, (s) => s.manager.saveSettings("one", input({ clientSecret: "" })), false, "ready"],
    ["edits to a ready deployment", {}, (s) => s.manager.saveSettings("one", edited), true, "ready"],
    ["a new client secret", {}, (s) => s.manager.saveSettings("one", input({ clientSecret: "new-fake-secret" })), true, "ready"],
    ["a review", {}, (s) => s.manager.plan("one"), true, "ready"],
    ["a failed plan", {}, (s) => (s.deps.terraform.plan = fails, s.manager.plan("one")), true, "ready"],
    ["a failed plan while finishing", { ready: false }, (s) => (s.deps.terraform.plan = fails, s.manager.plan("one")), true, "ready"],
    ["a failed plan after a failed apply", { applied: false }, (s) => (s.deps.terraform.plan = fails, s.manager.plan("one")), false, "failed"],
    ["a draft", NOTHING, (s) => s.manager.saveSettings("one", edited), false, "draft"],
    ["a draft's failed plan", NOTHING, (s) => (s.deps.terraform.plan = fails, s.manager.plan("one")), true, "draft"],
  ])("%s", async (_what, over, act, can, after) => {
    const s = setup([record(over)]);
    await s.manager.idle("one");
    await act(s);
    await s.manager.idle("one");
    expect((await s.view()).canDiscard).toBe(can);
    expect((await s.manager.discardPlan("one")).ok).toBe(can);
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: after, canDiscard: false });
    expect(s.log).not.toContain("set client secret");
  });

  it("while finishing keeps the one follow that runs", async () => {
    const s = setup([record({ ready: false })]);
    let follows = 0;
    s.deps.finisher.follow = ({ signal }) => {
      follows += 1;
      return new Promise((_done, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    await vi.waitFor(() => expect(follows).toBe(1));
    expect((await s.manager.discardPlan("one")).ok).toBe(false);
    await s.manager.saveSettings("one", edited);
    expect(await s.view()).toMatchObject({ stage: "finishing", canDiscard: true });
    expect((await s.manager.discardPlan("one")).ok).toBe(true);
    expect(await s.view()).toMatchObject({ stage: "finishing", canDiscard: false, settings: { domain: DOMAIN } });
    expect(follows).toBe(1);
    await s.manager.shutdown();
  });

  it("after finishing failed: refused without edits, accepted with them", async () => {
    const s = setup([record({ ready: false })]);
    s.deps.finisher.follow = async () => { throw boom("No certificate."); };
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", canDiscard: false });
    expect((await s.manager.discardPlan("one")).ok).toBe(false);
    await s.manager.saveSettings("one", edited);
    expect((await s.view()).canDiscard).toBe(true);
    expect((await s.manager.discardPlan("one")).ok).toBe(true);
    await s.manager.idle("one");
  });

  it("does not deploy WorkOS sign-in without a key, or on a release that may lack it", async () => {
    const workos = { signIn: { kind: "workos" as const, clientId: "x", organizationId: "", joinRole: "commenter" as const, authkitDomain: "", name: "" } };
    const s = setup([record()]);
    for (const clientSecret of [undefined, ""]) {
      expect(await s.manager.saveSettings("one", input({ ...workos, ...(clientSecret === undefined ? {} : { clientSecret }) })))
        .toMatchObject({ ok: false, fields: { clientSecret: expect.any(String) } });
    }
    expect((await s.manager.saveSettings("one", input({ ...workos, clientSecret: "new-fake-secret" }))).ok).toBe(true);
    // The key just given counts for a later edit.
    expect((await s.manager.saveSettings("one", input({ ...workos, size: "s-4vcpu-8gb" }))).ok).toBe(true);

    const lost = setup([record({ settings: input(workos) })]);
    expect(await lost.manager.plan("one")).toMatchObject({ ok: false, fields: { clientSecret: expect.any(String) } });

    const old = setup([record()], { releaseCommit: "b".repeat(40) });
    expect(await old.manager.saveSettings("one", input({ ...workos, clientSecret: "new-fake-secret" })))
      .toMatchObject({ ok: false, fields: { signIn: expect.stringContaining("Update it first") } });
  });

  describe("WorkOS addresses", () => {
    const signIn = { kind: "workos" as const, clientId: "x", organizationId: "", joinRole: "commenter" as const, authkitDomain: "", name: "" };
    const ADDED = `workos add https://${DOMAIN}/auth/callback https://${DOMAIN}/auth/login?signed_out=1`;
    const switched = async (over: object = {}) => {
      const s = setup([record()]);
      Object.assign(s.state, { plan: [change("digitalocean_droplet", "replace")] }, over);
      await s.manager.saveSettings("one", input({ signIn, clientSecret: "new-fake-secret" }));
      s.log.length = 0;
      await s.manager.plan("one");
      await s.manager.idle("one");
      return s;
    };

    it("are shown in the review and added before the server changes", async () => {
      const s = await switched();
      expect((await s.view()).review?.workos).toMatchObject({ add: [{ kind: "redirect" }, { kind: "signOut" }], byHand: [] });
      expect(s.log).toContain("workos check new-fake-secret");
      expect(s.log).not.toContain(ADDED);
      await s.manager.apply("one");
      await s.manager.idle("one");
      expect(s.log.filter((l) => l === ADDED || l === "apply")).toEqual([ADDED, "apply"]);

      // It has them now: a change of something else asks nothing. Another address does.
      s.log.length = 0;
      await s.manager.saveSettings("one", input({ signIn, size: "s-4vcpu-8gb" }));
      await s.manager.plan("one");
      await s.manager.idle("one");
      expect((await s.view()).review?.workos).toBeNull();
      expect(s.log.join()).not.toContain("workos");
      await s.manager.saveSettings("one", input({ signIn, domain: "wiki.example.com" }));
      await s.manager.plan("one");
      await s.manager.idle("one");
      expect((await s.view()).review?.workos?.add[0]?.uri).toBe("https://wiki.example.com/auth/callback");
    });

    it("leave the running server alone when WorkOS refuses them", async () => {
      const s = await switched();
      s.deps.workos.add = async () => { throw boom("WorkOS did not accept the API key."); };
      await s.manager.apply("one");
      await s.manager.idle("one");
      expect(s.log).not.toContain("apply");
      expect(await s.view()).toMatchObject({ stage: "failed", error: { title: "WorkOS did not accept the API key." } });
      expect(s.saved.get("one")).toMatchObject({ applied: true, ready: true, settings: { signIn: { kind: "builtin" } } });
    });

    it("do not hold up a deployment whose key may not look them up", async () => {
      const s = await switched({ workos: { add: [], byHand: ["redirect", "signOut"] } });
      expect((await s.view()).review?.workos?.byHand).toHaveLength(2);
      await s.manager.apply("one");
      await s.manager.idle("one");
      expect(s.log).toContain("apply");
      expect(s.log.join()).not.toContain("workos add");
    });
  });

  it("asks again for a lost client secret whose new value was dropped", async () => {
    const oidc = { signIn: { kind: "oidc" as const, issuer: "https://id.example.com", clientId: "x", name: "" } };
    const s = setup([record({ settings: input(oidc) })]);
    await s.manager.plan("one");
    await s.manager.saveSettings("one", input({ ...oidc, clientSecret: "new-fake-secret" }));
    expect((await s.manager.discardPlan("one")).ok).toBe(true);
    // An edit about something else says nothing about the secret.
    await s.manager.saveSettings("one", input({ ...oidc, size: "s-4vcpu-8gb" }));
    expect(await s.manager.plan("one")).toMatchObject({ ok: false, fields: { clientSecret: expect.any(String) } });
    expect(s.log).not.toContain("plan");
  });

  it("lets the user edit after the last checks before a plan failed", async () => {
    const s = setup([record(), record({ ...NOTHING, id: "two" })]);
    s.deps.targets.digitalocean.prepare = async () => { throw boom("The chosen DNS zone no longer exists."); };
    for (const id of ["one", "two"]) {
      await s.manager.plan(id);
      await s.manager.idle(id);
      expect((await s.view(id)).stage).toBe("failed");
      expect((await s.manager.saveSettings(id, input({ dnsZone: "" }))).ok).toBe(true);
      expect(await s.view(id)).toMatchObject({ stage: id === "one" ? "ready" : "draft", error: null });
    }
  });
});

describe("a request that failed", () => {
  it("stays in the view until the next operation", async () => {
    const s = setup([record()]);
    expect((await s.manager.setSsh("one", false)).ok).toBe(false);
    const title = "This would change more than the firewall, so nothing was changed.";
    expect(await s.view()).toMatchObject({ stage: "ready", error: null, problem: { title } });
    expect(s.views.at(-1)!.problem).toMatchObject({ title });

    s.state.plan = [change("digitalocean_firewall", "update")];
    expect((await s.manager.setSsh("one", false)).ok).toBe(true);
    expect((await s.view()).problem).toBeNull();
    await s.manager.renewSetupLink("one");
    expect((await s.view()).problem).toMatchObject({ title: expect.stringContaining("cannot reach") });
    await s.manager.openSite("one");
    expect(s.views.at(-1)!.problem).toBeNull();
    await s.manager.openSetupLink("one");
    expect((await s.view()).problem).toMatchObject({ title: "There is no setup link yet." });
  });
});

describe("an install that failed", () => {
  it("is run again on the next try, also after a restart, until it succeeded", async () => {
    const s = setup([record({ ready: false })]);
    const reruns: boolean[] = [];
    let state: "failed" | "done" = "failed";
    s.deps.finisher.follow = async ({ rerunInstall, onUpdate }) => {
      reruns.push(rerunInstall);
      onUpdate(update({ installState: "active", siteState: "pending" }));
      onUpdate(update({ installState: state, siteState: "pending" }));
      throw boom(state === "failed" ? "The installation failed." : "No certificate.");
    };
    await s.manager.idle("one");
    expect(s.saved.get("one")!.installFailed).toBe(true);
    state = "done";
    await s.manager.resume("one");
    await s.manager.idle("one");
    expect(s.saved.get("one")!.installFailed).toBe(false);
    await s.manager.resume("one");
    await s.manager.idle("one");
    expect(reruns).toEqual([false, true, false]);

    const again = setup([record({ ready: false, installFailed: true })]);
    const follow = vi.fn(again.deps.finisher.follow);
    again.deps.finisher.follow = follow;
    await again.manager.idle("one");
    expect(follow.mock.calls[0]![0].rerunInstall).toBe(true);
    expect(again.saved.get("one")).toMatchObject({ ready: true, installFailed: false });
  });

  it("is forgotten with the machine it was on", async () => {
    const s = setup([record({ ready: false, applied: false, installFailed: true })]);
    s.state.plan = [change("digitalocean_droplet", "replace")];
    const follow = vi.fn(s.deps.finisher.follow);
    s.deps.finisher.follow = follow;
    await deploy(s, "one");
    expect(follow.mock.calls[0]![0].rerunInstall).toBe(false);
  });
});

describe("the public address of the user's own server", () => {
  it.each<[string, string, string | null | Error, string[], string]>([
    ["what the server says", "192.168.1.10", "203.0.113.80", [], "203.0.113.80"],
    ["the address given", "203.0.113.60", null, [], "203.0.113.60"],
    ["the name looked up", "a.example.com", new Error("no answer"), ["203.0.113.61"], "203.0.113.61"],
    ["the name itself, rather than losing a finished install", "box.local", null, [], "box.local"],
  ])("is %s", async (_what, host, says, found, publicIp) => {
    const s = setup([record({ ...OWN, ...NOTHING, server: { host, port: 22, user: "root" } })], { resolve4: async () => found });
    s.deps.finisher.serverIpv4 = async () => {
      if (says instanceof Error) throw says;
      return says;
    };
    s.state.plan = [change("terraform_data")];
    await deploy(s, "one");
    expect(s.saved.get("one")).toMatchObject({ applied: true, ready: true, outputs: { publicIp } });
  });

  it("is known to be exact on a cloud only", async () => {
    for (const over of [{}, OWN]) {
      const s = setup([record({ ...over, ready: false })]);
      const follow = vi.fn(s.deps.finisher.follow);
      const setupLink = vi.fn(s.deps.finisher.setupLink);
      Object.assign(s.deps.finisher, { follow, setupLink });
      await s.manager.idle("one");
      await s.manager.renewSetupLink("one");
      const site = { product: DRAFTMESH, domain: DOMAIN, publicIp: "203.0.113.50", exactAddress: over !== OWN };
      expect(follow.mock.calls[0]![0]).toMatchObject(site);
      expect(setupLink.mock.calls[0]![1]).toEqual(site);
    }
  });

  it("does not speak of a cloud account when a change was cut short", async () => {
    const s = setup([record({ ...OWN, applied: false, ready: false })]);
    expect((await s.view()).error!.hint).toMatch(/on your server/);
    expect((await s.view()).error!.hint).not.toMatch(/account/);
  });
});

it("never says SSH to the user", async () => {
  const s = setup([record({ ready: false, sshCidr: "" }), record({ id: "two" })]);
  s.deps.finisher.follow = async () => { throw boom("Could not sign in."); };
  await s.manager.idle("one");
  s.state.plan = [change("digitalocean_firewall", "update")];
  const said = [
    await s.manager.setSsh("one", false), await s.manager.renewSetupLink("one"), await s.manager.setSsh("two", false),
    await s.manager.plan("two"), await s.manager.setSsh("two", true),
  ];
  await s.manager.idle("two");
  said.push(await s.manager.setSsh("two", true));
  expect(JSON.stringify([said, s.views])).not.toMatch(/\bSSH\b/);
});

it("describes an install on the user's own server and resolves its address", async () => {
  const s = setup([record({
    target: "server", server: { host: "a.example.com", port: 22, user: "root" }, ...NOTHING,
  })]);
  s.state.plan = [change("terraform_data")];
  await s.manager.plan("one");
  await s.manager.idle("one");
  expect((await s.view()).review).toMatchObject({ create: [{ label: "Install DraftMesh on a.example.com", count: 1 }], monthlyUsd: null });
  await s.manager.apply("one");
  await s.manager.idle("one");
  expect(s.saved.get("one")).toMatchObject({ outputs: { publicIp: "203.0.113.60" }, hostKey: "SHA256:old", sshCidr: "", ready: true });
});

describe("another product", () => {
  const settled = (over: Partial<DeploymentRecord> = {}) => record({
    product: "tracker", definition: TRACKER, repository: TRACKER_REPOSITORY, settings: input({ answers: { email: "a@example.com" } }), ...over,
  });

  it("can be deployed once it was added, and keeps the settings file it started with", async () => {
    const s = setup();
    expect((await s.manager.create("digitalocean", "tracker")).ok).toBe(false);
    await s.manager.addProduct({ repository: TRACKER_REPOSITORY, branch: "main" });
    expect((await s.manager.products()).map(({ id }) => id)).toEqual(["draftmesh", "deployer", "tracker"]);
    const made = await s.manager.create("digitalocean", "tracker");
    expect(made).toMatchObject({ ok: true, value: { product: "tracker", about: { name: "Example Tracker" }, repository: TRACKER_REPOSITORY } });
    expect([...s.saved.values()][0]).toMatchObject({ definition: TRACKER, settings: { name: "tracker" } });
  });

  it("stays while a server runs it", async () => {
    const s = setup([settled()]);
    s.state.shelved = true;
    expect(problem(await s.manager.removeProduct("tracker"))).toContain("still uses");
    expect(problem(await s.manager.removeProduct("draftmesh"))).toContain("can't be removed");
    expect(s.state.shelved).toBe(true);
  });

  it("needs its secret answers before anything runs, and never shows them", async () => {
    const s = setup([settled({ hasResources: false, applied: false, everApplied: false, ready: false })]);
    s.state.shelved = true;
    await s.manager.connect("one", { target: "digitalocean", token: TOKEN }, false);
    const settings = input({ answers: { email: "a@example.com" } });
    expect(await s.manager.saveSettings("one", settings)).toMatchObject({ ok: false, fields: { "answer.password": expect.any(String) } });
    expect((await s.manager.saveSettings("one", { ...settings, secretAnswers: { password: "a long password" } })).ok).toBe(true);
    // Saved, so it need not be entered again.
    expect((await s.manager.saveSettings("one", settings)).ok).toBe(true);
    const view = await s.view();
    expect(view.answered).toEqual(["password"]);
    expect(JSON.stringify([view, [...s.saved.values()]])).not.toContain("a long password");
  });

  it("asks what a new version asks, before the update", async () => {
    const s = setup([settled()], { releaseCommit: NEWER, validateSettings: (_target, given, product) => answerErrors(product!, given) });
    s.state.shelved = true;
    await s.deps.store.setAnswers("one", { password: "a long password" });
    s.state.tracker = { ...TRACKER, questions: [...TRACKER.questions, { id: "team", env: "TEAM", label: "Your team", type: "text" }] };
    expect((await s.manager.upgrade("one")).ok).toBe(false);
    expect(s.runs).toEqual([]);
    const view = await s.view();
    expect(view.about.questions.map((q) => q.id)).toContain("team");
    // The server still runs the old one.
    expect(s.saved.get("one")).toMatchObject({ releaseCommit: COMMIT, definition: TRACKER });
    expect((await s.manager.saveSettings("one", input({ answers: { email: "a@example.com", team: "Core" } }))).ok).toBe(true);
    await s.manager.plan("one");
    await s.manager.idle("one");
    await s.manager.apply("one");
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ releaseCommit: NEWER, definition: s.state.tracker, settings: { answers: { team: "Core" } } });
  });
});
