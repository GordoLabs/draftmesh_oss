// The container install row, end to end: build the image (or use DM_TEST_CONTAINER_IMAGE), run it with
// a host folder mounted at /data, and prove it is the same host as `draftmesh start` with a folder
// store on the volume and builtin sign-in because the bind (0.0.0.0) is not loopback.
//
// Heavy, so doubly gated (p7-interfaces §9): Docker must answer, and either DM_TEST_CONTAINER_IMAGE
// names a built image or DM_TEST_CONTAINER_BUILD=1 asks this file to build one. Nothing is pushed or
// tagged for a registry; a built tag is local (draftmesh-test:<random>) and removed afterwards.
//
// The run uses `--user "$(id -u):$(id -g)"`, the documented Linux bind-mount recipe, so files the
// container writes to the mounted folder belong to the caller. The setup link is a credential: it is
// read from the logs and used, never printed. Builtin over plain http is meant for http://localhost
// (here 127.0.0.1); teams use docker-compose.yml with Caddy and TLS.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../helpers/doc-claims.js";
import { dockerAvailable } from "../helpers/docker.js";

const run = promisify(execFile);

const docker = await dockerAvailable();
const image = process.env.DM_TEST_CONTAINER_IMAGE;
const build = process.env.DM_TEST_CONTAINER_BUILD === "1";

const BUILD_TIMEOUT_MS = 15 * 60_000;
const HEALTH_TIMEOUT_MS = 60_000;
const PASSWORD = "correct horse battery staple 42";

