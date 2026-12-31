// Password reset through the whole server and a real SMTP conversation: ask, read the mail, choose a
// new password, sign in with it.
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startOss } from "../../src/oss/start.js";
import type { OssServerHandle } from "../../src/oss/types.js";

const OLD = "correct horse battery staple";
const NEW = "a completely different password";
const EMAIL = "owner@example.com";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** Just enough SMTP to take a message; no TLS and no accounts. */
async function smtpSink(): Promise<{ port: number; mail: string[]; rcpt: string[] }> {
  const mail: string[] = [];
  const rcpt: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    let data: string[] | null = null;
    socket.write("220 sink\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let i = buffer.indexOf("\r\n"); i >= 0; i = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (data !== null) {
          if (line === ".") {
            mail.push(data.join("\n"));
            data = null;
            socket.write("250 taken\r\n");
          } else data.push(line);
        } else if (line === "DATA") {
          data = [];
          socket.write("354 go on\r\n");
        } else if (line === "QUIT") {
          socket.end("221 bye\r\n");
        } else if (line === "STARTTLS") {
          socket.write("502 not here\r\n");
        } else {
          if (line.startsWith("RCPT TO:")) rcpt.push(line.slice(8));
          socket.write("250 ok\r\n");
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return { port: (server.address() as net.AddressInfo).port, mail, rcpt };
}

async function boot(env: Record<string, string>) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dm-reset-"));
  cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const logs: string[] = [];
  const server: OssServerHandle = await startOss({
    cwd,
    env: { DRAFTMESH_AUTH_PROVIDER: "builtin", DRAFTMESH_STORE: "temp:", ...env },
    log: (line) => logs.push(line),
    overrides: { port: 0 },
  });
  cleanups.push(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;
  const cookies = (res: Response): string => res.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");
  const field = (html: string, name: string): string => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";
  const submit = async (formPath: string, fields: Record<string, string>): Promise<Response> => {
    const page = await fetch(origin + formPath, { redirect: "manual" });
    const html = await page.text();
    return fetch(origin + formPath.split("?")[0], {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie: cookies(page) },
      body: new URLSearchParams({ csrf: field(html, "csrf"), token: field(html, "token"), ...fields }).toString(),
    });
  };
  const setup = new URL(logs.find((l) => l.includes("/auth/setup?token="))!.trim());
  const claimed = await submit(setup.pathname + setup.search, { email: EMAIL, displayName: "Owner", password: OLD, confirm: OLD });
  expect(claimed.status).toBe(303);
  return { origin, submit, logs, session: cookies(claimed) };
}

/** A quoted-printable body as it was written. */
const decode = (raw: string): string =>
  raw.replace(/=\n/g, "").replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

describe("password reset, end to end", () => {
  it("ask → email → new password → sign in", async () => {
    const smtp = await smtpSink();
    const { origin, submit, logs, session } = await boot({
      DRAFTMESH_EMAIL_HOST: "127.0.0.1",
      DRAFTMESH_EMAIL_PORT: String(smtp.port),
      DRAFTMESH_EMAIL_SECURITY: "none",
      DRAFTMESH_EMAIL_FROM: "Docs <docs@example.com>",
    });
    expect((await submit("/auth/forgot", { email: EMAIL })).status).toBe(200);
    await vi.waitFor(() => expect(smtp.mail).toHaveLength(1), 5000);
    expect(smtp.rcpt).toEqual([`<${EMAIL}>`]);
    expect(smtp.mail[0]).toContain("From: Docs <docs@example.com>");
    const link = new URL(/http\S+\/auth\/reset\?token=\S+/.exec(decode(smtp.mail[0]!))![0]);
    expect(link.origin).toBe(origin);

    const me = async () => (await (await fetch(`${origin}/v1/auth/me`, { headers: { cookie: session } })).json()) as { signedIn: boolean };
    expect((await me()).signedIn).toBe(true);
    const changed = await submit(link.pathname + link.search, { password: NEW, confirm: NEW });
    expect(changed.status).toBe(200);
    expect((await me()).signedIn).toBe(false);
    expect((await submit("/auth/login", { email: EMAIL, password: OLD })).status).toBe(401);
    expect((await submit("/auth/login", { email: EMAIL, password: NEW })).status).toBe(303);
    await vi.waitFor(() => expect(smtp.mail).toHaveLength(2), 5000);
    expect(smtp.mail[1]).toContain("Subject: Your DraftMesh password was changed");
    expect(logs.join("\n")).not.toContain(link.searchParams.get("token"));
    expect(logs.join("\n")).not.toContain("does not work yet");
  });

  it("without email set up there is no such page", async () => {
    const { origin } = await boot({});
    expect((await fetch(`${origin}/auth/forgot`)).status).toBe(404);
    expect((await fetch(`${origin}/auth/reset?token=x`)).status).toBe(404);
    expect(await (await fetch(`${origin}/auth/login`)).text()).not.toContain("/auth/forgot");
  });

  it("a mail server that refuses STARTTLS or cannot be reached is logged at start, and the server still runs", async () => {
    const smtp = await smtpSink();
    const { origin, logs } = await boot({
      DRAFTMESH_EMAIL_HOST: "127.0.0.1",
      DRAFTMESH_EMAIL_PORT: String(smtp.port),
      DRAFTMESH_EMAIL_FROM: "docs@example.com",
    });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("Email is set up but does not work yet"), 5000);
    expect((await fetch(`${origin}/auth/login`)).status).toBe(200);
  });
});
