// ---------------------------------------------------------------------------
// `draftmesh login` and `draftmesh logout` (Phase 6, p6-interfaces §9.3).
//
// login: browser approval to a loopback port, against any DraftMesh host
// whatever its sign-in provider.
//   1. Listen once on 127.0.0.1:0 (never 0.0.0.0 or `localhost`).
//   2. Print (and open) <origin>/cli/authorize with a state and a PKCE S256
//      challenge; the person approves in the browser.
//   3. The browser lands on http://127.0.0.1:<port>/callback?code&state.
//   4. Exchange the code at <origin>/cli/token with the verifier.
//   5. Store the dm_pat_ the server minted (credentials.ts, 0600).
// The personal API token is the only credential the CLI keeps; it is listed
// and revocable in Settings in the DraftMesh web app like any other.
//
// logout: revoke the stored token on its own site
// (`DELETE /v1/instance/tokens/{id}`, the token as its own bearer) and delete
// the file — the file even when the site cannot be reached.
//
// Light on purpose: Node built-ins and the CLI's own modules only (the CLI
// bundle must not pull in server code), so the PKCE helpers are local.
// ---------------------------------------------------------------------------

import * as http from "node:http";
import * as os from "node:os";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { CliTokenResponse } from "../oss/types.js";
import { API_TOKEN_ENV, ORIGIN_FLAG, parseHostedOrigin } from "./hosted-mode.js";
import { cliUserAgentHeader } from "./user-agent.js";
import {
  credentialsPath,
  readStoredCredentials,
  removeStoredCredentials,
  writeStoredCredentials,
  type CredentialsFile,
} from "./credentials.js";

/** The site `draftmesh login` signs in to when none is named: a `draftmesh start` server here. */
export const DEFAULT_LOGIN_ORIGIN = "http://127.0.0.1:4400";
/** How long login waits for the browser approval. */
export const LOGIN_TIMEOUT_MS = 5 * 60_000;
export const NO_BROWSER_FLAG = "--no-browser";
/** Set to "1" and the default openBrowser never spawns anything. */
const NO_BROWSER_ENV = "DRAFTMESH_NO_BROWSER";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Where the token can be seen and revoked, in every message that needs it. */
const TOKENS_PANEL = "Settings in the DraftMesh web app";

const PAT_SHAPE = /^dm_pat_\S+$/;
const CALLBACK_PATH = "/callback";
const LOGIN_USAGE = "Usage: draftmesh login [--origin <url>] [--no-browser] [--json]";

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// PKCE (RFC 7636 S256) and constant-time equality — node:crypto only.
// ---------------------------------------------------------------------------

function random32(): string {
  return randomBytes(32).toString("base64url");
}

function codeChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** Compares digests, so unequal lengths take the same path. */
function constantTimeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(left, right) && a.length === b.length;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export type LoginArgs =
  | { ok: true; origin: string | null; openBrowser: boolean; json: boolean }
  | { ok: false; message: string };

/**
 * `login [--origin <url>] [--no-browser] [--json]`. The global
 * `draftmesh --origin <url> login` form is taken off by selectHostedMode
 * before this sees the arguments.
 */
export function parseLoginArgs(argv: readonly string[]): LoginArgs {
  let origin: string | null = null;
  let openBrowser = true;
  let json = false;
  const rest = argv[0] === "login" ? argv.slice(1) : [...argv];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    const eq = arg.indexOf("=");
    const [flag, inline] = eq >= 0 ? [arg.slice(0, eq), arg.slice(eq + 1)] : [arg, undefined];
    if (flag === "--capability") {
      return { ok: false, message: "--capability is no longer supported: a CLI login gets a token with your role on that DraftMesh." };
    }
    if (flag === ORIGIN_FLAG) {
      const value = inline ?? rest[index + 1];
      if (inline === undefined) index += 1;
      if (value === undefined || value === "" || value.startsWith("-")) {
        return { ok: false, message: `${ORIGIN_FLAG} needs a value.` };
      }
      const parsed = parseHostedOrigin(value);
      if (!parsed.ok) return { ok: false, message: parsed.message };
      origin = parsed.origin;
      continue;
    }
    if (arg === NO_BROWSER_FLAG) {
      openBrowser = false;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    return { ok: false, message: `draftmesh login: unknown argument '${arg}'. ${LOGIN_USAGE}` };
  }
  return { ok: true, origin, openBrowser, json };
}