async function dockerCli(args: string[], opts: { timeout?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  return run("docker", args, {
    cwd: opts.cwd ?? REPO_ROOT,
    timeout: opts.timeout ?? 120_000,
    maxBuffer: 64 * 1024 * 1024,
    env: opts.env ?? process.env,
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** A minimal cookie jar: name → value, updated from every Set-Cookie (Max-Age=0 deletes). */
class Jar {
  private readonly cookies = new Map<string, string>();
  readonly raw: string[] = [];
  absorb(setCookie: string[] | undefined): void {
    for (const line of setCookie ?? []) {
      this.raw.push(line);
      const [pair, ...attrs] = line.split(";");
      const eq = pair!.indexOf("=");
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  has(name: string): boolean {
    return this.cookies.has(name);
  }
  get(name: string): string | undefined {
    return this.cookies.get(name);
  }
  header(): string | undefined {
    if (this.cookies.size === 0) return undefined;
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** An HTTP request to the published port, Host/Origin http://127.0.0.1:<port> (the publicOrigin). */
function request(
  port: number,
  method: string,
  urlPath: string,
  opts: { jar?: Jar; token?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string>; origin?: boolean } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload =
      opts.json !== undefined ? JSON.stringify(opts.json) : opts.form !== undefined ? new URLSearchParams(opts.form).toString() : undefined;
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
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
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
  // Never echo the page: it carries the setup token.
  if (m === null) throw new Error(`no hidden field ${name} in the form`);
  return m[1]!;
}

async function waitHealthy(port: number): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const r = await request(port, "GET", "/v1/health", { origin: false });
      if (r.status === 200) return;
      last = `HTTP ${r.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`/v1/health did not answer 200 within ${HEALTH_TIMEOUT_MS} ms (last: ${last})`);
}

describe.skipIf(!docker || (!image && !build))("the DraftMesh container (Docker)", () => {
  const builtTag = `draftmesh-test:${randomBytes(6).toString("hex")}`;
  const img = image ?? builtTag;
  let container = "";
  let dataDir = "";
  let port = 0;
  const owner = new Jar();
  let ws = "";

  const logs = async (): Promise<string> => {
    const { stdout, stderr } = await dockerCli(["logs", container]);
    return stdout + stderr;
  };

  async function discover(jar: Jar): Promise<string> {
    const r = await request(port, "GET", "/__draftmesh/discovery", { jar, origin: false, headers: { "sec-fetch-site": "same-origin" } });
    expect(r.status).toBe(200);
    return (JSON.parse(r.body) as { token: string }).token;
  }

  async function docPaths(): Promise<string[]> {
    const token = await discover(owner);
    const r = await request(port, "GET", `/v1/workspaces/${ws}/docs`, { jar: owner, token });
    expect(r.status, r.body).toBe(200);
    return r.body.match(/[A-Za-z0-9_./-]+\.md/g) ?? [];
  }

  beforeAll(async () => {
    if (image === undefined) {
      const started = Date.now();
      await dockerCli(["build", "-t", builtTag, "."], { timeout: BUILD_TIMEOUT_MS });
      // Build time only; no secrets in it.
      console.info(`container test: built ${builtTag} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    }
    dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dm-container-data-")));
    port = await freePort();
    const uid = String(process.getuid?.() ?? 1000);
    const gid = String(process.getgid?.() ?? 1000);
    const { stdout } = await dockerCli([
      "run", "-d",
      "--user", `${uid}:${gid}`,
      "-p", `127.0.0.1:${port}:4400`,
      "-e", `DRAFTMESH_PUBLIC_ORIGIN=http://127.0.0.1:${port}`,
      "-v", `${dataDir}:/data`,
      img,
    ]);
    container = stdout.trim();
  }, BUILD_TIMEOUT_MS + 120_000);

  afterAll(async () => {
    if (container !== "") await dockerCli(["rm", "-f", container]).catch(() => undefined);
    if (image === undefined) await dockerCli(["image", "rm", "-f", builtTag]).catch(() => undefined);
    if (dataDir !== "") fs.rmSync(dataDir, { recursive: true, force: true });
  }, 120_000);

  it("the image runs as node, exposes 4400, declares /data, health-checks, and enters at draftmesh", async () => {
    const { stdout } = await dockerCli(["image", "inspect", img, "--format", "{{json .Config}}"]);
    const cfg = JSON.parse(stdout) as {
      User: string;
      ExposedPorts: Record<string, unknown> | null;
      Volumes: Record<string, unknown> | null;
      Healthcheck: { Test: string[] } | null;
      Entrypoint: string[] | null;
      Cmd: string[] | null;
    };
    expect(cfg.User).toBe("node");
    expect(Object.keys(cfg.ExposedPorts ?? {})).toContain("4400/tcp");
    expect(Object.keys(cfg.Volumes ?? {})).toContain("/data");
    expect(cfg.Healthcheck?.Test.join(" ")).toContain("/v1/health");
    expect(cfg.Entrypoint).toEqual(["draftmesh"]);
    expect(cfg.Cmd).toEqual(["start"]);
  });

  it("answers /v1/health on the published port", async () => {
    await waitHealthy(port);
  }, HEALTH_TIMEOUT_MS + 10_000);

  it("prints that it is running and a one-time setup link (builtin, because the bind is not loopback)", async () => {
    const out = await logs();
    expect(out.includes("DraftMesh is running at")).toBe(true);
    expect(out.includes("/auth/setup?token=")).toBe(true);
  });

  it("completes owner setup over http and writes a document into the mounted folder", async () => {
    const out = await logs();
    const m = /https?:\/\/\S+(\/auth\/setup\?token=[A-Za-z0-9_-]+)/.exec(out);
    expect(m !== null).toBe(true);
    const page = await request(port, "GET", m![1]!, { jar: owner, origin: false });
    expect(page.status).toBe(200);
    expect(owner.has("dm_csrf")).toBe(true);
    const claimed = await request(port, "POST", "/auth/setup", {
      jar: owner,
      form: {
        csrf: hiddenField(page.body, "csrf"),
        token: hiddenField(page.body, "token"),
        email: "owner@example.com",
        displayName: "Olive Owner",
        password: PASSWORD,
        confirm: PASSWORD,
      },
    });
    expect(claimed.status).toBe(303);
    expect(owner.has("dm_session")).toBe(true);
    // Plain http on a loopback origin: the session cookie is not __Host- (that prefix needs Secure).
    expect(owner.has("__Host-dm_session")).toBe(false);
    const sessionLine = owner.raw.find((l) => l.startsWith("dm_session="))!;
    expect(/;\s*secure\b/i.test(sessionLine)).toBe(false);

    const token = await discover(owner);
    const rows = await request(port, "GET", "/v1/workspaces", { jar: owner, token });
    expect(rows.status, rows.body).toBe(200);
    const list = JSON.parse(rows.body) as Array<{ ws: string; path: string }>;
    expect(list).toHaveLength(1);
    ws = list[0]!.ws;

    const put = await request(port, "PUT", `/v1/workspaces/${ws}/docs/hello.md`, {
      jar: owner,
      token,
      json: { content: "# Hello\n\nWritten through the container.\n", baseVersionId: "" },
    });
    expect(put.status, put.body).toBe(200);
    // The folder store is the mounted volume: the file is on the host.
    expect(fs.readFileSync(path.join(dataDir, "hello.md"), "utf8")).toContain("Written through the container.");
  });

  it("exports a Markdown document as a PDF (the image holds pdfkit)", async () => {
    const token = await discover(owner);
    const pdf = await request(port, "GET", `/v1/workspaces/${ws}/docs/hello.md?export=pdf`, { jar: owner, token });
    expect(pdf.status, pdf.body.slice(0, 200)).toBe(200);
    expect(pdf.body.startsWith("%PDF-")).toBe(true);
  });

  it("does not run as root", async () => {
    const { stdout } = await dockerCli(["exec", container, "id", "-u"]);
    expect(stdout.trim()).toMatch(/^\d+$/);
    expect(stdout.trim()).not.toBe("0");
  });

  it("keeps the owner, the meta DB and the documents across a restart (all on the volume)", async () => {
    await dockerCli(["restart", container]);
    await waitHealthy(port);
    const setup = await request(port, "GET", "/auth/setup", { origin: false });
    expect(setup.status).toBe(302);
    expect(setup.headers.location).toMatch(/^\/auth\/login/);
    expect(fs.existsSync(path.join(dataDir, ".draftmesh", "meta.db"))).toBe(true);
    expect(await docPaths()).toContain("hello.md");
  }, HEALTH_TIMEOUT_MS + 60_000);

  it("`--version` prints a version", async () => {
    const { stdout } = await dockerCli(["run", "--rm", img, "--version"]);
    expect(stdout).toMatch(/\d+\.\d+\.\d+/);
  });

  it("the team compose file is valid for the Compose CLI (DRAFTMESH_DOMAIN set), and refuses without it", async () => {
    await dockerCli(["compose", "-f", "docker-compose.yml", "config", "-q"], {
      env: { ...process.env, DRAFTMESH_DOMAIN: "docs.example.com" },
    });
    const { DRAFTMESH_DOMAIN: _unset, ...withoutDomain } = process.env;
    await expect(dockerCli(["compose", "-f", "docker-compose.yml", "config", "-q"], { env: withoutDomain })).rejects.toThrow(
      /DRAFTMESH_DOMAIN/,
    );
  });
});
