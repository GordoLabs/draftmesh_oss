// The password reset rules of the builtin core and its pages, with mail captured instead of sent.
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";
import type { AuthProviderContext, OutgoingEmail } from "@draftmesh/server/auth/provider";
import { hashPassword } from "@draftmesh/server/auth/password";
import { LOGIN_MAX_FAILURES, PASSWORD_RESET_MAX_LIVE, PASSWORD_RESET_TTL_MS, createBuiltinAuthCore } from "@draftmesh/server/auth/providers/builtin-core";
import { FORGOT_CLIENT_LIMIT, createBuiltinRoutes } from "@draftmesh/server/auth/providers/builtin-pages";

const EMAIL = "ada@example.com";
const OLD = "the old long password";
const NEW = "the new long password";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setup(opts: { send?: (m: OutgoingEmail) => Promise<void>; trustedProxy?: boolean } = {}) {
  const meta: MetaStore = await openSqliteMetaStore(":memory:");
  const mail: OutgoingEmail[] = [];
  const logs: string[] = [];
  const closed: string[] = [];
  const clock = { t: Date.now() };
  const ctx: AuthProviderContext = {
    meta,
    installId: await meta.install.id(),
    publicOrigin: () => "http://127.0.0.1:4400",
    log: (l) => logs.push(l),
    now: () => clock.t,
    onSessionRevoked: (id) => closed.push(id),
    sendEmail: opts.send ?? (async (m) => void mail.push(m)),
  };
  const passwordHash = await hashPassword(OLD);
  const owner = await meta.members.create({ email: "owner@example.com", displayName: "O", role: "owner", passwordHash });
  const ada = await meta.members.create({ email: EMAIL, displayName: "Ada", role: "editor", passwordHash });
  const core = createBuiltinAuthCore(ctx);
  const routes = createBuiltinRoutes(core, ctx, { trustedProxy: opts.trustedProxy === true });
  const server = http.createServer((req, res) => void routes.handleRoute(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await meta.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const submit = async (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) => {
    const page = await fetch(base + path);
    const html = await page.text();
    const csrf = /name="csrf" value="([^"]*)"/.exec(html)?.[1] ?? "";
    const res = await fetch(base + path.split("?")[0], {
      method: "POST",
      headers: { cookie: page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "), ...headers },
      body: new URLSearchParams({ csrf, ...fields }),
    });
    return { status: res.status, body: await res.text() };
  };
  /** Asks, and waits for everything the request started. */
  const ask = async (email = EMAIL): Promise<string | null> => {
    const before = mail.length;
    expect(await core.requestPasswordReset(email)).toEqual({ ok: true, value: null });
    await new Promise((r) => setTimeout(r, 20));
    return mail.length === before ? null : /token=(\S+)/.exec(mail.at(-1)!.text)![1]!;
  };
  const login = (password: string, email = EMAIL) => core.login({ email, password, remoteKey: "k", userAgent: null });
  return { meta, mail, logs, closed, clock, owner, ada, core, base, submit, ask, login };
}

describe("asking for a reset", () => {
  it("mails only an active member with a password, at their own address", async () => {
    const h = await setup();
    const token = await h.ask(" ADA@example.com ");
    expect(h.mail).toEqual([{ to: EMAIL, subject: "Reset your DraftMesh password", text: expect.stringContaining(`http://127.0.0.1:4400/auth/reset?token=${token}`) }]);
    expect(await h.ask("nobody@example.com")).toBeNull();
    await h.meta.members.create({ email: "sso@example.com", displayName: "S", role: "editor", externalSubject: "s" });
    expect(await h.ask("sso@example.com")).toBeNull();
    await h.meta.members.update(h.ada.id, { disabledAt: 1 });
    expect(await h.ask()).toBeNull();
    // Disabling someone also kills the link they already have.
    expect(await h.core.passwordResetUsable(token!)).toBe(false);
    expect(await h.core.resetPassword({ resetToken: token!, password: NEW })).toEqual({ ok: false, error: "invalid_reset" });
  });

  it("answers before the lookup, so its timing says nothing", async () => {
    let release = (): void => {};
    const h = await setup({ send: () => new Promise((r) => { release = r; }) });
    expect(await h.core.requestPasswordReset(EMAIL)).toEqual({ ok: true, value: null });
    release();
  });

  it("the page is the same for a known and an unknown address", async () => {
    const h = await setup();
    const known = await h.submit("/auth/forgot", { email: EMAIL });
    const unknown = await h.submit("/auth/forgot", { email: "nobody@example.com" });
    expect(known).toEqual(unknown);
    expect(known.status).toBe(200);
    expect((await h.submit("/auth/forgot", { email: "nope" })).status).toBe(400);
  });

  it("stops at a few unused links, keeps those working, and starts again once they expire", async () => {
    const h = await setup();
    const tokens: string[] = [];
    for (let i = 0; i < PASSWORD_RESET_MAX_LIVE; i++) tokens.push((await h.ask())!);
    expect(await h.ask()).toBeNull();
    for (const t of tokens) expect(await h.core.passwordResetUsable(t)).toBe(true);
    h.clock.t += PASSWORD_RESET_TTL_MS;
    for (const t of tokens) expect(await h.core.passwordResetUsable(t)).toBe(false);
    expect(await h.ask()).not.toBeNull();
    expect(await h.meta.passwordResets.deleteExpired(h.clock.t)).toBe(PASSWORD_RESET_MAX_LIVE);
  });

  it("a send that fails is logged without the address or the link, and does not count", async () => {
    let link = "";
    const h = await setup({
      send: async (m) => {
        link = m.text;
        throw Object.assign(new Error(`no such user ${m.to}`), { code: "EENVELOPE", responseCode: 550 });
      },
    });
    for (let i = 0; i < PASSWORD_RESET_MAX_LIVE + 1; i++) await h.ask();
    expect(h.logs).toEqual(Array(PASSWORD_RESET_MAX_LIVE + 1).fill("auth: could not send a password reset email (EENVELOPE 550)"));
    expect(await h.core.passwordResetUsable(/token=(\S+)/.exec(link)![1]!)).toBe(false);
  });

  it("limits requests per client", async () => {
    const h = await setup({ trustedProxy: true });
    const from = (ip: string) => h.submit("/auth/forgot", { email: "nobody@example.com" }, { "x-forwarded-for": ip });
    for (let i = 0; i < FORGOT_CLIENT_LIMIT; i++) expect((await from("203.0.113.7")).status).toBe(200);
    expect((await from("203.0.113.7")).status).toBe(429);
    expect((await from("198.51.100.20")).status).toBe(200);
  });
});

describe("using a reset link", () => {
  it("changes the password once, ends every session and link, and tells the person", async () => {
    const h = await setup();
    const signedIn = await h.login(OLD);
    const other = await h.login(OLD, "owner@example.com");
    if (!signedIn.ok || !other.ok) throw new Error("login failed");
    const [first, second] = [(await h.ask())!, (await h.ask())!];
    expect(await h.core.resetPassword({ resetToken: second, password: NEW })).toEqual({ ok: true, value: null });
    expect(h.closed).toEqual([signedIn.value.session.id]);
    expect((await h.login(OLD)).ok).toBe(false);
    expect((await h.login(NEW)).ok).toBe(true);
    for (const t of [first, second]) expect(await h.core.resetPassword({ resetToken: t, password: OLD })).toEqual({ ok: false, error: "invalid_reset" });
    await vi.waitFor(() => expect(h.mail.at(-1)).toMatchObject({ to: EMAIL, subject: "Your DraftMesh password was changed" }));
    expect((await h.meta.activity.list({ limit: 50 })).map((a) => a.action)).toContain("auth.password_reset");
  });

  it("two uses at the same moment: one wins", async () => {
    const h = await setup();
    const token = (await h.ask())!;
    const results = await Promise.all([NEW, `${NEW} 2`].map((password) => h.core.resetPassword({ resetToken: token, password })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("lifts the lock from too many failed sign-ins", async () => {
    const h = await setup();
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await h.login("wrong");
    expect(await h.login(OLD)).toEqual({ ok: false, error: "rate_limited" });
    await h.core.resetPassword({ resetToken: (await h.ask())!, password: NEW });
    expect((await h.login(NEW)).ok).toBe(true);
  });

  it("opening the page does not use the link up, and mistakes leave it working", async () => {
    const h = await setup();
    const path = `/auth/reset?token=${await h.ask()}`;
    for (let i = 0; i < 2; i++) expect((await fetch(h.base + path)).status).toBe(200);
    const token = path.split("=")[1]!;
    const mismatch = await h.submit(path, { token, password: NEW, confirm: "other" });
    expect(mismatch.body).toContain("The two passwords do not match.");
    expect((await h.submit(path, { token, password: "short", confirm: "short" })).body).toContain("between 10 and 256");
    expect((await fetch(`${h.base}/auth/reset`, { method: "POST", body: new URLSearchParams({ token, password: NEW, confirm: NEW }) })).status).toBe(403);
    expect((await h.submit(path, { token, password: NEW, confirm: NEW })).body).toContain("Password changed");
    const again = await fetch(h.base + path);
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('href="/auth/forgot"');
  });
});
