// Phase 6: `draftmesh login` by browser approval to a loopback port, and
// `draftmesh logout` (cli/login.ts), plus the credential file they keep
// (cli/credentials.ts). A fake DraftMesh host on 127.0.0.1 implements
// /cli/authorize (records the query, hands out a code), /cli/token (checks
// S256(verifier) against the challenge it saw) and DELETE /v1/instance/tokens/:id.
// `deps.openBrowser` plays the browser.
import { createHash } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOGIN_ORIGIN,
  LOGIN_TIMEOUT_MS,
  NO_BROWSER_FLAG,
  defaultLoginDeps,
  parseLoginArgs,
  parseLogoutArgs,
  runLogin,
  runLogout,
  type LoginDeps,
} from "../src/cli/login.js";
import {
  credentialsPath,
  loadStoredCredential,
  readStoredCredentials,
  writeStoredCredentials,
  type CredentialsFile,
} from "../src/cli/credentials.js";
import { selectHostedMode } from "../src/cli/hosted-mode.js";

const NEW_TOKEN = "dm_pat_newtoken_secret";
const CODE = "code_abc";

interface Recorded {
  method: string;
  url: string;
  authorization: string | undefined;
  body: string;
}

type Answer = { status: number; body?: unknown };

interface FakeHost {
  origin: string;
  calls: Recorded[];
  authorizeQueries: URLSearchParams[];
  tokenCalls: () => Recorded[];
  revokeCalls: () => Recorded[];
  close(): Promise<void>;
}