/** `logout` takes no arguments. */
export function parseLogoutArgs(argv: readonly string[]): { ok: true } | { ok: false; message: string } {
  const rest = argv[0] === "logout" ? argv.slice(1) : [...argv];
  const stray = rest.find((arg) => arg !== "--json");
  return stray === undefined
    ? { ok: true }
    : { ok: false, message: `draftmesh logout: unknown argument '${stray}'. Usage: draftmesh logout` };
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface LoginDeps {
  /** Every request to the DraftMesh site goes through this. */
  fetchImpl: FetchLike;
  now: () => number;
  /** This computer's name, for the token's label. */
  hostname: string;
  credentialsPath: string;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  warn: (line: string) => void;
  /** Opens a URL in the user's browser; resolves false when it could not (the URL is printed regardless). */
  openBrowser: (url: string) => Promise<boolean>;
  /** Loopback listener factory (tests may wrap it); default binds 127.0.0.1:0. */
  listen?: (handler: http.RequestListener) => Promise<{ port: number; close(): Promise<void> }>;
  timeoutMs?: number; // default LOGIN_TIMEOUT_MS
}

/** The default listener: 127.0.0.1 only, an OS-chosen port. */
function listenLoopback(handler: http.RequestListener): Promise<{ port: number; close(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const port = (server.address() as AddressInfo).port;
      let closing: Promise<void> | null = null;
      resolve({
        port,
        close() {
          closing ??= new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          });
          return closing;
        },
      });
    });
  });
}

/** Opens `url` without a shell string; false when it could not, or DRAFTMESH_NO_BROWSER=1. */
async function openInBrowser(url: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (env[NO_BROWSER_ENV] === "1") return false;
  const { spawn } = await import("node:child_process");
  const [command, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? // cmd parses its own command line: `&` would end the command and drop
          // the rest of the query, so it is caret-escaped (as the `open` package does).
          ["cmd", ["/c", "start", "", url.replace(/&/g, "^&")]]
        : ["xdg-open", [url]];
  return new Promise<boolean>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { detached: true, stdio: "ignore" });
    } catch {
      resolve(false);
      return;
    }
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

/** The production dependencies: Node's clock, the proxy-aware fetch, the system browser. */
export async function defaultLoginDeps(env: NodeJS.ProcessEnv): Promise<{ deps: LoginDeps; close(): Promise<void> }> {
  const { hostedFetch } = await import("./hosted-client.js");
  const routes = new Map<string, ReturnType<typeof hostedFetch>>();
  const fetchImpl: FetchLike = async (url, init) => {
    const origin = new URL(url).origin;
    let route = routes.get(origin);
    if (route === undefined) {
      route = hostedFetch(origin, env);
      routes.set(origin, route);
    }
    return route.fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) });
  };
  return {
    deps: {
      fetchImpl,
      now: () => Date.now(),
      hostname: os.hostname(),
      credentialsPath: credentialsPath(env),
      env,
      log: (line) => console.log(line),
      warn: (line) => console.error(line),
      openBrowser: (url) => openInBrowser(url, env).catch(() => false),
    },
    async close() {
      await Promise.all([...routes.values()].map((route) => route.close()));
    },
  };
}

// ---------------------------------------------------------------------------
// The loopback callback
// ---------------------------------------------------------------------------

type CallbackOutcome = { kind: "code"; code: string } | { kind: "denied" };

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'",
  "Referrer-Policy": "no-referrer",
  Connection: "close",
} as const;

