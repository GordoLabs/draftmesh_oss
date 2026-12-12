// Phase 6 e2e test helper (p6-e2e): a cookie-jar "browser" over node:http.
//
// It follows redirects by hand (max 15), across origins too (the fake IdP), records every URL it
// fetched, and keeps cookies per host the way a browser does for these flows: Max-Age=0 (or an
// empty value) deletes, and a `__Host-` / `__Secure-` cookie is only kept when it is Secure and
// arrived over https. `agent: false` so no keep-alive socket outlives a test's server.close().
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { WorkosSdkLike } from "@draftmesh/server/auth/providers/external-types";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { composeOssHost } from "../../src/oss/compose-oss-host.js";
import { loadOssConfig } from "../../src/oss/config.js";
import type { OssServerHandle } from "../../src/oss/types.js";

export interface GoResult {
  status: number;
  url: string;
  location: string | null;
  text: string;
  hops: string[];
}

export interface TestBrowser {
  /** GET/POST with this browser's cookie jar; follows redirects manually (max 15) and records every hop.
   *  Cross-origin hops are followed too (fake IdP). Stops at the first non-3xx or at a Location whose
   *  origin is in `stopAt` (returned, not fetched). */
  go(
    url: string,
    init?: { method?: "GET" | "POST"; form?: Record<string, string>; origin?: string; stopAt?: string[] },
  ): Promise<GoResult>;
  cookie(origin: string, name: string): string | null;
  /** Extracts the first <form> action and its input name/value pairs (hidden + buttons named "decision"). */
  form(html: string): { action: string; fields: Record<string, string> };
}

const MAX_REDIRECTS = 15;

export interface RawReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** One HTTP request with exact headers (no redirects, no cookies of its own). */
export function rawRequest(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawReply> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: u.host, ...init.headers };
    if (init.body !== undefined) headers["content-length"] = String(Buffer.byteLength(init.body));
    const req = http.request(
      {
        host: u.hostname.replace(/^\[|\]$/g, ""),
        port: u.port === "" ? 80 : Number(u.port),
        method: init.method ?? "GET",
        path: `${u.pathname}${u.search}`,
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

export function decodeHtml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Attributes of one tag's source (`<input type="hidden" name="x" value="y">`), order-free. */
function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  // Skip the tag name itself.
  const body = tag.replace(/^<\s*[a-zA-Z]+/, "").replace(/\/?>$/, "");
  for (const m of body.matchAll(re)) {
    const name = m[1]!.toLowerCase();
    if (name in out) continue;
    out[name] = decodeHtml(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

function cookieAllowed(name: string, attrs: string[], https: boolean): boolean {
  const secure = attrs.some((a) => a.trim().toLowerCase() === "secure");
  if (name.startsWith("__Secure-")) return secure && https;
  if (name.startsWith("__Host-")) {
    const hasDomain = attrs.some((a) => /^\s*domain\s*=/i.test(a));
    const rootPath = attrs.some((a) => /^\s*path\s*=\s*\/\s*$/i.test(a));
    return secure && https && !hasDomain && rootPath;
  }
  return true;
}

export function createTestBrowser(): TestBrowser {
  /** host → (name → value) */
  const jar = new Map<string, Map<string, string>>();

  const absorb = (url: URL, setCookie: string[] | undefined): void => {
    const https = url.protocol === "https:";
    for (const line of setCookie ?? []) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair!.indexOf("=");
      if (eq <= 0) continue;
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      if (!cookieAllowed(name, attrs, https)) continue;
      let byName = jar.get(url.host);
      if (byName === undefined) {
        byName = new Map();
        jar.set(url.host, byName);
      }
      const expired = attrs.some((a) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a));
      if (expired || value === "") byName.delete(name);
      else byName.set(name, value);
    }
  };

  const cookieHeader = (url: URL): string | undefined => {
    const byName = jar.get(url.host);
    if (byName === undefined || byName.size === 0) return undefined;
    return [...byName].map(([k, v]) => `${k}=${v}`).join("; ");
  };

  return {
    async go(url, init = {}) {
      const hops: string[] = [];
      let current = new URL(url);
      let method: "GET" | "POST" = init.method ?? "GET";
      let body: string | undefined = init.form !== undefined ? new URLSearchParams(init.form).toString() : undefined;
      let origin: string | undefined = init.origin;
      let previous: URL | null = null;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        hops.push(current.toString());
        const headers: Record<string, string> = {
          accept: "text/html,application/xhtml+xml,*/*;q=0.8",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          "sec-fetch-site": previous === null ? "none" : previous.origin === current.origin ? "same-origin" : "cross-site",
        };
        const cookie = cookieHeader(current);
        if (cookie !== undefined) headers["cookie"] = cookie;
        if (origin !== undefined) headers["origin"] = origin;
        if (body !== undefined) headers["content-type"] = "application/x-www-form-urlencoded";
        const reply = await rawRequest(current.toString(), {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
        });
        absorb(current, reply.headers["set-cookie"]);
        const loc = reply.headers.location;
        const isRedirect = reply.status >= 300 && reply.status < 400 && typeof loc === "string";
        if (!isRedirect) {
          return { status: reply.status, url: current.toString(), location: null, text: reply.body, hops };
        }
        const next = new URL(loc, current);
        if (init.stopAt?.includes(next.origin)) {
          return { status: reply.status, url: current.toString(), location: next.toString(), text: reply.body, hops };
        }
        // 301/302/303 become a GET without a body; a browser sends no Origin on a redirected GET.
        if (reply.status !== 307 && reply.status !== 308) {
          method = "GET";
          body = undefined;
          origin = undefined;
        }
        previous = current;
        current = next;
      }
      throw new Error(`too many redirects (more than ${MAX_REDIRECTS}): ${hops.join(" → ")}`);
    },

    cookie(origin, name) {
      return jar.get(new URL(origin).host)?.get(name) ?? null;
    },

    form(html) {
      const formMatch = /<form\b[^>]*>([\s\S]*?)<\/form>/i.exec(html);
      if (formMatch === null) throw new Error(`no <form> in:\n${html.slice(0, 600)}`);
      const openTag = /<form\b[^>]*>/i.exec(formMatch[0])![0];
      const action = attributes(openTag)["action"] ?? "";
      const fields: Record<string, string> = {};
      for (const tag of formMatch[1]!.match(/<input\b[^>]*>/gi) ?? []) {
        const a = attributes(tag);
        if (a["name"] === undefined) continue;
        const type = (a["type"] ?? "text").toLowerCase();
        if (type === "hidden") fields[a["name"]] = a["value"] ?? "";
      }
      for (const tag of formMatch[1]!.match(/<button\b[^>]*>/gi) ?? []) {
        const a = attributes(tag);
        if (a["name"] === "decision" && !("decision" in fields)) fields["decision"] = a["value"] ?? "";
      }
      return { action, fields };
    },
  };
}

/** The printed `/auth/setup?token=…` URL from the server's log lines. */
export function setupLinkFrom(logLines: readonly string[]): string {
  const line = logLines.find((l) => /^https?:\/\/\S+\/auth\/setup\?token=\S+$/.test(l.trim()));
  if (line === undefined) throw new Error(`no setup link in the log:\n${logLines.join("\n")}`);
  return line.trim();
}

// ---------------------------------------------------------------------------
// Shared e2e plumbing (beyond the browser surface): boot a composed OSS host on port 0, and the
// SPA-style JSON calls (session cookie + the discovered internal bearer).
// ---------------------------------------------------------------------------

export interface BootedHost {
  server: OssServerHandle;
  origin: string;
  cwd: string;
  log: string[];
  close(): Promise<void>;
}

/** `loadOssConfig` + `composeOssHost` in `cwd` (a fresh temp dir by default), always on port 0. */
export async function bootHost(opts: {
  env: Record<string, string>;
  cwd?: string;
  authDeps?: { fetch?: typeof fetch; loadWorkosSdk?: () => Promise<WorkosSdkLike> };
}): Promise<BootedHost> {
  resetTipSnapshotCache();
  const cwd = opts.cwd ?? fs.mkdtempSync(path.join(os.tmpdir(), "dm-p6-e2e-"));
  const env: NodeJS.ProcessEnv = { DRAFTMESH_STORE: "temp:", DRAFTMESH_PORT: "0", ...opts.env };
  const loaded = await loadOssConfig({ cwd, env });
  const config = { ...loaded, server: { ...loaded.server, port: 0 } };
  const log: string[] = [];
  const server = await composeOssHost(config, {
    log: (line) => log.push(line),
    env,
    ownerDisplayName: "Local Owner",
    ...(opts.authDeps !== undefined ? { authDeps: opts.authDeps } : {}),
  });
  return { server, origin: server.publicOrigin, cwd, log, close: () => server.close() };
}

export interface ApiReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json<T = Record<string, unknown>>(): T;
}

