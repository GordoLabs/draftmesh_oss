// Phase 2 exit gate, provider builtin: first-run owner setup from the printed link, cookie
// sessions on /v1 (plus the discovery token), sign-in redirects for signed-out navigations,
// invites, a commenter's capability ceiling, and sign-out. Docker-free (SQLite + temp:).
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { startOss } from "../../src/oss/start.js";
import type { OssServerHandle } from "../../src/oss/types.js";

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json<T = Record<string, unknown>>(): T;
}

/** A minimal cookie jar: name → value, updated from every Set-Cookie (Max-Age=0 deletes). */
class Jar {
  private readonly cookies = new Map<string, string>();
  absorb(setCookie: string[] | undefined): void {
    for (const line of setCookie ?? []) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair!.indexOf("=");
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  get(name: string): string | undefined {
    return this.cookies.get(name);
  }
  header(): string | undefined {
    if (this.cookies.size === 0) return undefined;
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

function request(
  port: number,
  method: string,
  urlPath: string,
  opts: {
    jar?: Jar;
    token?: string;
    json?: unknown;
    form?: Record<string, string>;
    headers?: Record<string, string>;
    origin?: boolean;
  } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload =
      opts.json !== undefined
        ? JSON.stringify(opts.json)
        : opts.form !== undefined
          ? new URLSearchParams(opts.form).toString()
          : undefined;
    const cookie = opts.jar?.header();
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: {
          host: `127.0.0.1:${port}`,
          ...(opts.origin === false ? {} : { origin: `http://127.0.0.1:${port}` }),
          ...(cookie !== undefined ? { cookie } : {}),
          ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(payload !== undefined
            ? {
                "content-type": opts.json !== undefined ? "application/json" : "application/x-www-form-urlencoded",
                "content-length": String(Buffer.byteLength(payload)),
              }
            : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
        res.on("end", () => {
          opts.jar?.absorb(res.headers["set-cookie"]);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json: <T,>() => JSON.parse(body) as T });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function hiddenField(html: string, name: string): string {
  const m = new RegExp(`<input type="hidden" name="${name}" value="([^"]*)">`).exec(html);
  if (m === null) throw new Error(`no hidden field ${name} in:\n${html.slice(0, 400)}`);
  return m[1]!;
}

const PASSWORD = "correct horse battery staple 42";

interface EventsSocket {
  /** The handshake status line, e.g. "HTTP/1.1 101 Switching Protocols". */
  status: string;
  /** Resolves when the server closes the connection. */
  closed: Promise<void>;
  isClosed(): boolean;
  end(): void;
}

/** Open /v1/events the way the web client does: session cookie + the discovered token as a subprotocol. */
function openEvents(port: number, jar: Jar, token: string): Promise<EventsSocket> {
  return new Promise((resolve, reject) => {
    let closed = false;
    let buffered = "";
    let settled = false;
    let onClose!: () => void;
    const closedP = new Promise<void>((r) => (onClose = r));
    const socket = net.connect(port, "127.0.0.1", () => {
      const lines = [
        "GET /v1/events HTTP/1.1",
        `host: 127.0.0.1:${port}`,
        `origin: http://127.0.0.1:${port}`,
        "connection: Upgrade",
        "upgrade: websocket",
        "sec-websocket-version: 13",
        "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==",
        `sec-websocket-protocol: bearer, ${token}`,
        `cookie: ${jar.header() ?? ""}`,
      ];
      socket.write(lines.join("\r\n") + "\r\n\r\n");
    });
    const api: Omit<EventsSocket, "status"> = {
      closed: closedP,
      isClosed: () => closed,
      end: () => socket.destroy(),
    };
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      buffered += chunk.toString("latin1");
      const end = buffered.indexOf("\r\n\r\n");
      if (end === -1) return;
      settled = true;
      resolve({ ...api, status: buffered.slice(0, buffered.indexOf("\r\n")) });
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      closed = true;
      onClose();
      if (!settled) {
        settled = true;
        reject(new Error(`events socket closed before the handshake: ${JSON.stringify(buffered)}`));
      }
    });
  });
}

/** `p` settles within `ms`, else rejects. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms)),
  ]);
}

describe("draftmesh start (provider builtin) end to end", () => {
  let cwd: string;
  let server: OssServerHandle;
  let port: number;
  const log: string[] = [];
  const owner = new Jar();
  const commenter = new Jar();
  let ws: string;

  /** Discovery for a cookie holder → the internal token. */
  async function discover(jar: Jar): Promise<string> {
    const r = await request(port, "GET", "/__draftmesh/discovery", {
      jar,
      origin: false,
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(r.status, r.body).toBe(200);
    return r.json<{ token: string }>().token;
  }

  beforeAll(async () => {
    resetTipSnapshotCache();
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-builtin-"));
    server = await startOss({
      cwd,
      env: { DRAFTMESH_AUTH_PROVIDER: "builtin", DRAFTMESH_STORE: "temp:" },
      log: (line) => log.push(line),
      overrides: { port: 0 },
    });
    port = server.port;
  });

  afterAll(async () => {
    await server?.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("prints a one-time setup link once the port is known, and refuses signed-out callers", async () => {
    expect(log.some((l) => l === `DraftMesh is running at http://127.0.0.1:${port}`)).toBe(true);
    expect(log.some((l) => l.startsWith(`http://127.0.0.1:${port}/auth/setup?token=`))).toBe(true);

    const disco = await request(port, "GET", "/__draftmesh/discovery", { origin: false, headers: { "sec-fetch-site": "same-origin" } });
    expect(disco.status).toBe(401);
    const v1 = await request(port, "GET", "/v1/workspaces", { token: server.internalToken });
    expect(v1.status).toBe(401);
  });

  it("claims the owner through the setup form and gets a session", async () => {
    const link = log.find((l) => l.startsWith(`http://127.0.0.1:${port}/auth/setup?token=`))!;
    const page = await request(port, "GET", new URL(link).pathname + new URL(link).search, { jar: owner, origin: false });
    expect(page.status).toBe(200);
    expect(owner.get("dm_csrf")).toBeTruthy();
    const csrf = hiddenField(page.body, "csrf");
    const token = hiddenField(page.body, "token");

    const claimed = await request(port, "POST", "/auth/setup", {
      jar: owner,
      form: { csrf, token, email: "owner@example.com", displayName: "Olive Owner", password: PASSWORD, confirm: PASSWORD },
    });
    expect(claimed.status, claimed.body).toBe(303);
    expect(owner.get("dm_session")).toBeTruthy();

    const me = await request(port, "GET", "/v1/auth/me", { jar: owner, origin: false });
    expect(me.status).toBe(200);
    const body = me.json<{ signedIn: boolean; organizationId: string | null; user: { email: string } }>();
    expect(body.signedIn).toBe(true);
    expect(body.organizationId).toBe(server.installId);
    expect(body.user.email).toBe("owner@example.com");
  });

  it("sends a signed-out HTML navigation to sign-in", async () => {
    const r = await request(port, "GET", "/", { origin: false, headers: { accept: "text/html" } });
    expect(r.status).toBe(302);
    expect(r.headers.location).toMatch(/^\/auth\/login/);
  });

  it("discovery needs the cookie; /v1 needs the cookie AND the discovery token", async () => {
    const token = await discover(owner);
    expect(token).toBe(server.internalToken);

    const noBearer = await request(port, "GET", "/v1/workspaces", { jar: owner });
    expect(noBearer.status).toBe(401);

    const rows = await request(port, "GET", "/v1/workspaces", { jar: owner, token });
    expect(rows.status, rows.body).toBe(200);
    const list = rows.json<Array<{ ws: string; path: string }>>();
    expect(list.map((r) => r.path)).toEqual([path.basename(cwd)]);
    ws = list[0]!.ws;

    const created = await request(port, "PUT", `/v1/workspaces/${ws}/docs/notes.md`, {
      jar: owner,
      token,
      json: { content: "# Notes\n\nOwner wrote this.\n", baseVersionId: "" },
    });
    expect(created.status, created.body).toBe(200);
  });

  it("invites a commenter, who can read and comment but not save, then signs out", async () => {
    const ownerToken = await discover(owner);
    const invited = await request(port, "POST", "/v1/instance/invites", {
      jar: owner,
      token: ownerToken,
      json: { role: "commenter" },
    });
    expect(invited.status, invited.body).toBe(201);
    const url = new URL(invited.json<{ url: string }>().url);
    expect(url.origin).toBe(`http://127.0.0.1:${port}`);

    // A second browser accepts the invite.
    const form = await request(port, "GET", url.pathname + url.search, { jar: commenter, origin: false });
    expect(form.status).toBe(200);
    const accepted = await request(port, "POST", "/auth/invite", {
      jar: commenter,
      form: {
        csrf: hiddenField(form.body, "csrf"),
        token: hiddenField(form.body, "token"),
        email: "casey@example.com",
        displayName: "Casey Commenter",
        password: PASSWORD,
        confirm: PASSWORD,
      },
    });
    expect(accepted.status, accepted.body).toBe(303);
    expect(commenter.get("dm_session")).toBeTruthy();

    const token = await discover(commenter);
    const read = await request(port, "GET", `/v1/workspaces/${ws}/docs/notes.md`, { jar: commenter, token });
    expect(read.status, read.body).toBe(200);
    const doc = read.json<{ content: string; versionId: string }>();
    expect(doc.content).toContain("Owner wrote this.");

    const save = await request(port, "PUT", `/v1/workspaces/${ws}/docs/notes.md`, {
      jar: commenter,
      token,
      json: { content: "# Notes\n\nHijacked.\n", baseVersionId: doc.versionId },
    });
    expect(save.status, save.body).toBe(403);
    expect(save.json()).toMatchObject({ reason: "capability_too_low" });

    const comment = await request(port, "POST", `/v1/workspaces/${ws}/docs/notes.md/markers`, {
      jar: commenter,
      token,
      json: {
        type: "comment",
        payload: { text: "Who is the owner?" },
        anchor: { quote: "Owner wrote this.", spliceByteOffset: 0 },
        baseVersionId: doc.versionId,
      },
    });
    expect([200, 201], comment.body).toContain(comment.status);

    // Sign out with the session's csrf (the cookie the claim issued).
    const csrf = commenter.get("dm_csrf")!;
    const sessionBefore = commenter.get("dm_session")!;
    const out = await request(port, "POST", "/auth/logout", { jar: commenter, form: { csrf } });
    expect(out.status, out.body).toBe(303);

    // The old session cookie is dead even if a client keeps sending it.
    const replay = new Jar();
    replay.absorb([`dm_session=${sessionBefore}`]);
    const after = await request(port, "GET", "/__draftmesh/discovery", {
      jar: replay,
      origin: false,
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(after.status).toBe(401);
  });

  it("an open /v1/events socket is closed when its session signs out or its member is disabled; others stay open", async () => {
    const signIn = async (jar: Jar): Promise<void> => {
      const form = await request(port, "GET", "/auth/login", { jar, origin: false });
      expect(form.status, form.body).toBe(200);
      const r = await request(port, "POST", "/auth/login", {
        jar,
        form: { csrf: hiddenField(form.body, "csrf"), email: "casey@example.com", password: PASSWORD, return_to: "/" },
      });
      expect(r.status, r.body).toBe(303);
    };

    const ownerSocket = await openEvents(port, owner, await discover(owner));
    expect(ownerSocket.status).toContain("101");

    // Sign-out closes the signed-out session's socket.
    const casey = new Jar();
    await signIn(casey);
    const first = await openEvents(port, casey, await discover(casey));
    expect(first.status).toContain("101");
    const out = await request(port, "POST", "/auth/logout", { jar: casey, form: { csrf: casey.get("dm_csrf")! } });
    expect(out.status, out.body).toBe(303);
    await within(first.closed, 2000, "the signed-out socket to close");

    // Disabling the member closes every socket their sessions opened.
    await signIn(casey);
    const second = await openEvents(port, casey, await discover(casey));
    expect(second.status).toContain("101");
    const member = await server.meta.members.getByEmail("casey@example.com");
    const disabled = await request(port, "PATCH", `/v1/instance/members/${member!.id}`, {
      jar: owner,
      token: await discover(owner),
      json: { disabled: true },
    });
    expect(disabled.status, disabled.body).toBe(200);
    await within(second.closed, 2000, "the disabled member's socket to close");

    // Targeted, not close-all: the owner's socket is still open.
    await new Promise((r) => setTimeout(r, 50));
    expect(ownerSocket.isClosed()).toBe(false);
    ownerSocket.end();
  });
});