function page(text: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>DraftMesh CLI</title></head><body><p>${text}</p></body></html>`;
}

// Static bodies only: nothing from the request is ever reflected.
const PAGE_SIGNED_IN = page("DraftMesh CLI is signing in. You can close this tab and return to the terminal.");
const PAGE_DENIED = page("Sign-in was denied. You can close this tab.");
const PAGE_MISMATCH = page("This sign-in response does not match. Return to the terminal.");
const PAGE_BAD_REQUEST = page("Bad request.");
const PAGE_NOT_FOUND = page("Not found.");
const PAGE_DONE = page("This sign-in has already finished. Return to the terminal.");

/**
 * The request handler for the one-shot listener. `port()` is read per request
 * (the handler exists before the port does); `settle` is called at most once,
 * after the answer has been flushed.
 */
function callbackHandler(input: {
  port: () => number | null;
  state: string;
  settle: (outcome: CallbackOutcome) => void;
}): http.RequestListener {
  let settled = false;
  return (req, res) => {
    const answer = (status: number, body: string, then?: () => void): void => {
      res.writeHead(status, PAGE_HEADERS);
      if (then === undefined) res.end(body);
      else res.end(body, then);
    };
    const port = input.port();
    // DNS rebinding: only the literal loopback address and our port.
    if (port === null || req.headers.host !== `127.0.0.1:${port}`) return answer(400, PAGE_BAD_REQUEST);
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    } catch {
      return answer(400, PAGE_BAD_REQUEST);
    }
    if (req.method !== "GET" || url.pathname !== CALLBACK_PATH) return answer(404, PAGE_NOT_FOUND);
    if (settled) return answer(400, PAGE_DONE);
    const state = url.searchParams.get("state");
    if (state === null || !constantTimeEqual(state, input.state)) return answer(400, PAGE_MISMATCH);
    if (url.searchParams.has("error")) {
      settled = true;
      return answer(200, PAGE_DENIED, () => input.settle({ kind: "denied" }));
    }
    const code = url.searchParams.get("code");
    if (code === null || code.length < 1 || code.length > 256) return answer(400, PAGE_MISMATCH);
    settled = true;
    return answer(200, PAGE_SIGNED_IN, () => input.settle({ kind: "code", code }));
  };
}

/** The token's label: "draftmesh CLI on <host>", control characters stripped, host cut to 60. */
function tokenName(hostname: string): string {
  // eslint-disable-next-line no-control-regex
  const host = hostname.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 60);
  return `draftmesh CLI on ${host}`;
}

// ---------------------------------------------------------------------------
// Revocation
// ---------------------------------------------------------------------------

/**
 * Best-effort revoke of a token at the origin it was minted for (and only
 * there). "gone" = revoked now, or already unusable. A file from the hosted
 * era has no id: "failed", without a request.
 */
async function revoke(credentials: Pick<CredentialsFile, "origin" | "token" | "id">, deps: LoginDeps): Promise<"gone" | "failed"> {
  if (credentials.id === "") return "failed";
  try {
    const res = await deps.fetchImpl(`${credentials.origin}/v1/instance/tokens/${encodeURIComponent(credentials.id)}`, {
      method: "DELETE",
      headers: { Accept: "application/json", ...cliUserAgentHeader(), Authorization: `Bearer ${credentials.token}` },
      redirect: "error",
    });
    await res.body?.cancel().catch(() => undefined);
    return res.status === 200 || res.status === 204 || res.status === 401 || res.status === 404 ? "gone" : "failed";
  } catch {
    return "failed";
  }
}

// ---------------------------------------------------------------------------
// login
// ---------------------------------------------------------------------------

type LoginMember = { displayName: string | null; email: string | null } & Record<string, unknown>;

type TokenBody = Pick<CliTokenResponse, "token" | "id"> & {
  name: string | null;
  capability: string | null;
  origin: string | null;
  expiresAt: string | null;
  member: LoginMember | null;
};

/** A /cli/token 200 body, or null when it carries no usable token. */
function readTokenBody(body: unknown): TokenBody | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const token = b["token"];
  const id = b["id"];
  const origin = b["origin"] ?? null;
  const expiresAt = b["expiresAt"] ?? null;
  if (typeof token !== "string" || !PAT_SHAPE.test(token)) return null;
  if (typeof id !== "string") return null;
  if (origin !== null && typeof origin !== "string") return null;
  if (expiresAt !== null && typeof expiresAt !== "string") return null;
  const rawMember = b["member"];
  let member: LoginMember | null = null;
  if (typeof rawMember === "object" && rawMember !== null && !Array.isArray(rawMember)) {
    const m = rawMember as Record<string, unknown>;
    member = {
      ...m,
      displayName: typeof m["displayName"] === "string" ? m["displayName"] : null,
      email: typeof m["email"] === "string" ? m["email"] : null,
    };
  }
  return {
    token,
    id,
    origin,
    expiresAt,
    name: typeof b["name"] === "string" ? b["name"] : null,
    capability: typeof b["capability"] === "string" ? b["capability"] : null,
    member,
  };
}

/**
 * Sign this CLI in to `origin`. Returns the exit code: 0 signed in, 1 the
 * approval or the exchange failed (nothing new is stored then).
 */
export async function runLogin(input: { origin: string; openBrowser: boolean; json: boolean }, deps: LoginDeps): Promise<number> {
  const { origin } = input;
  const verifier = random32();
  const challenge = codeChallengeS256(verifier);
  const state = random32();
  const name = tokenName(deps.hostname);

  let port: number | null = null;
  let settle!: (outcome: CallbackOutcome) => void;
  const settled = new Promise<CallbackOutcome>((resolve) => {
    settle = resolve;
  });
  const handler = callbackHandler({ port: () => port, state, settle: (outcome) => settle(outcome) });
  let listener: { port: number; close(): Promise<void> };
  try {
    listener = await (deps.listen ?? listenLoopback)(handler);
  } catch (error) {
    deps.warn(`Could not listen on 127.0.0.1 for the browser approval: ${errorDetail(error)}`);
    return 1;
  }
  port = listener.port;
  const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;

  let timer: NodeJS.Timeout | undefined;
  let outcome: CallbackOutcome | "timeout";
  try {
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), deps.timeoutMs ?? LOGIN_TIMEOUT_MS);
    });
    const query = new URLSearchParams({
      redirect_uri: redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      name,
    });
    const url = `${origin}/cli/authorize?${query.toString()}`;
    deps.log(`Open this link to approve the sign-in:\n  ${url}`);
    if (input.openBrowser) {
      const opened = await deps.openBrowser(url).catch(() => false);
      if (!opened) deps.log("Could not open a browser; open the link above yourself.");
    }
    outcome = await Promise.race([settled, timedOut]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await listener.close().catch(() => undefined);
  }

  if (outcome === "timeout") {
    deps.warn("Timed out waiting for approval in the browser. Run draftmesh login again.");
    return 1;
  }
  if (outcome.kind === "denied") {
    deps.warn("Sign-in was denied in the browser. Nothing was saved.");
    return 1;
  }

  // Exchange the one-time code. The verifier goes nowhere but this body, to the same origin.
  let res: Response;
  try {
    res = await deps.fetchImpl(`${origin}/cli/token`, {
      method: "POST",
      headers: { Accept: "application/json", ...cliUserAgentHeader(), "Content-Type": "application/json" },
      body: JSON.stringify({ code: outcome.code, code_verifier: verifier, redirect_uri: redirectUri }),
      redirect: "error",
    });
  } catch (error) {
    deps.warn(`Could not reach DraftMesh at ${origin}: ${errorDetail(error)}`);
    return 1;
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 400) {
      deps.warn(`DraftMesh at ${origin} did not accept the approval (it may have expired). Run draftmesh login again.`);
    } else if (res.status === 404) {
      deps.warn(`DraftMesh at ${origin} does not offer draftmesh login (no /cli/token).`);
    } else if (res.status === 429) {
      deps.warn(`DraftMesh at ${origin} is rate-limiting sign-ins (HTTP 429). Wait a minute and run draftmesh login again.`);
    } else {
      deps.warn(`DraftMesh at ${origin} could not finish the sign-in (HTTP ${res.status}). Nothing was saved.`);
    }
    return 1;
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    raw = null;
  }
  const body = readTokenBody(raw);
  if (body === null) {
    deps.warn(`DraftMesh at ${origin} answered without a usable token. Nothing was saved.`);
    return 1;
  }
  if (body.origin !== null && body.origin !== origin) {
    // Minted, but for an address this CLI did not ask for: give it back.
    await revoke({ origin, token: body.token, id: body.id }, deps);
    deps.warn(`DraftMesh at ${origin} says its address is ${body.origin}; run draftmesh login --origin ${body.origin}. Nothing was saved.`);
    return 1;
  }

  // A repeat login replaces the stored token rather than adding to it. The
  // old token is revoked on the origin it was minted for — a stored token is
  // never sent anywhere else.
  const previous = await readStoredCredentials(deps.credentialsPath);
  let revokedPrevious = false;
  if (previous.kind === "ok") {
    const old = previous.credentials;
    revokedPrevious = (await revoke(old, deps)) === "gone";
    if (!revokedPrevious) {
      deps.warn(
        `Could not revoke the token stored for ${old.origin} (${old.label || "previous login"}); ` +
          `it stays valid until it expires or you revoke it in ${TOKENS_PANEL}.`
      );
    }
  }

  const credentials: CredentialsFile = {
    version: 1,
    origin,
    token: body.token,
    id: body.id,
    label: body.name ?? name,
    capability: body.capability ?? "",
    expiresAt: body.expiresAt ?? "",
  };
  try {
    await writeStoredCredentials(deps.credentialsPath, credentials);
  } catch (error) {
    // The token exists on the site but could not be kept: revoke it rather
    // than leave a live credential nobody holds.
    await revoke(credentials, deps);
    if (revokedPrevious) await removeStoredCredentials(deps.credentialsPath).catch(() => false);
    deps.warn(`Could not save the sign-in to ${deps.credentialsPath}: ${errorDetail(error)}`);
    return 1;
  }

  if (input.json) {
    // Never the token.
    deps.log(
      JSON.stringify({
        origin,
        id: credentials.id,
        name: credentials.label,
        expiresAt: body.expiresAt,
        capability: credentials.capability,
        member: body.member,
      })
    );
  } else {
    const who =
      body.member === null
        ? ""
        : ` as ${body.member.displayName ?? "you"}${body.member.email === null ? "" : ` (${body.member.email})`}`;
    deps.log(
      `Signed in to ${origin}${who}. Saved the API token "${credentials.label}" (${credentials.capability || "your role"}` +
        (body.expiresAt === null ? ", no expiry)" : `, expires ${body.expiresAt})`) +
        ` to ${deps.credentialsPath}.`
    );
    deps.log(`See or revoke it in ${TOKENS_PANEL}; draftmesh logout revokes it from here.`);
  }
  const envToken = deps.env[API_TOKEN_ENV];
  if (envToken !== undefined && envToken.trim() !== "") {
    deps.warn(`Note: ${API_TOKEN_ENV} is set, and it wins over the stored login until you unset it.`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// logout
// ---------------------------------------------------------------------------

/**
 * Sign this CLI out: revoke the stored token on its site, then delete the
 * file. Returns 0 when nothing is left (or nothing was stored), 1 when the
 * file was removed but the site could not revoke the token, or the file is
 * one this CLI refuses to read.
 */
export async function runLogout(deps: LoginDeps): Promise<number> {
  const stored = await readStoredCredentials(deps.credentialsPath);
  if (stored.kind === "none") {
    deps.log("Not signed in: there is no stored login to remove.");
    return 0;
  }
  if (stored.kind === "refused") {
    deps.warn(`draftmesh logout: ${stored.message}. Remove it yourself, and revoke its token in ${TOKENS_PANEL}.`);
    return 1;
  }
  const { origin, label, expiresAt } = stored.credentials;
  const revoked = await revoke(stored.credentials, deps);
  await removeStoredCredentials(deps.credentialsPath);
  if (revoked === "gone") {
    deps.log(`Signed out of ${origin}: the token ${label === "" ? "" : `"${label}" `}is revoked and the stored login is deleted.`);
    return 0;
  }
  deps.warn(
    `Deleted the stored login, but could not revoke its token on ${origin}. It stays valid ` +
      (expiresAt === "" ? "until it expires" : `until ${expiresAt}`) +
      ` or until you revoke it in ${TOKENS_PANEL}.`
  );
  return 1;
}