/** The fake DraftMesh host. `token` and `revoke` override its answers. */
async function startFakeHost(overrides: { token?: (origin: string) => Answer; revoke?: Answer } = {}): Promise<FakeHost> {
  const calls: Recorded[] = [];
  const authorizeQueries: URLSearchParams[] = [];
  let challenge: string | null = null;
  let redirectUri: string | null = null;
  let origin = "";
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      calls.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization, body });
      const url = new URL(req.url ?? "/", origin);
      const json = (answer: Answer): void => {
        res.writeHead(answer.status, { "Content-Type": "application/json" });
        res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
      };
      if (req.method === "GET" && url.pathname === "/cli/authorize") {
        authorizeQueries.push(url.searchParams);
        challenge = url.searchParams.get("code_challenge");
        redirectUri = url.searchParams.get("redirect_uri");
        return json({ status: 200, body: { code: CODE } });
      }
      if (req.method === "POST" && url.pathname === "/cli/token") {
        const parsed = JSON.parse(body) as { code?: string; code_verifier?: string; redirect_uri?: string };
        const s256 = createHash("sha256").update(parsed.code_verifier ?? "", "ascii").digest("base64url");
        if (parsed.code !== CODE || s256 !== challenge || parsed.redirect_uri !== redirectUri) {
          return json({ status: 400, body: { code: "bad_request", error: "invalid_grant" } });
        }
        if (overrides.token !== undefined) return json(overrides.token(origin));
        return json({
          status: 200,
          body: {
            token: NEW_TOKEN,
            id: "tok_new",
            name: "draftmesh CLI on host",
            expiresAt: "2027-03-01T00:00:00.000Z",
            capability: "edit",
            origin,
            member: { id: "mem_1", email: "ada@docs.example.com", displayName: "Ada", role: "owner" },
          },
        });
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/v1/instance/tokens/")) {
        return json(overrides.revoke ?? { status: 204 });
      }
      return json({ status: 404, body: { code: "not_found" } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    calls,
    authorizeQueries,
    tokenCalls: () => calls.filter((c) => c.method === "POST" && c.url === "/cli/token"),
    revokeCalls: () => calls.filter((c) => c.method === "DELETE"),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Plays the browser: visit the approval URL on the host, then land on the callback. */
async function approve(url: string, query: (state: string, code: string) => string = (s, c) => `code=${c}&state=${s}`): Promise<Response> {
  const res = await fetch(url);
  const { code } = (await res.json()) as { code: string };
  const params = new URL(url).searchParams;
  return fetch(`${params.get("redirect_uri")}?${query(encodeURIComponent(params.get("state")!), encodeURIComponent(code))}`);
}

/** A raw GET with a chosen Host header (fetch will not send a foreign one). */
function rawGet(port: number, pathAndQuery: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathAndQuery, method: "GET", headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

let dir: string;
let file: string;
let out: string[];
let err: string[];
let host: FakeHost;
let opened: string[];

function deps(overrides: Partial<LoginDeps> = {}): LoginDeps {
  return {
    fetchImpl: (url, init) => fetch(url, init),
    now: () => Date.now(),
    hostname: "host",
    credentialsPath: file,
    env: {},
    log: (line) => out.push(line),
    warn: (line) => err.push(line),
    openBrowser: async (url) => {
      opened.push(url);
      await approve(url);
      return true;
    },
    timeoutMs: 10_000,
    ...overrides,
  };
}

function stored(overrides: Partial<CredentialsFile> = {}): CredentialsFile {
  return {
    version: 1,
    origin: host.origin,
    token: "dm_pat_oldtoken",
    id: "tok_old",
    label: "draftmesh CLI on host",
    capability: "edit",
    expiresAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const login = (d: LoginDeps, json = false, openBrowser = true) => runLogin({ origin: host.origin, openBrowser, json }, d);

beforeEach(async () => {
  dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "draftmesh-login-"));
  file = path.join(dir, "state", "credentials.json");
  out = [];
  err = [];
  opened = [];
  host = await startFakeHost();
});

afterEach(async () => {
  await host.close();
  await fsPromises.chmod(dir, 0o700).catch(() => undefined);
  await fsPromises.rm(dir, { recursive: true, force: true });
});

describe("draftmesh login", () => {
  it("approves through the loopback callback, exchanges the code with the verifier and stores the PAT 0600", async () => {
    await expect(login(deps())).resolves.toBe(0);
    expect(opened).toHaveLength(1);
    const url = new URL(opened[0]!);
    expect(`${url.origin}${url.pathname}`).toBe(`${host.origin}/cli/authorize`);
    const q = host.authorizeQueries[0]!;
    expect(q.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("name")).toBe("draftmesh CLI on host");
    expect(out[0]).toBe(`Open this link to approve the sign-in:\n  ${opened[0]}`);
    expect(host.tokenCalls()).toHaveLength(1);

    const read = await readStoredCredentials(file);
    expect(read).toEqual({
      kind: "ok",
      credentials: {
        version: 1,
        origin: host.origin,
        token: NEW_TOKEN,
        id: "tok_new",
        label: "draftmesh CLI on host",
        capability: "edit",
        expiresAt: "2027-03-01T00:00:00.000Z",
      },
    });
    if (process.platform !== "win32") expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o600);
    const printed = [...out, ...err].join("\n");
    expect(printed).not.toContain(NEW_TOKEN);
    expect(printed).toContain("as Ada (ada@docs.example.com)");
    expect(printed).toContain("Settings in the DraftMesh web app");
    // The verifier went only to /cli/token.
    const verifier = (JSON.parse(host.tokenCalls()[0]!.body) as { code_verifier: string }).code_verifier;
    expect(printed).not.toContain(verifier);
    expect(opened[0]).not.toContain(verifier);
    // Nothing was stored before, so nothing was revoked.
    expect(host.revokeCalls()).toEqual([]);
  });

  it("--json prints one JSON line and never the token", async () => {
    await expect(login(deps(), true)).resolves.toBe(0);
    const lines = out.filter((line) => line.startsWith("{"));
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed).toEqual({
      origin: host.origin,
      id: "tok_new",
      name: "draftmesh CLI on host",
      expiresAt: "2027-03-01T00:00:00.000Z",
      capability: "edit",
      member: { id: "mem_1", email: "ada@docs.example.com", displayName: "Ada", role: "owner" },
    });
    expect(out.join("\n")).not.toContain(NEW_TOKEN);
    expect(out.join("\n")).not.toContain("Signed in to");
  });

  it("answers a wrong state with 400 and keeps waiting for the right one", async () => {
    let wrong = 0;
    const code = await login(
      deps({
        openBrowser: async (url) => {
          const bad = await approve(url, (_s, c) => `code=${c}&state=not-the-state-at-all`);
          wrong = bad.status;
          expect(await bad.text()).not.toContain("not-the-state-at-all");
          const good = await approve(url);
          expect(good.status).toBe(200);
          expect(good.headers.get("content-security-policy")).toBe("default-src 'none'");
          expect(good.headers.get("cache-control")).toBe("no-store");
          expect(good.headers.get("referrer-policy")).toBe("no-referrer");
          expect(good.headers.get("content-type")).toBe("text/html; charset=utf-8");
          return true;
        },
      })
    );
    expect(wrong).toBe(400);
    expect(code).toBe(0);
    expect(host.tokenCalls()).toHaveLength(1);
  });

  it("stops on a denial: exit 1, nothing stored, no exchange", async () => {
    let page = "";
    const code = await login(
      deps({
        openBrowser: async (url) => {
          const res = await approve(url, (s) => `error=access_denied&state=${s}`);
          page = await res.text();
          return true;
        },
      })
    );
    expect(code).toBe(1);
    expect(page).toContain("Sign-in was denied");
    expect(err).toContain("Sign-in was denied in the browser. Nothing was saved.");
    expect(host.tokenCalls()).toEqual([]);
    await expect(readStoredCredentials(file)).resolves.toEqual({ kind: "none" });
  });

  it("times out when the browser never comes back, and closes the listener", async () => {
    let callback = "";
    const code = await login(
      deps({
        timeoutMs: 50,
        openBrowser: async (url) => {
          callback = new URL(url).searchParams.get("redirect_uri")!;
          return true;
        },
      })
    );
    expect(code).toBe(1);
    expect(err).toContain("Timed out waiting for approval in the browser. Run draftmesh login again.");
    await expect(fetch(`${callback}?code=x&state=y`)).rejects.toThrow();
    await expect(readStoredCredentials(file)).resolves.toEqual({ kind: "none" });
  });

  it("refuses a foreign Host header (DNS rebinding) without settling", async () => {
    let foreign = 0;
    let second = 0;
    const code = await login(
      deps({
        openBrowser: async (url) => {
          const res = await fetch(url);
          const { code: hostCode } = (await res.json()) as { code: string };
          const params = new URL(url).searchParams;
          const callback = new URL(params.get("redirect_uri")!);
          const query = `/callback?code=${hostCode}&state=${encodeURIComponent(params.get("state")!)}`;
          foreign = await rawGet(Number(callback.port), query, `evil.example:${callback.port}`);
          // Also "localhost": only the literal 127.0.0.1 is accepted.
          expect(await rawGet(Number(callback.port), query, `localhost:${callback.port}`)).toBe(400);
          // Not a GET /callback: 404.
          expect(await rawGet(Number(callback.port), "/other", `127.0.0.1:${callback.port}`)).toBe(404);
          second = (await fetch(`${callback.origin}${query}`)).status;
          return true;
        },
      })
    );
    expect(foreign).toBe(400);
    expect(second).toBe(200);
    expect(code).toBe(0);
  });

  it("reports an exchange the server refuses, and stores nothing", async () => {
    await host.close();
    host = await startFakeHost({ token: () => ({ status: 400, body: { code: "bad_request", error: "invalid_grant" } }) });
    await expect(login(deps())).resolves.toBe(1);
    expect(err.join("\n")).toContain("did not accept the approval");
    await expect(readStoredCredentials(file)).resolves.toEqual({ kind: "none" });

    await host.close();
    host = await startFakeHost({ token: () => ({ status: 404, body: { code: "not_found" } }) });
    err = [];
    await expect(login(deps())).resolves.toBe(1);
    expect(err.join("\n")).toContain("does not offer draftmesh login (no /cli/token)");

    await host.close();
    host = await startFakeHost({ token: () => ({ status: 429, body: { code: "rate_limited" } }) });
    err = [];
    await expect(login(deps())).resolves.toBe(1);
    expect(err.join("\n")).toContain("rate-limiting");

    await host.close();
    host = await startFakeHost({ token: () => ({ status: 503 }) });
    err = [];
    await expect(login(deps())).resolves.toBe(1);
    expect(err.join("\n")).toContain("HTTP 503");
    await expect(readStoredCredentials(file)).resolves.toEqual({ kind: "none" });
  });

  it("refuses a 200 without a usable token", async () => {
    await host.close();
    host = await startFakeHost({ token: (origin) => ({ status: 200, body: { token: "sk-not-a-pat", id: "tok_x", origin, expiresAt: null } }) });
    await expect(login(deps())).resolves.toBe(1);
    expect(err.join("\n")).toContain("answered without a usable token");
    await expect(readStoredCredentials(file)).resolves.toEqual({ kind: "none" });
  });

  it("refuses, and revokes, a token minted for another origin", async () => {
    await host.close();
    host = await startFakeHost({
      token: () => ({ status: 200, body: { token: NEW_TOKEN, id: "tok_new", origin: "https://docs.example.com", expiresAt: null } }),
    });
    await expect(login(deps())).resolves.toBe(1);
    expect(host.revokeCalls()).toEqual([
      expect.objectContaining({ url: "/v1/instance/tokens/tok_new", authorization: `Bearer ${NEW_TOKEN}` }),
    ]);
    await expect(readStoredCredentials(file)).resolves.toEqual({ kind: "none" });
  });

  it("replaces a stored login: revokes the old token with its own bearer, then stores the new one", async () => {
    await writeStoredCredentials(file, stored());
    await expect(login(deps())).resolves.toBe(0);
    expect(host.revokeCalls()).toEqual([
      expect.objectContaining({ url: "/v1/instance/tokens/tok_old", authorization: "Bearer dm_pat_oldtoken" }),
    ]);
    const read = await readStoredCredentials(file);
    expect(read.kind === "ok" ? read.credentials.token : null).toBe(NEW_TOKEN);
  });

  it("never sends a stored token to any origin but its own", async () => {
    // Stored for another (unreachable) origin: the revoke goes there or nowhere, never to this host.
    await writeStoredCredentials(file, stored({ origin: "http://127.0.0.1:1", token: "dm_pat_elsewhere" }));
    await expect(login(deps())).resolves.toBe(0);
    expect(host.calls.some((c) => c.authorization === "Bearer dm_pat_elsewhere")).toBe(false);
    expect(err.join("\n")).toContain("Could not revoke the token stored for http://127.0.0.1:1");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "revokes the new token by id when it cannot be saved",
    async () => {
      const locked = path.join(dir, "locked");
      await fsPromises.mkdir(locked, { mode: 0o500 });
      await fsPromises.chmod(locked, 0o500);
      file = path.join(locked, "state", "credentials.json");
      await expect(login(deps())).resolves.toBe(1);
      expect(host.revokeCalls()).toEqual([
        expect.objectContaining({ url: "/v1/instance/tokens/tok_new", authorization: `Bearer ${NEW_TOKEN}` }),
      ]);
      expect(err.join("\n")).toContain("Could not save the sign-in");
      await fsPromises.chmod(locked, 0o700);
    }
  );

  it("prints the fallback when no browser opens, and still completes when the link is followed", async () => {
    const pending = login(deps({ openBrowser: async () => false }));
    // Wait for the printed link, then follow it ourselves.
    let link: string | undefined;
    for (let i = 0; i < 200 && link === undefined; i += 1) {
      link = out.find((line) => line.startsWith("Open this link"))?.split("\n  ")[1];
      if (link === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(link).toBeDefined();
    await approve(link!);
    await expect(pending).resolves.toBe(0);
    expect(out).toContain("Could not open a browser; open the link above yourself.");
  });

  it("--no-browser never calls openBrowser", async () => {
    let calls = 0;
    const pending = login(
      deps({
        openBrowser: async () => {
          calls += 1;
          return true;
        },
      }),
      false,
      false
    );
    let link: string | undefined;
    for (let i = 0; i < 200 && link === undefined; i += 1) {
      link = out.find((line) => line.startsWith("Open this link"))?.split("\n  ")[1];
      if (link === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await approve(link!);
    await expect(pending).resolves.toBe(0);
    expect(calls).toBe(0);
    expect(out).not.toContain("Could not open a browser; open the link above yourself.");
  });

  it("notes that DRAFTMESH_API_TOKEN wins when it is set", async () => {
    await expect(login(deps({ env: { DRAFTMESH_API_TOKEN: "dm_pat_env" } }))).resolves.toBe(0);
    expect(err.join("\n")).toContain("DRAFTMESH_API_TOKEN is set");
  });

  it("strips control characters from the hostname and cuts it to 60", async () => {
    await expect(login(deps({ hostname: `a\u0007b\n${"x".repeat(100)}` }))).resolves.toBe(0);
    expect(host.authorizeQueries[0]!.get("name")).toBe(`draftmesh CLI on ab${"x".repeat(58)}`);
  });
});

describe("draftmesh logout", () => {
  it("revokes the stored token on its site by id (204), then deletes the file", async () => {
    await writeStoredCredentials(file, stored());
    await expect(runLogout(deps())).resolves.toBe(0);
    expect(host.revokeCalls()).toEqual([
      expect.objectContaining({ url: "/v1/instance/tokens/tok_old", authorization: "Bearer dm_pat_oldtoken" }),
    ]);
    await expect(readStoredCredentials(file)).resolves.toEqual({ kind: "none" });
  });

  it("still deletes the file when the site answers 500, and says the token lives on", async () => {
    await host.close();
    host = await startFakeHost({ revoke: { status: 500 } });
    await writeStoredCredentials(file, stored());
    await expect(runLogout(deps())).resolves.toBe(1);
    await expect(readStoredCredentials(file)).resolves.toEqual({ kind: "none" });
    expect(err.join("\n")).toContain("could not revoke its token");
    expect(err.join("\n")).toContain("Settings in the DraftMesh web app");
  });

  it("treats 401 and 404 as already gone", async () => {
    for (const status of [401, 404]) {
      await host.close();
      host = await startFakeHost({ revoke: { status } });
      await writeStoredCredentials(file, stored());
      await expect(runLogout(deps())).resolves.toBe(0);
    }
  });

  it("says so when there is nothing to remove, and sends nothing", async () => {
    await expect(runLogout(deps())).resolves.toBe(0);
    expect(out.join("\n")).toContain("Not signed in");
    expect(host.calls).toEqual([]);
  });

  it("sends nothing for a hosted-era file without an id, deletes it and exits 1", async () => {
    await writeStoredCredentials(file, stored({ id: "" }));
    await expect(runLogout(deps())).resolves.toBe(1);
    expect(host.calls).toEqual([]);
    await expect(readStoredCredentials(file)).resolves.toEqual({ kind: "none" });
  });
});

describe("defaultLoginDeps", () => {
  it("never spawns a browser under DRAFTMESH_NO_BROWSER=1, uses the default listener, and refuses redirects", async () => {
    const env = { DRAFTMESH_NO_BROWSER: "1", DRAFTMESH_STATE_DIR: dir };
    const { deps: real, close } = await defaultLoginDeps(env);
    try {
      await expect(real.openBrowser("http://127.0.0.1:1/x")).resolves.toBe(false);
      expect(real.listen).toBeUndefined();
      expect(real.credentialsPath).toBe(credentialsPath(env));
      const redirecting = http.createServer((_req, res) => {
        res.writeHead(302, { Location: "/elsewhere" });
        res.end();
      });
      await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", () => resolve()));
      try {
        const port = (redirecting.address() as AddressInfo).port;
        await expect(real.fetchImpl(`http://127.0.0.1:${port}/cli/token`, { method: "POST" })).rejects.toThrow();
      } finally {
        redirecting.closeAllConnections();
        await new Promise<void>((resolve) => redirecting.close(() => resolve()));
      }
    } finally {
      await close();
    }
  });
});

describe("the credential file", () => {
  it("lives under DRAFTMESH_STATE_DIR, else ~/.draftmesh, and a read creates nothing", async () => {
    expect(credentialsPath({ DRAFTMESH_STATE_DIR: dir })).toBe(path.join(dir, "credentials.json"));
    expect(credentialsPath({})).toBe(path.join(os.homedir(), ".draftmesh", "credentials.json"));
    await expect(readStoredCredentials(file)).resolves.toEqual({ kind: "none" });
    await expect(fsPromises.stat(path.dirname(file))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("feeds selectHostedMode: the file alone selects the site, the env token wins, another origin gets no token", async () => {
    await writeStoredCredentials(file, stored());
    const env = { DRAFTMESH_STATE_DIR: path.dirname(file) };
    const credential = await loadStoredCredential(env, () => {});
    expect(credential).toEqual({ origin: host.origin, token: "dm_pat_oldtoken" });
    expect(selectHostedMode(["ws", "list"], env, credential)).toMatchObject({
      kind: "hosted",
      target: { origin: host.origin, token: "dm_pat_oldtoken", tokenSource: "credentials" },
    });
    const elsewhere = selectHostedMode(["ws", "list"], { ...env, DRAFTMESH_API_ORIGIN: "https://elsewhere.example" }, credential);
    expect(elsewhere).toMatchObject({ kind: "hosted", target: { origin: "https://elsewhere.example", token: null } });
  });
});

describe("arguments", () => {
  it("parses --origin (both spellings), --no-browser and --json", () => {
    expect(DEFAULT_LOGIN_ORIGIN).toBe("http://127.0.0.1:4400");
    expect(LOGIN_TIMEOUT_MS).toBe(300_000);
    expect(parseLoginArgs(["login"])).toEqual({ ok: true, origin: null, openBrowser: true, json: false });
    expect(parseLoginArgs(["login", "--origin=https://docs.example.com/", NO_BROWSER_FLAG, "--json"])).toEqual({
      ok: true,
      origin: "https://docs.example.com",
      openBrowser: false,
      json: true,
    });
    expect(parseLoginArgs(["login", "--origin", "http://127.0.0.1:4400"])).toMatchObject({ ok: true, origin: "http://127.0.0.1:4400" });
  });

  it("refuses --capability, an unknown flag, and a plain-http remote origin", () => {
    for (const argv of [["login", "--capability", "edit"], ["login", "--capability=view"]]) {
      expect(parseLoginArgs(argv)).toEqual({
        ok: false,
        message: "--capability is no longer supported: a CLI login gets a token with your role on that DraftMesh.",
      });
    }
    expect(parseLoginArgs(["login", "--bogus"])).toEqual({
      ok: false,
      message: "draftmesh login: unknown argument '--bogus'. Usage: draftmesh login [--origin <url>] [--no-browser] [--json]",
    });
    expect(parseLoginArgs(["login", "--origin", "http://evil.example"]).ok).toBe(false);
    expect(parseLoginArgs(["login", "--origin"]).ok).toBe(false);
  });

  it("logout takes no arguments", () => {
    expect(parseLogoutArgs(["logout"])).toEqual({ ok: true });
    expect(parseLogoutArgs(["logout", "--now"]).ok).toBe(false);
  });
});
