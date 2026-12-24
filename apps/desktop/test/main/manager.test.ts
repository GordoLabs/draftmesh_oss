import { describe, expect, it, vi } from "vitest";
import type { Credentials, Result } from "../../src/shared/contract";
import { DeployError } from "../../src/shared/internal";
import {
  change, COMMIT, DOMAIN, gate, input, NEWER, PRIVATE_KEY, record, SETUP_URL, setup, TOKEN, update,
} from "./fakes";

const cloud = (token = TOKEN): Credentials => ({ target: "digitalocean", token });
const server = (over: object = {}): Credentials => ({
  target: "server", host: "203.0.113.60", port: 22, user: "root", auth: { kind: "password", password: "fake-password" }, ...over,
});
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
    s.state.account = "Someone else";
    expect(problem(await s.manager.connect("one", cloud("other-fake-token"), false))).toMatch(/different account.*"Acme"/);
    expect(s.secrets.get("one")!.credentials).toEqual(cloud());
    s.state.account = "Acme";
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
    const refused = await s.manager.saveSettings("one", input({ name: "other", region: "ams3", zone: "b", diskGb: 10 }));
    expect(Object.keys(refused.ok ? {} : refused.fields!).sort()).toEqual(["diskGb", "name", "region", "zone"]);
    const allowed = input({ domain: "wiki.example.com", size: "s-4vcpu-8gb", diskGb: 40, image: { kind: "custom", image: "registry.example.com/x:1" } });
    expect(await s.manager.saveSettings("one", allowed)).toMatchObject({ ok: true, value: { settings: allowed } });
  });

  it("records the new settings only when their plan is applied", async () => {
    const s = setup([record()]);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com", diskGb: 500, clientSecret: "new-fake-secret" }));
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
    expect(await s.view()).toMatchObject({ stage: "failed", hasResources: true, error: { hint: expect.stringContaining("remove") } });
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
    s.deps.terraform.destroy = async () => { throw boom("Not everything could be removed."); };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", hasResources: true, error: { title: "Not everything could be removed." } });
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

it("describes an install on the user's own server and resolves its address", async () => {
  const s = setup([record({
    target: "server", server: { host: "a.example.com", port: 22, user: "root" }, hasResources: false, applied: false, ready: false, outputs: null, sshCidr: "",
  })]);
  s.state.plan = [change("terraform_data")];
  await s.manager.plan("one");
  await s.manager.idle("one");
  expect((await s.view()).review).toMatchObject({ create: [{ label: "Install DraftMesh on a.example.com", count: 1 }], monthlyUsd: null });
  await s.manager.apply("one");
  await s.manager.idle("one");
  expect(s.saved.get("one")).toMatchObject({ outputs: { publicIp: "203.0.113.60" }, hostKey: "SHA256:old", sshCidr: "", ready: true });
});