/** A JSON API call with an exact Cookie / bearer / Origin. */
export async function api(
  origin: string,
  method: string,
  urlPath: string,
  opts: { cookie?: string | null; bearer?: string; json?: unknown; sendOrigin?: boolean; headers?: Record<string, string> } = {},
): Promise<ApiReply> {
  const headers: Record<string, string> = { accept: "application/json", ...opts.headers };
  if (opts.cookie) headers["cookie"] = opts.cookie;
  if (opts.bearer !== undefined) headers["authorization"] = `Bearer ${opts.bearer}`;
  if (opts.sendOrigin) headers["origin"] = origin;
  let body: string | undefined;
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    headers["content-type"] = "application/json";
  }
  const r = await rawRequest(`${origin}${urlPath}`, { method, headers, ...(body !== undefined ? { body } : {}) });
  return { ...r, json: <T,>() => JSON.parse(r.body) as T };
}

/** The Cookie header a browser would send to `origin` for the session (dm_session + dm_csrf). */
export function sessionCookie(browser: TestBrowser, origin: string): string | null {
  const session = browser.cookie(origin, "dm_session");
  if (session === null) return null;
  const csrf = browser.cookie(origin, "dm_csrf");
  return csrf === null ? `dm_session=${session}` : `dm_session=${session}; dm_csrf=${csrf}`;
}

/** The SPA's discovery call: the session cookie → the internal bearer (throws unless 200). */
export async function discoverToken(browser: TestBrowser, origin: string): Promise<string> {
  const r = await api(origin, "GET", "/__draftmesh/discovery", {
    cookie: sessionCookie(browser, origin),
    headers: { "sec-fetch-site": "same-origin" },
  });
  if (r.status !== 200) throw new Error(`discovery answered ${r.status}: ${r.body}`);
  return r.json<{ token: string }>().token;
}
